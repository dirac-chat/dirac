//! The `rooms` stream: every room the account has not left, keyed by room ID.
//!
//! The SDK's room list service hard-codes its order, while the UI sorts and
//! groups rooms in several ways of its own. So the backend streams the rooms
//! as a keyed map and leaves filtering and sorting to the UI's replica.

use std::{
    collections::{BTreeSet, HashMap},
    sync::Arc,
    time::Duration,
};

use super::{
    Active,
    call_members::CallDevice,
    ledger::{self, Book},
    members_told::MembersTold,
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
    timeline::{EventBody, EventSummary},
};
use eyeball_im::VectorDiff;
use futures_util::{FutureExt, StreamExt, pin_mut, stream};
use matrix_sdk::{
    Room, RoomMemberships, RoomState,
    latest_events::LatestEventValue,
    notification_settings::RoomNotificationMode,
    ruma::{OwnedRoomId, events::room::member::MembershipState},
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

fn latest(room: &Room) -> Option<EventSummary> {
    match room.latest_event() {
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
            })
        }
        LatestEventValue::RemoteInvite {
            event_id,
            timestamp,
            inviter,
        } => Some(EventSummary {
            event_id: event_id.map(|id| id.to_string()),
            sender: inviter.map(|u| u.to_string()).unwrap_or_default(),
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
        }),
        LatestEventValue::LocalIsSending(value)
        | LatestEventValue::LocalHasBeenSent { value, .. } => {
            Some(local_latest(room, &value, false))
        }
        LatestEventValue::LocalCannotBeSent(value) => Some(local_latest(room, &value, true)),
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
        latest: latest(room),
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
const CALL_RECHECK: Duration = Duration::from_secs(60);

/// How many rooms are summarized at once.
const SUMMARIES_AT_ONCE: usize = 8;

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
    /// What each of the rooms shows, in their order. Each reads the store a
    /// few times, so several are worked out at once.
    async fn summaries(&self, rooms: Vec<Room>) -> Vec<(OwnedRoomId, RoomSummary)> {
        let rules = &self.rules();
        stream::iter(rooms.into_iter().map(|room| {
            Box::pin(async move {
                let summary = summarize(&room, rules, &self.book, &self.members_told).await;
                (room.room_id().to_owned(), summary)
            })
        }))
        .buffered(SUMMARIES_AT_ONCE)
        .collect()
        .await
    }

    pub(super) async fn rooms_stream(&self, emitter: &Emitter) -> Result<()> {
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
        let rooms = self.client.rooms().into_iter().filter(listed).collect();
        let rooms = self.summaries(rooms).await;
        emitter.snap(&rooms.iter().map(|(_, summary)| summary).collect::<Vec<_>>());
        let mut sent: HashMap<OwnedRoomId, RoomSummary> = rooms.into_iter().collect();

        while let Some(first) = changes.next().await {
            // Sync responses touch many rooms at once; gather everything that
            // is already waiting so each room is sent once.
            let mut batch = vec![first];
            while let Some(Some(more)) = changes.next().now_or_never() {
                batch.push(more);
            }

            let mut touched = BTreeSet::new();
            let mut reset = false;
            for change in batch {
                match change {
                    Change::Touch(Touch::Room(room_id)) => {
                        touched.insert(room_id);
                    }
                    Change::Touch(Touch::All) => reset = true,
                    Change::Clock => touched.extend(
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
                // Every room is looked at again, those no longer there too,
                // and sent only if it is not as it was sent: a sync that
                // touches a few hundred rooms is enough to come here.
                let rooms = self.client.rooms();
                touched.extend(rooms.iter().map(|room| room.room_id().to_owned()));
                touched.extend(sent.keys().cloned());
            }

            let mut rooms = Vec::with_capacity(touched.len());
            let mut ops = Vec::new();
            for room_id in touched {
                match self.client.get_room(&room_id).filter(listed) {
                    Some(room) => rooms.push(room),
                    None => {
                        if sent.remove(&room_id).is_some() {
                            ops.push(KeyedOp::Remove {
                                key: room_id.to_string(),
                            });
                        }
                    }
                }
            }
            for (room_id, summary) in self.summaries(rooms).await {
                if sent.get(&room_id) != Some(&summary) {
                    sent.insert(room_id, summary.clone());
                    ops.push(KeyedOp::Upsert { value: summary });
                }
            }
            if !ops.is_empty() {
                emitter.diff(&ops);
            }
            tracing::debug!(target: "dirac_core::reads_trace", ops = ops.len(), all = reset, took = ?started.elapsed(), "rooms: touched");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::{CallDevice, members};

    /// When every room is looked at again (other rules, or more changes in
    /// one sync than were kept for this stream), the rooms that are as they
    /// were are not sent again: the list of a large account is megabytes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_whole_list_is_sent_once() {
        use std::sync::Arc;

        use dirac_protocol::Down;
        use serde_json::json;

        let homeserver = |received: &crate::account::fake::Received| {
            if !received.path.ends_with("simplified_msc3575/sync") {
                return None;
            }
            let first = !received.target.contains("pos=");
            if !first {
                // Nothing new, as a long poll says it.
                std::thread::sleep(super::Duration::from_millis(200));
            }
            let room = |name: &str| {
                json!({
                    "name": name, "initial": true,
                    "required_state": [{
                        "type": "m.room.name", "state_key": "", "sender": "@ann:example.org",
                        "event_id": format!("${name}"), "origin_server_ts": 1,
                        "content": { "name": name },
                    }],
                })
            };
            let rooms = match first && received.body["conn_id"] == "room-list" {
                true => {
                    json!({ "!hall:example.org": room("Hall"), "!yard:example.org": room("Yard") })
                }
                false => json!({}),
            };
            Some((
                200,
                json!({ "pos": "1", "lists": { "all_rooms": { "count": 2 } }, "rooms": rooms }),
            ))
        };
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(homeserver).await;
        let (sender, mut sent) = tokio::sync::mpsc::unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let stream = tokio::spawn({
            let active = active.clone();
            async move {
                let emitter = crate::conn::Emitter::new(connection, 1);
                active.rooms_stream(&emitter).await
            }
        });
        let mut shown = std::collections::BTreeSet::new();
        let mut snapshots = 0;
        let mut take = |message: Down, shown: &mut std::collections::BTreeSet<String>| {
            let rooms: Vec<serde_json::Value> = match message {
                Down::Snap { data, .. } => {
                    snapshots += 1;
                    serde_json::from_value(data).unwrap()
                }
                Down::Diff { ops, .. } => ops.iter().map(|op| op["value"].clone()).collect(),
                _ => Vec::new(),
            };
            let names = rooms.iter().filter_map(|room| room["name"].as_str());
            shown.extend(names.map(str::to_owned));
            snapshots
        };
        tokio::time::timeout(super::Duration::from_secs(10), async {
            while shown.len() < 2 {
                take(sent.recv().await.expect("the stream runs"), &mut shown);
            }
        })
        .await
        .expect("both rooms are listed");

        let quiet = super::Duration::from_secs(1);
        for _ in 0..3 {
            active.unread_rules.send_modify(|_| ());
            while let Ok(Some(message)) = tokio::time::timeout(quiet, sent.recv()).await {
                assert_eq!(take(message, &mut shown), 1, "the whole list came again");
            }
        }
        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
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
                if let Some(shown) = super::latest(&room) {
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
            while super::latest(&room).is_none() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the message became the room preview");
        assert!(matches!(
            super::latest(&room).unwrap().body,
            super::EventBody::Message { content, .. } if content["body"] == "delete this"
        ));

        let queue = room.send_queue();
        queue.set_enabled(false);
        let queued = queue
            .redact(event_id!("$message").to_owned(), None)
            .await
            .unwrap();
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while super::latest(&room).is_some() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the pending deletion hid the preview");
        assert!(queued.abort().await.unwrap());
        tokio::time::timeout(super::Duration::from_secs(3), async {
            while super::latest(&room).is_none() {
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
            while super::latest(&room).is_some() {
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
            super::latest(room).is_some_and(|latest| {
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
            while super::latest(&room).is_some() {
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
            while super::latest(&room).is_some() {
                room_updates.recv().await.unwrap();
            }
        })
        .await
        .expect("the deletion cleared the edit from the room preview");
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
