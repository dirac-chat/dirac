//! The `rooms` stream: every room the account has not left, keyed by room ID.
//!
//! The SDK's room list service hard-codes its order, while the UI sorts and
//! groups rooms in several ways of its own. So the backend streams the rooms
//! as a keyed map and leaves filtering and sorting to the UI's replica.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Arc,
    time::Duration,
};

use super::{
    Active,
    call_members::CallDevice,
    ledger::{self, Book},
    members_told::MembersTold,
    notifications::shield_of,
    unread::{Rules, Touch},
};
use crate::{
    conn::Emitter,
    error::Result,
    util::{clamp_u32, raw_value},
};
use dirac_protocol::{
    KeyedOp, UserRef,
    rooms::{CallIntent, CallMember, Membership, NotificationMode, RoomCall, RoomSummary},
    timeline::{EventBody, EventSummary, Shield},
};
use eyeball_im::VectorDiff;
use futures_util::{FutureExt, StreamExt, pin_mut, stream};
use matrix_sdk::{
    Room, RoomMemberships, RoomState,
    deserialized_responses::TimelineEvent,
    latest_events::LatestEventValue,
    notification_settings::RoomNotificationMode,
    ruma::{OwnedRoomId, UserId, events::room::member::MembershipState},
};
use serde_json::Value;

pub(crate) fn membership(state: RoomState) -> Membership {
    match state {
        RoomState::Joined => Membership::Joined,
        RoomState::Invited => Membership::Invited,
        RoomState::Knocked => Membership::Knocked,
        RoomState::Left => Membership::Left,
        RoomState::Banned => Membership::Banned,
    }
}

/// Whether the room belongs in the `rooms` stream. A room the SDK has not
/// named yet is still being filled in by the sync that brought it; it joins
/// the stream when its name is there, a moment later.
fn listed(room: &Room) -> bool {
    !matches!(room.state(), RoomState::Left | RoomState::Banned)
        && room.cached_display_name().is_some()
}

/// How many rooms are read from the stores at the same time for the stream.
/// More gained little when measured, in the browsers and with the two
/// connections a store has on Android.
const ROOMS_AT_ONCE: usize = 16;

/// What `read` makes of each room, in the rooms' order. A room's summary
/// asks the stores a few small things. One room after the other, a browser
/// answers them one per turn of its database, which takes seconds with a few
/// hundred rooms, and the list is sent only once every room is read.
async fn read_rooms<R, T, F>(rooms: impl IntoIterator<Item = R>, read: impl Fn(R) -> F) -> Vec<T>
where
    F: Future<Output = T>,
{
    stream::iter(rooms)
        .map(read)
        .buffered(ROOMS_AT_ONCE)
        .collect()
        .await
}

/// What an event shows, from its raw JSON. Used where no timeline is open:
/// the latest event of a room.
pub(crate) fn body_from_raw(event: &Value) -> EventBody {
    let event_type = event
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let content = event.get("content").cloned().unwrap_or(Value::Null);
    let state_key = event.get("state_key").and_then(Value::as_str);
    let redacted = event.pointer("/unsigned/redacted_because").is_some();
    let prev_content = event.pointer("/unsigned/prev_content").cloned();
    match (event_type.as_str(), state_key) {
        (_, None) if redacted => EventBody::Redacted {
            reason: event
                .pointer("/unsigned/redacted_because/content/reason")
                .and_then(Value::as_str)
                .map(str::to_owned),
        },
        ("m.room.message", None) => EventBody::Message {
            event_type,
            content,
        },
        ("m.sticker", None) => EventBody::Sticker {
            event_type,
            content,
        },
        ("m.room.encrypted", None) => EventBody::Utd {
            cause: "unknown".to_owned(),
        },
        ("m.room.member", Some(user_id)) => {
            let change = content
                .get("membership")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned();
            EventBody::Membership {
                user_id: user_id.to_owned(),
                change,
                content,
                prev_content,
            }
        }
        (_, Some(state_key)) => EventBody::State {
            event_type,
            state_key: state_key.to_owned(),
            content,
            prev_content,
        },
        (_, None) => EventBody::Other {
            event_type,
            content,
        },
    }
}

/// When something last came to the room, for the lists sorted by that. An
/// invite counts by when it was seen: a chat just accepted with nothing in it
/// yet is among the newest.
fn recency_ts(room: &Room) -> Option<u64> {
    let ts = room
        .latest_event_timestamp()
        .or_else(|| match room.latest_event() {
            LatestEventValue::RemoteInvite { timestamp, .. } => Some(timestamp),
            _ => None,
        })?;
    Some(ts.0.into())
}

/// The room's latest event as its preview tells of it, with its sender's name
/// and picture and what the timeline would warn about it.
async fn latest(room: &Room, told: &MembersTold) -> Option<EventSummary> {
    let value = room.latest_event();
    let mut summary = latest_of(room, &value)?;
    if let Ok(sender) = <&UserId>::try_from(summary.sender.as_str()) {
        summary.sender_profile = told.profile(room, sender).await;
    }
    if let LatestEventValue::Remote(event) = &value
        && matches!(
            summary.body,
            EventBody::Message { .. } | EventBody::Sticker { .. } | EventBody::Other { .. }
        )
    {
        summary.shield = shield_now(room, event).await;
    }
    Some(summary)
}

/// What the timeline warns about an event. What was stored with the event
/// holds from when it was decrypted, and the sender's devices can be known
/// since: where it warns, it is worked out again. Asks the homeserver nothing.
pub(super) async fn shield_now(room: &Room, event: &TimelineEvent) -> Option<Shield> {
    let info = event.encryption_info();
    let shield = shield_of(room, info.map(|info| &**info))?;
    let Some((session, sender)) = info.and_then(|info| info.session_id()).zip(event.sender())
    else {
        return Some(shield);
    };
    match room.get_encryption_info(session, &sender).await {
        Some(info) => shield_of(room, Some(&info)),
        None => Some(shield),
    }
}

fn latest_of(room: &Room, value: &LatestEventValue) -> Option<EventSummary> {
    match value {
        LatestEventValue::None => None,
        LatestEventValue::Remote(event) => {
            let raw = raw_value(event.raw())?;
            Some(EventSummary {
                event_id: raw
                    .get("event_id")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
                sender: raw
                    .get("sender")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned(),
                sender_profile: None,
                ts: raw
                    .get("origin_server_ts")
                    .and_then(Value::as_u64)
                    .unwrap_or_default(),
                body: body_from_raw(&raw),
                local: false,
                failed: false,
                shield: None,
            })
        }
        LatestEventValue::RemoteInvite {
            event_id,
            timestamp,
            inviter,
        } => Some(EventSummary {
            event_id: event_id.as_ref().map(|id| id.to_string()),
            sender: inviter.as_ref().map(|u| u.to_string()).unwrap_or_default(),
            sender_profile: None,
            ts: timestamp.0.into(),
            body: EventBody::Membership {
                user_id: room.own_user_id().to_string(),
                change: "invite".to_owned(),
                content: Value::Null,
                prev_content: None,
            },
            local: false,
            failed: false,
            shield: None,
        }),
        LatestEventValue::LocalIsSending(value)
        | LatestEventValue::LocalHasBeenSent { value, .. } => {
            Some(local_latest(room, value, false))
        }
        LatestEventValue::LocalCannotBeSent(value) => Some(local_latest(room, value, true)),
    }
}

fn local_latest(
    room: &Room,
    value: &matrix_sdk::latest_events::LocalLatestEventValue,
    failed: bool,
) -> EventSummary {
    let (raw, event_type) = value.content.raw();
    let content = raw_value(raw).unwrap_or(Value::Null);
    let event = serde_json::json!({ "type": event_type, "content": content });
    EventSummary {
        event_id: None,
        sender: room.own_user_id().to_string(),
        sender_profile: None,
        ts: value.timestamp.0.into(),
        body: body_from_raw(&event),
        local: true,
        failed,
        shield: None,
    }
}

/// The other person of a direct chat: of the members stored or told of by the
/// timeline, the one other than the account who has been joined longest, else
/// the one who has been a member longest; of several, the first by their ID.
/// The account's direct list can name someone who left, or several people.
pub(super) async fn dm_partner(room: &Room, told: &MembersTold) -> Option<String> {
    let stored = room.members_no_sync(RoomMemberships::all()).await.ok()?;
    told.memberships(room.room_id(), &stored)
        .into_iter()
        .filter(|(user_id, _)| user_id != room.own_user_id())
        .min_by_key(|(user_id, (membership, since))| {
            (
                *membership != MembershipState::Join,
                since.unwrap_or(u64::MAX),
                user_id.clone(),
            )
        })
        .map(|(user_id, _)| user_id.to_string())
}

pub(crate) async fn summarize(
    room: &Room,
    rules: &Arc<Rules>,
    book: &Book,
    told: &MembersTold,
) -> RoomSummary {
    let info = room.clone_info();
    // Only ever the name the SDK computed. Computing one here would race
    // with the sync that is filling the room in, and could leave a name made
    // from half of its state in the cache.
    let name = match room.cached_display_name() {
        Some(name) => name.to_string(),
        None => room.name().unwrap_or_default(),
    };
    let state = room.state();
    let invite = if state == RoomState::Invited {
        room.invite_details().await.ok()
    } else {
        None
    };
    let invite_reason = invite
        .as_ref()
        .and_then(|invite| invite.invitee.event().reason())
        .filter(|reason| !reason.is_empty())
        .map(str::to_owned);
    let inviter = invite
        .and_then(|invite| invite.inviter)
        .map(|member| UserRef {
            user_id: member.user_id().to_string(),
            display_name: member.display_name().map(str::to_owned),
            avatar_url: member.avatar_url().map(|u| u.to_string()),
        });
    let notification_mode = room
        .cached_user_defined_notification_mode()
        .map(|mode| match mode {
            RoomNotificationMode::AllMessages => NotificationMode::All,
            RoomNotificationMode::MentionsAndKeywordsOnly => NotificationMode::MentionsAndKeywords,
            RoomNotificationMode::Mute => NotificationMode::Mute,
        });
    let is_direct = room.is_direct().await.unwrap_or(false);
    // Both from the devices the call admits, as the call itself reads them.
    let call = room_call(room, told).await;
    let encryption = room.encryption_state();
    let encrypted = encryption.is_encrypted();
    let mut direct_targets: Vec<String> = room
        .direct_targets()
        .iter()
        .map(|t| t.to_string())
        .collect();
    direct_targets.sort();
    let dm_partner = if is_direct {
        dm_partner(room, told).await
    } else {
        None
    };

    RoomSummary {
        room_id: room.room_id().to_string(),
        name,
        avatar_url: room.avatar_url().map(|u| u.to_string()),
        topic: room.topic(),
        canonical_alias: room.canonical_alias().map(|a| a.to_string()),
        membership: membership(state),
        is_direct,
        direct_targets,
        dm_partner,
        is_space: room.is_space(),
        room_type: room.room_type().map(|t| t.to_string()),
        inviter,
        invite_reason,
        heroes: info
            .heroes()
            .iter()
            .map(|hero| UserRef {
                user_id: hero.user_id.to_string(),
                display_name: hero.display_name.clone(),
                avatar_url: hero.avatar_url.as_ref().map(|u| u.to_string()),
            })
            .collect(),
        joined_count: clamp_u32(room.joined_members_count()),
        invited_count: clamp_u32(room.invited_members_count()),
        encrypted,
        encryption_known: !encryption.is_unknown(),
        tombstoned: room.is_tombstoned(),
        successor: room.successor_room().map(|s| s.room_id.to_string()),
        join_rule: room.join_rule().map(|rule| rule.as_str().to_owned()),
        recency_ts: recency_ts(room),
        latest: latest(room, told).await,
        unread: ledger::as_unread(rules, room, &book.shown(room, rules).await),
        notification_mode,
        has_active_call: call.is_some(),
        call,
        favorite: room.is_favourite(),
        low_priority: room.is_low_priority(),
    }
}

/// Who is in the room's call, if it has one running, as
/// [`call_members`](super::call_members) decides.
pub(crate) async fn room_call(room: &Room, told: &MembersTold) -> Option<RoomCall> {
    let devices = super::call_members::devices_in(room, told).await.ok()?;
    if devices.is_empty() {
        return None;
    }
    let client = room.client();
    let mine = client
        .user_id()
        .zip(client.device_id())
        .is_some_and(|(user, device)| {
            devices
                .iter()
                .any(|d| d.user_id == user.as_str() && d.device_id == device.as_str())
        });
    Some(RoomCall {
        participants: participants(&devices),
        devices: clamp_u32(devices.len()),
        mine,
        intent: consensus(&devices),
        members: members(&devices),
    })
}

/// The users in the call, each once, the one who joined first first.
fn participants(devices: &[CallDevice]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    devices
        .iter()
        .filter(|d| seen.insert(d.user_id.as_str()))
        .map(|d| d.user_id.clone())
        .collect()
}

/// What the devices that say what the call is for agree on.
fn consensus(devices: &[CallDevice]) -> Option<CallIntent> {
    let mut said = devices.iter().filter_map(|d| d.intent.as_deref());
    let first = said.next()?;
    if !said.all(|other| other == first) {
        return None;
    }
    match first {
        "audio" => Some(CallIntent::Audio),
        "video" => Some(CallIntent::Video),
        _ => None,
    }
}

/// Each device in the call, in the order they joined, with whether its
/// membership says it joined for a voice call.
fn members(devices: &[CallDevice]) -> Vec<CallMember> {
    devices
        .iter()
        .map(|d| CallMember {
            user_id: d.user_id.clone(),
            device_id: d.device_id.clone(),
            audio_only: d.intent.as_deref() == Some("audio"),
        })
        .collect()
}

/// How often the rooms with a call are summarized again: a call membership
/// runs out by the clock, with nothing in the room changing.
#[cfg(not(test))]
const CALL_RECHECK: Duration = Duration::from_secs(60);
#[cfg(test)]
pub(super) const CALL_RECHECK: Duration = Duration::from_millis(100);

/// Something that may have changed rooms.
enum Change {
    /// The set of rooms changed.
    Diffs(Vec<VectorDiff<Room>>),
    /// One room's data or counts changed, or everything did.
    Touch(Touch),
    /// Time passed: a call may have run out.
    Clock,
}

impl Active {
    pub(super) async fn rooms_snapshot(
        self: &Arc<Self>,
        sent: &mut HashMap<OwnedRoomId, RoomSummary>,
    ) -> Vec<RoomSummary> {
        sent.clear();
        let rules = self.rules();
        let rules = &rules;
        let read = read_rooms(self.client.rooms(), |room| async move {
            if !listed(&room) {
                return None;
            }
            let summary = summarize(&room, rules, &self.book, &self.members_told).await;
            self.look_for_callers(&room).await;
            Some((room.room_id().to_owned(), summary))
        })
        .await;
        let rooms = read
            .into_iter()
            .flatten()
            .map(|(room_id, summary)| {
                sent.insert(room_id, summary.clone());
                summary
            })
            .collect();
        self.ask_for_callers();
        self.first_screen.all_rooms(sent);
        rooms
    }

    pub(super) async fn rooms_stream(self: &Arc<Self>, emitter: &Emitter) -> Result<()> {
        // Subscribe before taking the snapshot, so nothing falls in between.
        let (_, diffs) = self.client.rooms_stream();
        let clock = stream::unfold((), |()| async {
            matrix_sdk::sleep::sleep(CALL_RECHECK).await;
            Some((Change::Clock, ()))
        });
        let changes = stream::select(
            stream::select(diffs.map(Change::Diffs), self.touches().map(Change::Touch)),
            clock,
        );
        pin_mut!(changes);

        // What was sent of each room, so that a room is sent again only
        // when it changed: many things touch a room without changing it.
        let mut sent = HashMap::new();
        emitter.snap(&self.rooms_snapshot(&mut sent).await);

        while let Some(first) = changes.next().await {
            // Sync responses touch many rooms at once; gather everything that
            // is already waiting so each room is sent once.
            let mut batch = vec![first];
            while let Some(Some(more)) = changes.next().now_or_never() {
                batch.push(more);
            }

            let mut touched = BTreeSet::new();
            let mut aged = BTreeSet::new();
            let mut reset = false;
            for change in batch {
                match change {
                    Change::Touch(Touch::Room(room_id)) => {
                        touched.insert(room_id);
                    }
                    Change::Touch(Touch::All) => reset = true,
                    Change::Clock => aged.extend(
                        sent.iter()
                            .filter(|(_, summary)| summary.call.is_some())
                            .map(|(room_id, _)| room_id.clone()),
                    ),
                    Change::Diffs(diffs) => {
                        for diff in diffs {
                            match diff {
                                VectorDiff::Append { values } => {
                                    touched.extend(values.iter().map(|r| r.room_id().to_owned()));
                                }
                                VectorDiff::PushFront { value }
                                | VectorDiff::PushBack { value }
                                | VectorDiff::Insert { value, .. }
                                | VectorDiff::Set { value, .. } => {
                                    touched.insert(value.room_id().to_owned());
                                }
                                // A room left the client's set, which only
                                // happens when it is forgotten.
                                VectorDiff::Clear
                                | VectorDiff::PopFront
                                | VectorDiff::PopBack
                                | VectorDiff::Remove { .. }
                                | VectorDiff::Truncate { .. }
                                | VectorDiff::Reset { .. } => reset = true,
                            }
                        }
                    }
                }
            }

            let started = matrix_sdk::ruma::time::Instant::now();
            if reset {
                emitter.snap(&self.rooms_snapshot(&mut sent).await);
                tracing::debug!(target: "dirac_core::reads_trace", rooms = sent.len(), took = ?started.elapsed(), "rooms: snapshot again");
                continue;
            }

            let rules = &self.rules();
            // Time alone is no reason to ask the homeserver.
            let rooms: BTreeMap<_, _> = aged
                .into_iter()
                .map(|room_id| (room_id, false))
                .chain(touched.into_iter().map(|room_id| (room_id, true)))
                .collect();
            let mut ops = Vec::with_capacity(rooms.len());
            let read = read_rooms(rooms, |(room_id, news)| async move {
                let summary = match self.client.get_room(&room_id).filter(listed) {
                    Some(room) => {
                        if news {
                            self.look_for_callers(&room).await;
                        }
                        Some(summarize(&room, rules, &self.book, &self.members_told).await)
                    }
                    None => None,
                };
                (room_id, summary)
            })
            .await;
            self.ask_for_callers();
            for (room_id, summary) in read {
                match summary {
                    Some(summary) => {
                        if sent.get(&room_id) != Some(&summary) {
                            self.first_screen.room(&room_id, Some(&summary));
                            sent.insert(room_id, summary.clone());
                            ops.push(KeyedOp::Upsert { value: summary });
                        }
                    }
                    None => {
                        if sent.remove(&room_id).is_some() {
                            self.first_screen.room(&room_id, None);
                            ops.push(KeyedOp::Remove {
                                key: room_id.to_string(),
                            });
                        }
                    }
                }
            }
            if !ops.is_empty() {
                emitter.diff(&ops);
            }
            tracing::debug!(target: "dirac_core::reads_trace", ops = ops.len(), took = ?started.elapsed(), "rooms: touched");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{CallDevice, members};

    fn latest(room: &matrix_sdk::Room) -> Option<super::EventSummary> {
        super::latest_of(room, &room.latest_event())
    }

    /// The rooms are read side by side, so that a slow store is waited for
    /// once and not once a room, and come out in their order whichever is
    /// read first. Never more than `ROOMS_AT_ONCE` are.
    #[tokio::test]
    async fn rooms_are_read_side_by_side_and_keep_their_order() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use super::{ROOMS_AT_ONCE, read_rooms};

        let all_there = tokio::sync::Barrier::new(ROOMS_AT_ONCE);
        let (open, most) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let rooms = 0..3 * ROOMS_AT_ONCE;
        let read = read_rooms(rooms.clone(), |room| {
            let (all_there, open, most) = (&all_there, &open, &most);
            async move {
                most.fetch_max(open.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                all_there.wait().await;
                // The later ones of those read together are done first.
                for _ in 0..ROOMS_AT_ONCE - room % ROOMS_AT_ONCE {
                    tokio::task::yield_now().await;
                }
                open.fetch_sub(1, Ordering::SeqCst);
                room
            }
        });
        let read = tokio::time::timeout(super::Duration::from_secs(10), read)
            .await
            .expect("each waits for the others: they are read side by side");
        assert_eq!(read, rooms.collect::<Vec<_>>());
        assert_eq!(most.load(Ordering::SeqCst), ROOMS_AT_ONCE);
    }

    /// An invite carries no time: the one it was seen at is shown with it, and
    /// says how recent the room is until something is written there.
    #[tokio::test]
    async fn an_invite_is_as_recent_as_it_was_seen() {
        use matrix_sdk::{
            config::SyncSettings,
            ruma::{MilliSecondsSinceUnixEpoch, room_id},
            test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own = client.user_id().unwrap().to_string();
        let room_id = room_id!("!invited:example.org");
        let before = u64::from(MilliSecondsSinceUnixEpoch::now().get());
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "invite",
                "rooms": { "invite": { room_id: { "invite_state": { "events": [{
                    "type": "m.room.member", "state_key": own,
                    "sender": "@friend:example.org",
                    "content": { "membership": "invite" },
                }] } } } }
            }))
            .mock_once()
            .mount()
            .await;
        let mut room_updates = client.room_info_notable_update_receiver();
        client
            .latest_events()
            .await
            .unwrap()
            .listen_to_room(room_id)
            .await
            .unwrap();
        client.sync_once(SyncSettings::default()).await.unwrap();
        let room = client.get_room(room_id).unwrap();
        let shown = tokio::time::timeout(super::Duration::from_secs(3), async {
            loop {
                if let Some(shown) = latest(&room) {
                    break shown;
                }
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the invite is told");
        assert!(shown.ts >= before);
        assert_eq!(super::recency_ts(&room), Some(shown.ts));
    }

    #[tokio::test]
    async fn deleting_the_only_message_clears_the_room_preview() {
        use matrix_sdk::{
            config::SyncSettings,
            ruma::{event_id, room_id},
            test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let mut room_updates = client.room_info_notable_update_receiver();
        client
            .latest_events()
            .await
            .unwrap()
            .listen_to_room(room_id)
            .await
            .unwrap();
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "message",
                "rooms": { "join": { room_id: { "timeline": { "events": [{
                    "type": "m.room.message", "event_id": "$message",
                    "sender": "@writer:example.org", "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": "delete this" },
                }] } } } }
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while latest(&room).is_none() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the message became the room preview");
        assert!(matches!(
            latest(&room).unwrap().body,
            super::EventBody::Message { content, .. } if content["body"] == "delete this"
        ));

        let queue = room.send_queue();
        queue.set_enabled(false);
        let queued = queue
            .redact(event_id!("$message").to_owned(), None)
            .await
            .unwrap();
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while latest(&room).is_some() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the pending deletion hid the preview");
        assert!(queued.abort().await.unwrap());
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while latest(&room).is_none() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("canceling the pending deletion showed the preview");

        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "redaction",
                "rooms": { "join": { room_id: { "timeline": { "events": [{
                    "type": "m.room.redaction", "event_id": "$redaction",
                    "sender": "@writer:example.org", "origin_server_ts": 2,
                    "redacts": "$message", "content": { "redacts": "$message" },
                }] } } } }
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while latest(&room).is_some() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the deletion cleared the room preview");
    }

    #[tokio::test]
    async fn deleting_an_edited_message_clears_its_edit_from_the_room_preview() {
        use matrix_sdk::{
            config::SyncSettings,
            ruma::{event_id, room_id},
            test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let mut room_updates = client.room_info_notable_update_receiver();
        client
            .latest_events()
            .await
            .unwrap()
            .listen_to_room(room_id)
            .await
            .unwrap();
        let shows = |room: &matrix_sdk::Room, text: &str| {
            latest(room).is_some_and(|latest| {
                matches!(
                    latest.body,
                    super::EventBody::Message { content, .. }
                        if content.to_string().contains(text)
                )
            })
        };
        let sync = async |batch: &str, events: serde_json::Value| {
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": batch,
                    "rooms": { "join": { room_id: { "timeline": { "events": events } } } }
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
        };
        sync(
            "message",
            json!([{
                "type": "m.room.message", "event_id": "$message",
                "sender": "@writer:example.org", "origin_server_ts": 1,
                "content": { "msgtype": "m.text", "body": "first words" },
            }, {
                "type": "m.room.message", "event_id": "$edit",
                "sender": "@writer:example.org", "origin_server_ts": 2,
                "content": {
                    "msgtype": "m.text", "body": "* edited words",
                    "m.new_content": { "msgtype": "m.text", "body": "edited words" },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$message" },
                },
            }]),
        )
        .await;
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while !shows(&room, "edited words") {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the edit became the room preview");

        // A deletion of the message waiting to be sent hides its edit.
        let queue = room.send_queue();
        queue.set_enabled(false);
        let queued = queue
            .redact(event_id!("$message").to_owned(), None)
            .await
            .unwrap();
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while latest(&room).is_some() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the pending deletion hid the edit");
        assert!(queued.abort().await.unwrap());
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while !shows(&room, "edited words") {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("canceling the pending deletion showed the edit");

        // The deletion of the message itself, synced, erases the edit too.
        sync(
            "redaction",
            json!([{
                "type": "m.room.redaction", "event_id": "$redaction",
                "sender": "@writer:example.org", "origin_server_ts": 3,
                "redacts": "$message", "content": { "redacts": "$message" },
            }]),
        )
        .await;
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while latest(&room).is_some() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the deletion cleared the edit from the room preview");
    }

    #[tokio::test]
    async fn a_preview_warns_of_a_message_sent_in_the_clear_to_an_encrypted_room() {
        use dirac_protocol::timeline::Shield;
        use matrix_sdk::{
            config::SyncSettings, ruma::room_id, test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let mut room_updates = client.room_info_notable_update_receiver();
        client
            .latest_events()
            .await
            .unwrap()
            .listen_to_room(room_id)
            .await
            .unwrap();
        let mut told = async |id: &str, state: serde_json::Value| {
            server
                .mock_sync()
                .ok_json(json!({
                    "next_batch": id,
                    "rooms": { "join": { room_id: {
                        "state": { "events": state },
                        "timeline": { "events": [{
                            "type": "m.room.message", "event_id": id,
                            "sender": "@writer:example.org", "origin_server_ts": 1,
                            "content": { "msgtype": "m.text", "body": "hello" },
                        }] },
                    } } }
                }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
            tokio::time::timeout(super::Duration::from_secs(3), async {
                loop {
                    let latest = super::latest(&room, &super::MembersTold::default()).await;
                    if let Some(latest) = latest.filter(|l| l.event_id.as_deref() == Some(id)) {
                        return latest;
                    }
                    room_updates.recv().await.unwrap();
                }
            })
            .await
            .expect("the message became the room preview")
        };
        assert_eq!(told("$open", json!([])).await.shield, None);
        let encryption = json!([{
            "type": "m.room.encryption", "state_key": "", "event_id": "$encryption",
            "sender": "@writer:example.org", "origin_server_ts": 1,
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }]);
        let clear = told("$clear", encryption).await;
        assert_eq!(clear.shield, Some(Shield::SentInClear));
    }

    #[tokio::test]
    async fn a_preview_names_a_sender_who_is_no_hero_of_the_room() {
        use matrix_sdk::{
            config::SyncSettings, ruma::room_id, test_utils::mocks::MatrixMockServer,
        };
        use serde_json::json;

        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let room_id = room_id!("!room:example.org");
        let room = crate::account::fake::sync_joined_room(&server, &client, room_id).await;
        let mut room_updates = client.room_info_notable_update_receiver();
        client
            .latest_events()
            .await
            .unwrap()
            .listen_to_room(room_id)
            .await
            .unwrap();
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "named",
                "rooms": { "join": { room_id: {
                    "summary": { "m.heroes": ["@other:example.org"] },
                    "state": { "events": [{
                        "type": "m.room.member", "event_id": "$writer",
                        "state_key": "@writer:example.org", "sender": "@writer:example.org",
                        "origin_server_ts": 1,
                        "content": {
                            "membership": "join", "displayname": "Wren",
                            "avatar_url": "mxc://example.org/wren",
                        },
                    }] },
                    "timeline": { "events": [{
                        "type": "m.room.message", "event_id": "$hello",
                        "sender": "@writer:example.org", "origin_server_ts": 2,
                        "content": { "msgtype": "m.text", "body": "hello" },
                    }] },
                } } }
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();
        let requests = server.server().received_requests().await.unwrap().len();
        let told = super::MembersTold::default();
        let latest = tokio::time::timeout(super::Duration::from_secs(3), async {
            loop {
                if let Some(latest) = super::latest(&room, &told).await {
                    return latest;
                }
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the message became the room preview");
        let sender = latest.sender_profile.expect("the sender is known");
        assert_eq!(sender.user_id, "@writer:example.org");
        assert_eq!(sender.display_name.as_deref(), Some("Wren"));
        assert_eq!(sender.avatar_url.as_deref(), Some("mxc://example.org/wren"));
        assert_eq!(
            server.server().received_requests().await.unwrap().len(),
            requests,
            "nothing was asked for it"
        );
    }

    fn device(user: &str, device: &str, intent: Option<&str>) -> CallDevice {
        CallDevice {
            user_id: format!("@{user}:example.org"),
            device_id: device.to_owned(),
            state_key: String::new(),
            event_id: None,
            member_id: format!("@{user}:example.org:{device}"),
            received_ts: 0,
            joined_ts: 0,
            intent: intent.map(str::to_owned),
            expires_ts: 0,
            transports: Vec::new(),
        }
    }

    #[test]
    fn each_device_in_the_call_is_a_member_with_its_own_marker() {
        let devices = [
            device("alice", "A1", Some("audio")),
            device("bob", "B1", Some("audio")),
            device("carol", "C1", None),
            device("bob", "B2", Some("video")),
        ];
        let shown: Vec<_> = members(&devices)
            .into_iter()
            .map(|m| (m.user_id, m.device_id, m.audio_only))
            .collect();
        let member = |user: &str, device: &str, audio: bool| {
            (format!("@{user}:example.org"), device.to_owned(), audio)
        };
        // Bob, on voice from one device and video from another, is two.
        assert_eq!(
            shown,
            [
                member("alice", "A1", true),
                member("bob", "B1", true),
                member("carol", "C1", false),
                member("bob", "B2", false),
            ]
        );
    }
}
