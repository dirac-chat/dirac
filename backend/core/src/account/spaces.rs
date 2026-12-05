//! The `spaces` stream: every joined space with the children it lists, and
//! marking a room as read without opening it.

use std::collections::BTreeMap;

use dirac_protocol::rooms::{MarkRoomReadParams, SpaceChild, SpaceNode};
use matrix_sdk::{
    Room, RoomState,
    deserialized_responses::RawAnySyncOrStrippedState,
    room::Receipts,
    ruma::{
        OwnedEventId, OwnedRoomId, api::client::read_marker::set_read_marker,
        events::StateEventType,
    },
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
        // Before the snapshot, so that a membership changed on this device
        // while it is taken is not missed.
        let mut memberships = self.client.room_info_notable_update_receiver();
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
        // The threads with something unread that notifies, as the room's
        // count found them: v1.9.3 marked those too from a room's own menu.
        let notifying = match params.main_only {
            true => None,
            false => Some(self.book.get(&room, &self.rules()).await.notifying),
        };
        mark_read_with(
            &room,
            params.private,
            notifying.as_deref().map(Vec::as_slice),
            params.keep_marked_unread,
        )
        .await?;
        if !params.keep_marked_unread && room.is_marked_unread() {
            room.set_unread_flag(false)
                .await
                .context("clearing the unread mark")?;
        }
        Ok(())
    }
}

/// How many pages of history marking a room read fetches at most to find
/// the room's own latest event, and how many events each.
const MAIN_PAGES: usize = 5;
const MAIN_PAGE: u16 = 20;

/// Marks the room as read as v1.9.3 did: its read receipt (private or
/// public) and its fully-read marker together on one event
/// (`unread::read_target_of`; `threads`: the threads considered, none when
/// only the room's own timeline is, as v1.9.3 marked a whole list of
/// rooms), whatever the room's count says, with nothing fetched first
/// unless no event of the room's own timeline is held. A receipt for the
/// room as a whole on a thread reply reads the threads up to it too;
/// threaded receipts are not sent, since Continuwuity keeps one receipt per
/// user and would let the last of them replace this one. A room of which
/// this device has no event at all is left as it is, as v1.9.3 left it.
#[cfg(test)]
pub(crate) async fn mark_read(
    room: &Room,
    private: bool,
    threads: Option<&[OwnedEventId]>,
) -> Result<()> {
    mark_read_with(room, private, threads, false).await
}

/// `mark_read`, and with `keep_marked_unread` the room's manual unread mark
/// is left as it is, as v1.9.3's Inbox left it: the markers are sent on
/// their own, where the SDK's way of sending them clears the mark.
pub(crate) async fn mark_read_with(
    room: &Room,
    private: bool,
    threads: Option<&[OwnedEventId]>,
    keep_marked_unread: bool,
) -> Result<()> {
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return Ok(());
    };
    // A room whose newest events held here are all of its threads, or
    // relations of events not held (a reaction to an older thread reply),
    // has its own latest event further back: fetched, a page at a time, as
    // v1.9.3 held more of a room than a sliding sync brings.
    let mut pages = 0;
    let target = loop {
        let (target, found_main) = unread::read_target_in(room, &cache, threads).await;
        if found_main || pages == MAIN_PAGES {
            break target;
        }
        pages += 1;
        match cache.pagination().run_backwards_once(MAIN_PAGE).await {
            Ok(outcome) if !outcome.reached_start || !outcome.events.is_empty() => {}
            _ => break target,
        }
    };
    let Some(target) = target else {
        return Ok(());
    };
    let receipts = Receipts::new().fully_read_marker(target.clone());
    let receipts = if private {
        receipts.private_read_receipt(target)
    } else {
        receipts.public_read_receipt(target)
    };
    if keep_marked_unread {
        let Receipts {
            fully_read,
            public_read_receipt,
            private_read_receipt,
            ..
        } = receipts;
        let mut request = set_read_marker::v3::Request::new(room.room_id().to_owned());
        request.fully_read = fully_read;
        request.read_receipt = public_read_receipt;
        request.private_read_receipt = private_read_receipt;
        room.client()
            .send(request)
            .await
            .context("marking the room as read")?;
        return Ok(());
    }
    room.send_multiple_receipts(receipts)
        .await
        .context("marking the room as read")
}
