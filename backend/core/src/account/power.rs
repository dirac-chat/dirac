//! A room's power levels, as they were read: a room without them is not one
//! whose levels are empty, nor one they could not be read of.

use dirac_protocol::Json;
use matrix_sdk::{
    Room, RoomState,
    deserialized_responses::RawAnySyncOrStrippedState,
    ruma::events::{
        StateEventType,
        room::power_levels::{RoomPowerLevels, RoomPowerLevelsSource},
    },
};

use super::room::{power_level, state_json};

pub(super) enum Levels {
    /// The room has an `m.room.power_levels` event, with this content.
    Written(Json),
    /// It has none.
    Absent,
    /// Its state has not arrived, or could not be read.
    Unread,
}

impl Levels {
    pub async fn of(room: &Room) -> Self {
        match room
            .get_state_event(StateEventType::RoomPowerLevels, "")
            .await
        {
            Ok(Some(event)) => state_json(&event)
                .and_then(|event| event.get("content").cloned())
                .map_or(Self::Unread, Self::Written),
            Ok(None) if own_state_arrived(room).await => Self::Absent,
            Ok(None) => Self::Unread,
            Err(error) => {
                tracing::warn!(room = %room.room_id(), %error, "the power levels could not be read");
                Self::Unread
            }
        }
    }

    /// What the levels come to with the specification's defaults for them;
    /// `None` where they are not known.
    pub async fn in_force(&self, room: &Room) -> Option<RoomPowerLevels> {
        match self {
            Self::Written(_) => room.power_levels().await.ok(),
            Self::Absent => Some(without_event(room)),
            Self::Unread => None,
        }
    }

    /// The account's own level; `None` for a creator with unlimited power,
    /// which no level can take away and which is so without having read them.
    pub async fn own(&self, room: &Room) -> Option<i64> {
        if let Some(levels) = self.in_force(room).await {
            return power_level(levels.for_user(room.own_user_id()));
        }
        power_level(without_event(room).for_user(room.own_user_id())).map(|_| 0)
    }
}

/// Whether the room's own state has come: its creation comes with the rest of
/// it. An invitation tells of the creation too, but brings only a part of the
/// state and does not say which, and nothing more comes with the join itself.
async fn own_state_arrived(room: &Room) -> bool {
    !matches!(room.state(), RoomState::Invited | RoomState::Knocked)
        && room.creators().is_some()
        && matches!(
            room.get_state_event(StateEventType::RoomCreate, "").await,
            Ok(Some(RawAnySyncOrStrippedState::Sync(_)))
        )
}

/// Without the event the creator has 100 and everyone else 0; from room
/// version 12 on the creators have unlimited power, as always there.
fn without_event(room: &Room) -> RoomPowerLevels {
    RoomPowerLevels::new(
        RoomPowerLevelsSource::None,
        &room
            .clone_info()
            .room_version_rules_or_default()
            .authorization,
        room.creators().into_iter().flatten(),
    )
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        config::SyncSettings,
        ruma::{RoomId, events::TimelineEventType, user_id},
        test_utils::mocks::MatrixMockServer,
    };
    use serde_json::{Value, json};

    use super::Levels;

    const OTHER: &str = "@other:example.org";

    /// `content` is that of the room's levels, if it has any.
    fn state(own: &str, version: &str, creator: &str, content: Option<Value>) -> Value {
        let event = |event_type: &str, key: &str, sender: &str, content: Value| {
            json!({
                "type": event_type, "state_key": key, "sender": sender, "content": content,
                "event_id": format!("${event_type}-{key}"), "origin_server_ts": 1,
            })
        };
        let mut events = vec![
            event(
                "m.room.create",
                "",
                creator,
                json!({ "room_version": version, "creator": creator }),
            ),
            event("m.room.member", own, own, json!({ "membership": "join" })),
        ];
        events.extend(content.map(|content| event("m.room.power_levels", "", creator, content)));
        json!({ "state": { "events": events } })
    }

    /// How the levels were read, the account's own, and those of the others.
    async fn read(room: &matrix_sdk::Room) -> (&'static str, Option<i64>, Option<i64>) {
        let levels = Levels::of(room).await;
        let how = match &levels {
            Levels::Written(_) => "written",
            Levels::Absent => "absent",
            Levels::Unread => "unread",
        };
        let others = levels
            .in_force(room)
            .await
            .and_then(|levels| super::power_level(levels.for_user(user_id!("@guest:example.org"))));
        (how, levels.own(room).await, others)
    }

    #[tokio::test]
    async fn no_event_an_empty_one_and_none_read_are_three_things() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own = client.user_id().unwrap().to_owned();
        let own = own.as_str();
        let cases = [
            // Without the event the creator has 100, and nobody else anything.
            (
                "none",
                state(own, "10", own, None),
                ("absent", Some(100), Some(0)),
            ),
            (
                "not-mine",
                state(own, "10", OTHER, None),
                ("absent", Some(0), Some(0)),
            ),
            // With one that says nothing, the creator is like everyone.
            (
                "empty",
                state(own, "10", own, Some(json!({}))),
                ("written", Some(0), Some(0)),
            ),
            (
                "text",
                state(
                    own,
                    "9",
                    own,
                    Some(json!({ "users": { own: "60" }, "users_default": 5 })),
                ),
                ("written", Some(60), Some(5)),
            ),
            // From version 12 on a creator is above every level, whatever is written.
            (
                "v12-none",
                state(own, "12", own, None),
                ("absent", None, Some(0)),
            ),
            (
                "v12-empty",
                state(own, "12", own, Some(json!({}))),
                ("written", None, Some(0)),
            ),
            (
                "v12-not-mine",
                state(own, "12", OTHER, None),
                ("absent", Some(0), Some(0)),
            ),
            // Nothing of the room has arrived.
            ("nothing", json!({}), ("unread", Some(0), None)),
        ];
        let joined: serde_json::Map<String, Value> = cases
            .iter()
            .map(|(name, room, _)| (format!("!{name}:example.org"), room.clone()))
            .collect();
        let invite = json!({ "invite_state": { "events": [
            {
                "type": "m.room.create", "state_key": "", "sender": OTHER,
                "content": { "room_version": "10" },
            },
            {
                "type": "m.room.member", "state_key": own, "sender": OTHER,
                "content": { "membership": "invite" },
            },
        ] } });
        server
            .mock_sync()
            .ok_json(json!({
                "next_batch": "s1",
                "rooms": { "join": joined, "invite": { "!invited:example.org": invite } },
            }))
            .mock_once()
            .mount()
            .await;
        client.sync_once(SyncSettings::default()).await.unwrap();

        let room = |name: &str| {
            let id = RoomId::parse(format!("!{name}:example.org")).unwrap();
            client.get_room(&id).unwrap()
        };
        for (name, _, expected) in cases {
            assert_eq!(read(&room(name)).await, expected, "{name}");
        }
        // It may well have levels that the invitation does not bring.
        assert_eq!(read(&room("invited")).await, ("unread", Some(0), None));

        // What needs no level of its own needs these.
        let levels = Levels::of(&room("none")).await;
        let levels = levels.in_force(&room("none")).await.unwrap();
        assert_eq!(i64::from(levels.ban), 50);
        assert_eq!(i64::from(levels.kick), 50);
        assert_eq!(i64::from(levels.redact), 50);
        assert_eq!(i64::from(levels.invite), 0);
        assert_eq!(i64::from(levels.state_default), 50);
        assert_eq!(i64::from(levels.events_default), 0);
        assert!(
            !levels
                .events
                .contains_key(&TimelineEventType::RoomRedaction)
        );
    }

    /// Somebody who made a room, left it and joined it again by an invitation
    /// has no level there before the sync has brought the room's own state.
    #[tokio::test]
    async fn a_join_by_invitation_does_not_tell_that_there_are_no_levels() {
        let server = MatrixMockServer::new().await;
        let client = server.client_builder().build().await;
        let own = client.user_id().unwrap().to_owned();
        let own = own.as_str();
        let id = RoomId::parse("!back:example.org").unwrap();
        let brings = async |token: &str, rooms: Value| {
            server
                .mock_sync()
                .ok_json(json!({ "next_batch": token, "rooms": rooms }))
                .mock_once()
                .mount()
                .await;
            client.sync_once(SyncSettings::default()).await.unwrap();
        };
        let invite = json!({ "invite_state": { "events": [
            {
                "type": "m.room.create", "state_key": "", "sender": own,
                "content": { "room_version": "10", "creator": own },
            },
            {
                "type": "m.room.member", "state_key": own, "sender": OTHER,
                "content": { "membership": "invite" },
            },
        ] } });
        brings("s1", json!({ "invite": { "!back:example.org": invite } })).await;
        let room = client.get_room(&id).unwrap();
        assert_eq!(read(&room).await, ("unread", Some(0), None));

        server.mock_room_join(&id).ok().mount().await;
        client.join_room_by_id(&id).await.unwrap();
        assert_eq!(room.state(), matrix_sdk::RoomState::Joined);
        assert_eq!(read(&room).await, ("unread", Some(0), None));

        brings(
            "s2",
            json!({ "join": { "!back:example.org": state(own, "10", own, None) } }),
        )
        .await;
        assert_eq!(read(&room).await, ("absent", Some(100), Some(0)));
    }
}
