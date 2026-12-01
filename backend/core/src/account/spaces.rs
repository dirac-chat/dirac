//! The `spaces` stream: every joined space with the children it lists, and
//! marking a room as read without opening it.

use std::collections::BTreeMap;

use dirac_protocol::rooms::{MarkRoomReadParams, SpaceChild, SpaceNode};
use matrix_sdk::{
    Room, RoomState,
    deserialized_responses::RawAnySyncOrStrippedState,
    latest_events::LatestEventValue,
    room::Receipts,
    ruma::{OwnedRoomId, events::StateEventType},
};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::{Active, unread};
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::{KeyedDiffer, raw_value},
};

/// One `m.space.child` event as a child, or nothing when the event does not
/// list one: a child without servers to reach it through has been removed.
fn child(event: &RawAnySyncOrStrippedState) -> Option<SpaceChild> {
    let event = match event {
        RawAnySyncOrStrippedState::Sync(raw) => raw_value(raw),
        RawAnySyncOrStrippedState::Stripped(raw) => raw_value(raw),
    }?;
    let content = event.get("content")?;
    let via: Vec<String> = content
        .get("via")?
        .as_array()?
        .iter()
        .filter_map(|server| server.as_str().map(str::to_owned))
        .collect();
    if via.is_empty() {
        return None;
    }
    Some(SpaceChild {
        room_id: event.get("state_key")?.as_str()?.to_owned(),
        via,
        order: content
            .get("order")
            .and_then(Value::as_str)
            .map(str::to_owned),
        suggested: content
            .get("suggested")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        ts: event
            .get("origin_server_ts")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
    })
}

async fn node(room: &Room) -> SpaceNode {
    let mut children: Vec<SpaceChild> =
        match room.get_state_events(StateEventType::SpaceChild).await {
            Ok(events) => events.iter().filter_map(child).collect(),
            Err(error) => {
                tracing::warn!(room = %room.room_id(), %error, "could not read a space's children");
                Vec::new()
            }
        };
    children.sort_by(|a, b| a.room_id.cmp(&b.room_id));
    SpaceNode {
        room_id: room.room_id().to_string(),
        children,
    }
}

fn is_joined_space(room: &Room) -> bool {
    room.state() == RoomState::Joined && room.is_space()
}

impl Active {
    pub(super) async fn spaces_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut updates = self.client.subscribe_to_all_room_updates();
        let mut nodes: BTreeMap<OwnedRoomId, SpaceNode> = BTreeMap::new();
        for room in self.client.joined_rooms() {
            if room.is_space() {
                nodes.insert(room.room_id().to_owned(), node(&room).await);
            }
        }
        let keyed = |nodes: &BTreeMap<OwnedRoomId, SpaceNode>| {
            nodes
                .values()
                .map(|n| (n.room_id.clone(), n.clone()))
                .collect::<Vec<_>>()
        };
        let mut differ = KeyedDiffer::new();
        differ.reset(keyed(&nodes));
        emitter.snap(&nodes.values().collect::<Vec<_>>());

        let mut memberships = self.client.room_info_notable_update_receiver();
        loop {
            // A sync response names the rooms it changed; only those are
            // read again. A membership change made from this device shows up
            // without one, on servers that do not send the room again after
            // a leave. After missed updates, every space is read again.
            let everything = |nodes: &BTreeMap<OwnedRoomId, SpaceNode>| {
                let mut all: Vec<OwnedRoomId> = nodes.keys().cloned().collect();
                all.extend(
                    self.client
                        .joined_rooms()
                        .iter()
                        .map(|r| r.room_id().to_owned()),
                );
                all
            };
            let touched: Vec<OwnedRoomId> = tokio::select! {
                update = updates.recv() => match update {
                    Ok(update) => update
                        .joined
                        .keys()
                        .chain(update.left.keys())
                        .chain(update.invited.keys())
                        .chain(update.knocked.keys())
                        .cloned()
                        .collect(),
                    Err(RecvError::Lagged(_)) => everything(&nodes),
                    Err(RecvError::Closed) => return Ok(()),
                },
                update = memberships.recv() => match update {
                    Ok(update) => {
                        let listed = nodes.contains_key(&update.room_id);
                        let joined_space =
                            self.client.get_room(&update.room_id).is_some_and(|r| is_joined_space(&r));
                        if listed == joined_space {
                            continue;
                        }
                        vec![update.room_id]
                    }
                    Err(RecvError::Lagged(_)) => everything(&nodes),
                    Err(RecvError::Closed) => return Ok(()),
                },
            };
            let mut changed = false;
            for room_id in touched {
                match self.client.get_room(&room_id).filter(is_joined_space) {
                    Some(room) => {
                        nodes.insert(room_id, node(&room).await);
                        changed = true;
                    }
                    None => changed |= nodes.remove(&room_id).is_some(),
                }
            }
            if changed {
                emitter.diff(&differ.update(keyed(&nodes)));
            }
        }
    }

    pub(super) async fn mark_room_read(&self, params: MarkRoomReadParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let cache = crate::util::room_event_cache(&room).await;
        // The receipt goes on the newest event held, thread replies included:
        // a receipt for the room as a whole marks everything before it read,
        // its threads too, as other clients mark a room read. A threaded
        // receipt for each thread is not sent: Continuwuity keeps one
        // receipt per user and would let the last of them replace this one.
        // The room's latest event is worked out after a sync has been taken
        // in and can still be the one before; it is the fallback only.
        let (newest, newest_in_room) = match &cache {
            Some((cache, _)) => (
                unread::newest_held(cache).await,
                unread::newest_in_room(cache).await,
            ),
            None => (None, None),
        };
        let latest = newest.or_else(|| match room.latest_event() {
            LatestEventValue::Remote(event) => event.event_id().map(ToOwned::to_owned),
            LatestEventValue::LocalHasBeenSent { event_id, .. } => Some(event_id),
            _ => None,
        });
        if let Some(latest) = latest {
            // The fully-read marker is where the room's own timeline was read
            // to, which a thread reply is not part of.
            let receipts = match newest_in_room {
                Some(event_id) => Receipts::new().fully_read_marker(event_id),
                None => Receipts::new(),
            };
            let receipts = if params.private {
                receipts.private_read_receipt(latest)
            } else {
                receipts.public_read_receipt(latest)
            };
            room.send_multiple_receipts(receipts)
                .await
                .context("marking the room as read")?;
        }
        if room.is_marked_unread() {
            room.set_unread_flag(false)
                .await
                .context("clearing the unread mark")?;
        }
        Ok(())
    }
}
