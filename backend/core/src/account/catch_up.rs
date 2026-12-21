//! Catching up an account whose oldest alerts the device's push queue
//! collapsed into one (`Backend::catch_up_within`): what is still unread in
//! those rooms is announced by this device's rules, each message as a push
//! of its own would be. Nothing the user would have been shown is lost, and
//! what was read meanwhile is not shown.

use std::sync::Arc;

use dirac_protocol::{BackendError, RawRequestParams};
use matrix_sdk::ruma::{OwnedEventId, OwnedRoomId, time::Instant};

use super::{Active, walks::Walk};
use crate::push::{CATCH_UP_PER_ROOM, CatchUpRooms, Push, PushOutcome};

/// Events a catch-up reads of a room per request, and requests at most.
const MESSAGE_PAGE: u32 = 50;
const MESSAGE_PAGES: usize = 4;

/// Rooms a catch-up of every room looks at at most.
const EVERY_ROOM_LIMIT: usize = 50;

impl Active {
    /// Announces what is still unread in `rooms`, by `deadline`: `Notified`
    /// when something was shown, `Nothing` when nothing was owed, `Failed`
    /// (to be handed over again) when the homeserver could not be asked or
    /// a message not judged in time. A retry is quick for what was already
    /// shown or found read.
    pub(crate) async fn catch_up(
        self: &Arc<Self>,
        tag: &str,
        rooms: &CatchUpRooms,
        deadline: Instant,
    ) -> PushOutcome {
        let alerts = match self.catch_up_alerts(rooms).await {
            Ok(alerts) => alerts,
            Err(error) => return PushOutcome::Failed(error),
        };
        let mut shown = false;
        for (room_id, event_id) in alerts {
            // Older than anything the sync will bring: not waited for.
            self.told.lock().unwrap().silent.insert(event_id.clone());
            let push = Push {
                tag: tag.to_owned(),
                room_id: Some(room_id.to_string()),
                event_id: Some(event_id.to_string()),
                unread: None,
                high_priority: false,
            };
            match self.handle_push(&push, deadline).await {
                PushOutcome::Failed(error) => return PushOutcome::Failed(error),
                PushOutcome::Notified => shown = true,
                _ => {}
            }
        }
        if shown {
            PushOutcome::Notified
        } else {
            PushOutcome::Nothing
        }
    }

    /// The alerts to judge, oldest first: each room's newest messages from
    /// others, as many as its conversation shows, for every room asked for
    /// at all. How many alerts collapsed does not narrow it: which messages
    /// notify is for this device's rules to say (a mentions-only room can
    /// have newer messages that do not), and whether each is unread is for
    /// the push path, as for a push of its own.
    async fn catch_up_alerts(
        &self,
        rooms: &CatchUpRooms,
    ) -> Result<Vec<(OwnedRoomId, OwnedEventId)>, BackendError> {
        let rooms: Vec<(OwnedRoomId, u32)> = match rooms {
            CatchUpRooms::Named(named) => named
                .iter()
                .filter(|(_, count)| *count > 0)
                .filter_map(|(room, _)| {
                    Some((
                        OwnedRoomId::try_from(room.as_str()).ok()?,
                        CATCH_UP_PER_ROOM,
                    ))
                })
                .collect(),
            CatchUpRooms::Every => self
                .rooms_with_unread()
                .await?
                .into_iter()
                .map(|room| (room, CATCH_UP_PER_ROOM))
                .collect(),
        };
        let own = self.client.user_id().map(ToOwned::to_owned);
        let mut alerts = Vec::new();
        for (room_id, count) in rooms {
            if count == 0 {
                continue;
            }
            // Page back until `count` messages from others are found: what
            // comes between them (reactions, deletions, state, the account's
            // own messages) does not count, so it cannot hide one.
            let mut found: Vec<OwnedEventId> = Vec::new();
            let mut from: Option<String> = None;
            let walk = Walk::of_history(&self.user_id, &room_id).await;
            for _ in 0..MESSAGE_PAGES {
                let mut query = vec![
                    ("dir".to_owned(), "b".to_owned()),
                    ("limit".to_owned(), MESSAGE_PAGE.to_string()),
                ];
                if let Some(from) = &from {
                    query.push(("from".to_owned(), from.clone()));
                }
                let response = match self
                    .raw_request(RawRequestParams {
                        method: "GET".to_owned(),
                        path: format!(
                            "/_matrix/client/v3/rooms/{}/messages",
                            encoded(room_id.as_str())
                        ),
                        query: Some(query),
                        body: None,
                    })
                    .await
                {
                    Ok(response) => response,
                    // Not a room of the account (any more): nothing of it
                    // is owed.
                    Err(error)
                        if error
                            .matrix
                            .as_ref()
                            .is_some_and(|m| matches!(m.status, 403 | 404)) =>
                    {
                        break;
                    }
                    Err(error) => return Err(error),
                };
                let chunk = response["chunk"].as_array().cloned().unwrap_or_default();
                let wanted = count as usize - found.len();
                found.extend(
                    chunk
                        .iter()
                        .filter(|event| {
                            let sender = event["sender"].as_str();
                            event.get("state_key").is_none()
                                && sender.is_some()
                                && sender != own.as_ref().map(|own| own.as_str())
                                && !matches!(
                                    event["type"].as_str(),
                                    Some("m.reaction" | "m.room.redaction") | None
                                )
                        })
                        .filter_map(|event| {
                            OwnedEventId::try_from(event["event_id"].as_str()?).ok()
                        })
                        .take(wanted),
                );
                from = response["end"].as_str().map(ToOwned::to_owned);
                if found.len() >= count as usize || chunk.is_empty() || from.is_none() {
                    break;
                }
            }
            walk.finish();
            found.reverse();
            alerts.extend(found.into_iter().map(|event| (room_id.clone(), event)));
        }
        Ok(alerts)
    }

    /// The rooms with something unread: those the homeserver's record of
    /// notifications lists unread, where it keeps one, and those this
    /// device counts unread.
    async fn rooms_with_unread(&self) -> Result<Vec<OwnedRoomId>, BackendError> {
        let mut rooms: Vec<OwnedRoomId> = Vec::new();
        match self
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/notifications".to_owned(),
                query: Some(vec![("limit".to_owned(), "100".to_owned())]),
                body: None,
            })
            .await
        {
            Ok(response) => {
                for item in response["notifications"].as_array().into_iter().flatten() {
                    if item["read"].as_bool() == Some(true) {
                        continue;
                    }
                    if let Some(room) = item["room_id"]
                        .as_str()
                        .and_then(|r| OwnedRoomId::try_from(r).ok())
                        && !rooms.contains(&room)
                    {
                        rooms.push(room);
                    }
                }
            }
            // Some homeservers keep no such record.
            Err(error)
                if error.matrix.as_ref().is_some_and(|m| {
                    m.errcode == "M_UNRECOGNIZED" || (m.status == 404 && m.errcode == "M_NOT_FOUND")
                }) => {}
            Err(error) => return Err(error),
        }
        for room in self.client.joined_rooms() {
            if room.num_unread_notifications() > 0 && !rooms.iter().any(|r| r == room.room_id()) {
                rooms.push(room.room_id().to_owned());
            }
        }
        rooms.truncate(EVERY_ROOM_LIMIT);
        Ok(rooms)
    }
}

/// A room ID as one segment of a path.
fn encoded(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~!:".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}
