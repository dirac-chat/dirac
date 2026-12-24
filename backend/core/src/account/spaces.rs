//! The `spaces` stream: every joined space with the children it lists, and
//! marking a room as read without opening it.

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode,
    rooms::{MarkRoomReadParams, MarkRoomsReadParams, SpaceChild, SpaceNode},
};
use futures_util::{StreamExt, future::join_all, join, stream};
use matrix_sdk::{
    HttpError, Room, RoomState, SendOutsideWasm,
    deserialized_responses::RawAnySyncOrStrippedState,
    room::Receipts,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId,
        api::client::{config::set_room_account_data, read_marker::set_read_marker},
        events::{
            StateEventType,
            marked_unread::MarkedUnreadEventContent,
            receipt::{ReceiptThread, ReceiptType},
        },
        time::Instant,
    },
    sleep::sleep,
};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::{
    Active,
    auth::shut_down,
    kept::Kept,
    ledger::{self, MarkHere, MarkToClear, ReadHere, Scope},
    unread,
};
use crate::{
    conn::Emitter,
    error::{Context, IntoBackendError, Result},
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

/// The space with its children, or nothing when the store cannot say which it
/// has now.
async fn node(room: &Room) -> Option<SpaceNode> {
    let mut children: Vec<SpaceChild> =
        match room.get_state_events(StateEventType::SpaceChild).await {
            Ok(events) => events.iter().filter_map(child).collect(),
            Err(error) => {
                tracing::warn!(room = %room.room_id(), %error, "could not read a space's children");
                return None;
            }
        };
    children.sort_by(|a, b| a.room_id.cmp(&b.room_id));
    Some(SpaceNode {
        room_id: room.room_id().to_string(),
        children,
    })
}

fn is_joined_space(room: &Room) -> bool {
    room.state() == RoomState::Joined && room.is_space()
}

impl Active {
    pub(super) async fn spaces_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut updates = self.client.subscribe_to_all_room_updates_shared();
        // Before the snapshot, so that a membership changed on this device
        // while it is taken is not missed.
        let mut memberships = self.client.room_info_notable_update_receiver();
        let mut nodes: BTreeMap<OwnedRoomId, SpaceNode> = BTreeMap::new();
        // Those whose children could not be read: they stay as they were last
        // known, and are read again with the next change of any room.
        let mut unread: BTreeSet<OwnedRoomId> = BTreeSet::new();
        for room in self.client.joined_rooms() {
            if room.is_space() {
                match node(&room).await {
                    Some(node) => drop(nodes.insert(room.room_id().to_owned(), node)),
                    None => drop(unread.insert(room.room_id().to_owned())),
                }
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
        let mut complete = unread.is_empty();
        if complete {
            emitter.snap(&nodes.values().collect::<Vec<_>>());
        } else {
            emitter.snap_partial(&nodes.values().collect::<Vec<_>>());
        }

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
            let mut touched: BTreeSet<OwnedRoomId> = touched.into_iter().collect();
            touched.append(&mut unread);
            for room_id in touched {
                match self.client.get_room(&room_id).filter(is_joined_space) {
                    Some(room) => match node(&room).await {
                        Some(node) => {
                            nodes.insert(room_id, node);
                            changed = true;
                        }
                        None => drop(unread.insert(room_id)),
                    },
                    None => changed |= nodes.remove(&room_id).is_some(),
                }
            }
            if !complete && unread.is_empty() {
                complete = true;
                differ.reset(keyed(&nodes));
                emitter.snap(&nodes.values().collect::<Vec<_>>());
            } else if changed {
                emitter.diff(&differ.update(keyed(&nodes)));
            }
        }
    }

    pub(super) async fn mark_room_read(&self, params: MarkRoomReadParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        tracing::debug!(target: "dirac_core::reads_trace", room_id = %params.room_id, "mark room read");
        // Read here from now on, and shown so before anything else is done:
        // on a busy device the count and the look for the room's own latest
        // event take long, and the user's own act does not wait for them.
        // The rest waits for the homeserver.
        let (clear, mark) = match params.keep_marked_unread {
            true => (None, None),
            false => (
                self.book.mark_to_clear(&room),
                self.book.mark_here(&room, false),
            ),
        };
        // The threads with something unread that notifies, as the room's
        // count found them: v1.9.3 marked those too from a room's own menu.
        let notifying = match params.main_only {
            true => None,
            false => Some(self.book.get(&room, &self.rules()).await.notifying),
        };
        tracing::debug!(target: "dirac_core::reads_trace", room_id = %params.room_id, "mark room read: counted");
        let threads = notifying.as_deref().map(Vec::as_slice);
        let target = read_target(&room, threads, None).await;
        tracing::debug!(
            target: "dirac_core::reads_trace",
            room_id = %params.room_id,
            ?threads,
            ?target,
            "mark room read: target"
        );
        let here = match &target {
            Ok(Some(target)) => Some(self.book.read_here(&room, Scope::All, target, None).await),
            _ => None,
        };
        let read = RoomRead {
            room,
            target,
            here,
            mark,
            clear,
        };
        let writes = ReadWrites::for_one_room().keeping(&self.kept);
        self.write_room_read(read, params.private, &writes).await
    }

    pub(super) async fn mark_rooms_read(&self, params: MarkRoomsReadParams) -> Vec<String> {
        let mut seen = HashSet::new();
        // The visible badges first. The remaining rooms still get the normal
        // read request, but for one the homeserver has already.
        let (unread, remaining): (Vec<_>, Vec<_>) = params
            .room_ids
            .into_iter()
            .filter(|id| seen.insert(id.clone()))
            .partition(|id| {
                self.room(id).is_ok_and(|room| {
                    self.book.may_be_marked(&room)
                        || self
                            .book
                            .published(room.room_id())
                            .as_ref()
                            .is_some_and(has_unread)
                })
            });
        let shown_unread = unread.len();
        let mut failed = Vec::new();
        let mut rooms = Vec::new();
        for (at, room_id) in unread.into_iter().chain(remaining).enumerate() {
            match self.room(&room_id) {
                Ok(room) => rooms.push((room, at < shown_unread)),
                Err(_) => failed.push(room_id),
            }
        }

        // Where each room is read up to, and whether it is marked unread,
        // is taken now, for all of them, before any is written: the writes
        // go a few at a time and wait out the homeserver's rate limits, and
        // a message that arrives meanwhile was not there when the user asked,
        // nor was a mark set meanwhile on another device. (A room marked
        // unread when asked has its mark cleared, whatever another device did
        // with it since: the homeserver cannot compare it before the write.)
        let chosen: Vec<_> = stream::iter(rooms)
            .map(|(room, unread)| async move {
                let newest = newest_held(&room).await;
                let (target, found_main) = held_read_target(&room, None).await;
                let written = !unread
                    && match &target {
                        Some(target) => read_is_written(&room, target, params.private).await,
                        None => false,
                    };
                let here = match &target {
                    Some(target) if found_main => {
                        Some(self.book.read_here(&room, Scope::All, target, None).await)
                    }
                    _ => None,
                };
                let clear = self.book.mark_to_clear(&room);
                let mark = self.book.mark_here(&room, false);
                let read = RoomRead {
                    room,
                    target: Ok(target),
                    here,
                    mark,
                    clear,
                };
                (read, (!found_main).then_some(newest), written)
            })
            .buffered(8)
            .collect()
            .await;

        // Each room on its own: one whose latest message is still looked
        // for, or whose write the homeserver does not take, holds up none of
        // the others.
        let writes = &ReadWrites::default().keeping(&self.kept);
        let lookups = &tokio::sync::Semaphore::new(LOOKUPS);
        let written = chosen.into_iter().filter(|(.., written)| !written).map(
            |(mut read, look_from, _)| async move {
                let room_id = read.room.room_id().to_string();
                if let Some(newest) = look_from {
                    let _slot = lookups.acquire().await;
                    // Nothing was held when the user asked: what is now came
                    // since.
                    read.target = match newest.is_none() && newest_held(&read.room).await.is_some()
                    {
                        true => Ok(None),
                        false => read_target(&read.room, None, newest).await,
                    };
                    if let Ok(Some(target)) = &read.target {
                        let here = self.book.read_here(&read.room, Scope::All, target, None);
                        read.here = Some(here.await);
                    }
                }
                let result = self.write_room_read(read, params.private, writes).await;
                result.err().map(|error| {
                    tracing::warn!(%error, "marking a room as read failed");
                    room_id
                })
            },
        );
        failed.extend(join_all(written).await.into_iter().flatten());
        failed
    }

    /// Writes a room's read up to where it was chosen when the user asked,
    /// and read here since.
    async fn write_room_read(
        &self,
        read: RoomRead,
        private: bool,
        writes: &ReadWrites,
    ) -> Result<()> {
        let RoomRead {
            room,
            target,
            here,
            mark,
            clear,
        } = read;
        // Kept from here on, over a close too, until the homeserver has them.
        let read_kept = match (&target, &here) {
            (Ok(Some(target)), Some(here)) => {
                self.keep_read(&room, Scope::All, target, private, here)
                    .await
            }
            _ => None,
        };
        let clear_kept = clear
            .is_some()
            .then(|| self.kept.clear(room.room_id()))
            .flatten();
        // Its manual mark goes also where nothing is found to read up to, and
        // does not wait for the read to be placed.
        let (written, cleared) = join!(
            async {
                let written = match target? {
                    Some(target) => {
                        self.write_room_target(&room, target, here, private, writes)
                            .await
                    }
                    None => Ok(()),
                };
                if let Some(kept) = read_kept {
                    kept.done();
                }
                written
            },
            async {
                let cleared = match &clear {
                    Some(clear) => clear_unread_mark(&room, writes, || clear.stands()).await,
                    None => Ok(()),
                };
                if let Some(kept) = clear_kept {
                    kept.done();
                }
                cleared
            }
        );
        if cleared.is_ok()
            && let Some(mark) = mark
        {
            mark.taken();
        }
        written.and(cleared)
    }

    async fn write_room_target(
        &self,
        room: &Room,
        target: OwnedEventId,
        here: Option<ReadHere>,
        private: bool,
        writes: &ReadWrites,
    ) -> Result<()> {
        let mut turn = self.read_turn(room.room_id()).await;
        let mut placing = Box::pin(self.read_further_elsewhere(room, &target));
        // The user waits: placing the receipts of other devices does not hold
        // the read back.
        let further = match writes.one_room {
            true => matrix_sdk::timeout::timeout(&mut placing, KEEP_READ_WITHIN).await,
            false => Ok(None),
        };
        let late = further.is_err();
        let up_to = further.ok().flatten().unwrap_or_else(|| target.clone());
        if !self.read_goes_back(room, &turn, &up_to).await {
            self.reading_here(room.room_id(), &up_to).await;
            write_markers(room, up_to.clone(), private, writes).await?;
            *turn = Some(up_to);
        }
        if let Some(here) = here {
            here.taken();
        }
        drop(turn);
        // Another device had read further after all: a homeserver that let
        // this read replace that one gets it back.
        if late && let Some(further) = placing.await {
            let mut turn = self.read_turn(room.room_id()).await;
            if !self.read_goes_back(room, &turn, &further).await {
                write_markers(room, further.clone(), private, writes).await?;
                *turn = Some(further);
            }
        }
        Ok(())
    }

    /// Where another device has read the room further than `target`: its
    /// receipt can be ahead of the events the room currently shows, including
    /// on a reply in a hidden thread. None too where the order is not known.
    async fn read_further_elsewhere(&self, room: &Room, target: &EventId) -> Option<OwnedEventId> {
        let mut stored = Vec::from_iter(ledger::fully_read(room).await);
        for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
            if let Ok(Some((receipt, _))) = room
                .load_user_receipt(kind, &ReceiptThread::Unthreaded, room.own_user_id())
                .await
            {
                stored.push(receipt);
            }
        }
        let mut further: Option<OwnedEventId> = None;
        for stored in stored {
            let from = further.as_deref().unwrap_or(target);
            if self.read_order_in_time(room, from, &stored).await == Some(true) {
                further = Some(stored);
            }
        }
        further
    }
}

/// A room being marked as read, as it was when the user asked.
struct RoomRead {
    room: Room,
    /// Up to where; none in a room without any event, and an error where it
    /// was not found.
    target: Result<Option<OwnedEventId>>,
    here: Option<ReadHere>,
    mark: Option<MarkHere>,
    clear: Option<MarkToClear>,
}

/// Whether the homeserver has this very read already: the marker and the
/// room's receipt of the kind that would be written, both on `target`.
async fn read_is_written(room: &Room, target: &EventId, private: bool) -> bool {
    let kind = match private {
        true => ReceiptType::ReadPrivate,
        false => ReceiptType::Read,
    };
    let receipt = room
        .load_user_receipt(kind, &ReceiptThread::Unthreaded, room.own_user_id())
        .await;
    matches!(receipt, Ok(Some((receipt, _))) if receipt == target)
        && ledger::fully_read(room).await.as_deref() == Some(target)
}

fn has_unread(count: &ledger::Counting) -> bool {
    count.latest_unread
        || !count.entries.is_empty()
        || count.counts != unread::Counts::default()
        || count.unknown != unread::Unknown::default()
        || count.floor.is_some()
        || count.server.notifications.unwrap_or_default() > 0
        || count.server.highlights.unwrap_or_default() > 0
}

/// How many rooms of a list have their latest message looked for at once.
const LOOKUPS: usize = 4;

/// How long finding out whether another device read further takes at most.
const KEEP_READ_WITHIN: Duration = Duration::from_secs(2);

/// How many pages of history marking a room read fetches at most to find
/// the room's own latest event, and how many events each.
const MAIN_PAGES: usize = 5;
const MAIN_PAGE: u16 = 20;

/// Marks the room as read as v1.9.3 did: its read receipt (private or
/// public) and its fully-read marker together on one event
/// (`unread::read_target_in`; `threads`: the threads considered, none when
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
    if let Some(target) = read_target(room, threads, None).await? {
        let writes = ReadWrites::for_one_room();
        write_markers(room, target, private, &writes).await?;
        if room.is_marked_unread() {
            clear_unread_mark(room, &writes, || true).await?;
        }
    }
    Ok(())
}

/// The target of `read_target` among the events held, nothing fetched, and
/// whether an event of the room's own timeline was among them.
async fn held_read_target(
    room: &Room,
    threads: Option<&[OwnedEventId]>,
) -> (Option<OwnedEventId>, bool) {
    match crate::util::room_event_cache(room).await {
        Some((cache, _handles)) => unread::read_target_in(room, &cache, threads, None).await,
        None => (None, true),
    }
}

/// The newest event of the room this device holds now.
async fn newest_held(room: &Room) -> Option<OwnedEventId> {
    let (cache, _handles) = crate::util::room_event_cache(room).await?;
    cache
        .rfind_map_event_in_memory_by(|event| event.event_id().map(ToOwned::to_owned))
        .await
        .ok()
        .flatten()
}

const LOOKING: &str = "looking for the room's latest message";

/// Where the room is read up to, its own latest event fetched if need be;
/// none only in a room without any event. An error where that event was not
/// found: the homeserver did not give it, or `MAIN_PAGES` more pages hold
/// nothing but threads (the next try goes on from there). `asked_at`: the
/// newest event held when the user asked, if that was a while ago.
async fn read_target(
    room: &Room,
    threads: Option<&[OwnedEventId]>,
    asked_at: Option<OwnedEventId>,
) -> Result<Option<OwnedEventId>> {
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return Ok(None);
    };
    // What arrived since the user asked, or arrives while the history is
    // fetched, was not there to be read.
    let since = asked_at.is_some();
    let newest = match asked_at {
        Some(asked_at) => Some(asked_at),
        None => newest_held(room).await,
    };
    // A room whose newest events held here are all of its threads, or
    // relations of events not held (a reaction to an older thread reply),
    // has its own latest event further back: fetched, a page at a time, as
    // v1.9.3 held more of a room than a sliding sync brings.
    let mut pages = 0;
    loop {
        let up_to = newest.as_deref().filter(|_| since || pages > 0);
        let (target, found_main) = unread::read_target_in(room, &cache, threads, up_to).await;
        if found_main {
            return Ok(target);
        }
        if pages == MAIN_PAGES {
            return target.map(Some).ok_or_else(|| {
                BackendError::new(
                    ErrorCode::Network,
                    "the room's latest message is further back",
                )
            });
        }
        pages += 1;
        // A gap above the newest events held (a held room's sync skipped
        // part of its history) is what lies before them: filled first, as
        // a back-pagination goes on from the oldest event held.
        let newest_gap = cache
            .inner_gaps()
            .await
            .ok()
            .and_then(|gaps| gaps.last().map(|gap| gap.token.clone()));
        if let Some(token) = newest_gap {
            match cache.pagination().fill_gap(&token, MAIN_PAGE).await {
                Ok(_) => continue,
                Err(_) if target.is_some() => return Ok(target),
                Err(error) => return Err(error).context(LOOKING),
            }
        }
        match cache.pagination().run_backwards_once(MAIN_PAGE).await {
            Ok(outcome) if !outcome.reached_start || !outcome.events.is_empty() => {}
            Ok(_) => return Ok(target),
            Err(_) if target.is_some() => return Ok(target),
            Err(error) => return Err(error).context(LOOKING),
        }
    }
}

pub(super) async fn write_markers(
    room: &Room,
    target: OwnedEventId,
    private: bool,
    writes: &ReadWrites,
) -> Result<()> {
    let receipts = Receipts::new().fully_read_marker(target.clone());
    let receipts = if private {
        receipts.private_read_receipt(target)
    } else {
        receipts.public_read_receipt(target)
    };
    // The request of `send_multiple_receipts`, sent here because its answer
    // says when to come back, and the SDK does not try again in a browser.
    let mut request = set_read_marker::v3::Request::new(room.room_id().to_owned());
    request.fully_read = receipts.fully_read;
    request.read_receipt = receipts.public_read_receipt;
    request.private_read_receipt = receipts.private_read_receipt;
    let client = room.client();
    writes
        .write("marking the room as read", || {
            client.send_until_answered(
                request.clone(),
                Some(client.request_config().disable_retry()),
            )
        })
        .await?;
    Ok(())
}

/// Clears the room's manual unread mark, as long as it `stands`: one the
/// user sets while the homeserver does not take this is not cleared.
pub(super) async fn clear_unread_mark(
    room: &Room,
    writes: &ReadWrites,
    stands: impl Fn() -> bool + SendOutsideWasm,
) -> Result<()> {
    let client = room.client();
    let request = set_room_account_data::v3::Request::new(
        room.own_user_id().to_owned(),
        room.room_id().to_owned(),
        &MarkedUnreadEventContent::new(false),
    )
    .context("preparing unread account data")?;
    writes
        .write_while(stands, "clearing the unread mark", || async {
            client
                .send(request.clone())
                .with_request_config(client.request_config().disable_retry())
                .await
        })
        .await?;
    Ok(())
}

/// What a read's write failed with.
pub(super) trait ReadError: IntoBackendError {
    /// Whether the same write may still be taken: anything but Matrix's own
    /// refusal of it.
    fn may_pass(&self) -> bool;
}

impl ReadError for HttpError {
    fn may_pass(&self) -> bool {
        HttpError::may_pass(self)
    }
}

impl ReadError for matrix_sdk::Error {
    fn may_pass(&self) -> bool {
        matches!(self, matrix_sdk::Error::Http(error) if error.may_pass())
    }
}

impl ReadError for matrix_sdk_ui::timeline::Error {
    fn may_pass(&self) -> bool {
        matches!(self, matrix_sdk_ui::timeline::Error::Sdk(error) if ReadError::may_pass(error))
    }
}

/// The waits between the tries of a write the homeserver did not take, when
/// it does not say how long: 2, 4 and then 8 seconds, and 30 once it went on
/// for more than a minute.
pub(super) fn next_try(attempt: u32) -> Duration {
    let seconds = match attempt {
        0 => 2,
        1 => 4,
        2..=9 => 8,
        _ => 30,
    };
    Duration::from_millis(seconds * if cfg!(test) { 50 } else { 1_000 })
}

/// The writes of a read. One that the homeserver limits, does not answer or
/// cannot take now is tried again until it is taken: the room is read here
/// already, and the user has nothing to do about it. Only Matrix's own
/// refusal ends it. The reads of a room go in the order asked
/// (`Active::read_turn`), and none goes back behind the last, so that the
/// latest stands.
pub(super) struct ReadWrites {
    /// When the homeserver takes the next write, for all rooms of a list, by
    /// its own word: a write that fails otherwise waits alone.
    resume_at: Mutex<Option<Instant>>,
    /// The writes under way; one that waits for its next try holds no slot.
    slots: tokio::sync::Semaphore,
    /// One room, rather than a list of them.
    one_room: bool,
    /// Told when a write does not go through for now.
    kept: Option<Arc<Kept>>,
}

impl Default for ReadWrites {
    fn default() -> Self {
        Self {
            resume_at: Mutex::default(),
            slots: tokio::sync::Semaphore::new(4),
            one_room: false,
            kept: None,
        }
    }
}

impl ReadWrites {
    pub(super) fn for_one_room() -> Self {
        Self {
            one_room: true,
            ..Self::default()
        }
    }

    /// The writes of what is kept over a close until they went through.
    pub(super) fn keeping(self, kept: &Arc<Kept>) -> Self {
        Self {
            kept: Some(kept.clone()),
            ..self
        }
    }

    pub(super) async fn write<T, E, F>(
        &self,
        what: &str,
        send: impl FnMut() -> F + SendOutsideWasm,
    ) -> Result<()>
    where
        E: ReadError,
        F: std::future::Future<Output = std::result::Result<T, E>> + SendOutsideWasm,
    {
        self.write_while(|| true, what, send).await
    }

    /// `write`, given up once it is no longer `wanted`. It ends with the
    /// account: what is kept is written by the next start, and not by both.
    pub(super) async fn write_while<T, E, F>(
        &self,
        wanted: impl Fn() -> bool + SendOutsideWasm,
        what: &str,
        send: impl FnMut() -> F + SendOutsideWasm,
    ) -> Result<()>
    where
        E: ReadError,
        F: std::future::Future<Output = std::result::Result<T, E>> + SendOutsideWasm,
    {
        let stopped = async {
            match &self.kept {
                Some(kept) => kept.stopped().await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            () = stopped => Err(shut_down()),
            written = self.try_while(wanted, what, send) => written,
        }
    }

    async fn try_while<T, E, F>(
        &self,
        wanted: impl Fn() -> bool + SendOutsideWasm,
        what: &str,
        mut send: impl FnMut() -> F + SendOutsideWasm,
    ) -> Result<()>
    where
        E: ReadError,
        F: std::future::Future<Output = std::result::Result<T, E>> + SendOutsideWasm,
    {
        let mut attempt = 0;
        loop {
            let slot = loop {
                let slot = self.slots.acquire().await;
                let resume_at = *self.resume_at.lock().unwrap();
                match resume_at.and_then(|time| time.checked_duration_since(Instant::now())) {
                    Some(delay) => {
                        drop(slot);
                        sleep(delay).await;
                    }
                    None => break slot,
                }
            };
            if !wanted() {
                return Ok(());
            }
            // The SDK's error is not held over the wait.
            let error = match send().await {
                Ok(_) => return Ok(()),
                Err(error) if error.may_pass() => error.into_backend_error(),
                Err(error) => return Err(error).context(what),
            };
            drop(slot);
            if let Some(kept) = &self.kept {
                kept.trouble();
            }
            let asked = error
                .matrix
                .as_ref()
                .and_then(|info| info.retry_after_ms)
                .map(|ms| Duration::from_millis(u64::from(ms)));
            let delay = asked.unwrap_or_default().max(next_try(attempt));
            tracing::info!(%error, ?delay, "{what} did not go through, trying again");
            attempt += 1;
            if limited(&error) {
                let mut resume_at = self.resume_at.lock().unwrap();
                *resume_at = (*resume_at).max(Some(Instant::now() + delay));
            }
            sleep(delay).await;
        }
    }
}

/// Whether the homeserver refuses requests for a while, whatever they are.
fn limited(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|info| info.retry_after_ms.is_some() || info.errcode == "M_LIMIT_EXCEEDED")
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests;
