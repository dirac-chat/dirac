//! The `spaces` stream: every joined space with the children it lists, and
//! marking a room as read without opening it.

use std::{
    collections::{BTreeMap, HashSet},
    sync::Mutex,
    time::Duration,
};

use dirac_protocol::{
    ErrorCode,
    rooms::{MarkRoomReadParams, MarkRoomsReadParams, SpaceChild, SpaceNode},
};
use futures_util::{StreamExt, stream};
use matrix_sdk::{
    Room, RoomState, SendOutsideWasm,
    deserialized_responses::RawAnySyncOrStrippedState,
    room::Receipts,
    ruma::{
        OwnedEventId, OwnedRoomId,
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
    ledger::{self, MarkHere, ReadHere, Scope},
    unread,
};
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
        let mut updates = self.client.subscribe_to_all_room_updates_shared();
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
        tracing::debug!(target: "dirac_core::reads_trace", room_id = %params.room_id, "mark room read");
        // Read here from now on, and shown so before anything else is done:
        // on a busy device the count and the look for the room's own latest
        // event take long, and the user's own act does not wait for them.
        // The rest waits for the homeserver.
        let mark = match params.keep_marked_unread {
            true => None,
            false => self.book.mark_here(&room, false),
        };
        // The threads with something unread that notifies, as the room's
        // count found them: v1.9.3 marked those too from a room's own menu.
        let notifying = match params.main_only {
            true => None,
            false => Some(self.book.get(&room, &self.rules()).await.notifying),
        };
        tracing::debug!(target: "dirac_core::reads_trace", room_id = %params.room_id, "mark room read: counted");
        let threads = notifying.as_deref().map(Vec::as_slice);
        // Up to what is held, where it holds the room's own timeline;
        // further back otherwise. What stands for that timeline among the
        // events held then (a reaction to a thread reply) is no place to read
        // up to: a read there would read the reply, which is not held.
        let (held, found_main) = held_read_target(&room, threads).await;
        let target = match found_main {
            true => held,
            false => read_target(&room, threads).await,
        };
        tracing::debug!(
            target: "dirac_core::reads_trace",
            room_id = %params.room_id,
            ?threads,
            found_main,
            ?target,
            "mark room read: target"
        );
        let here = match &target {
            Some(target) => Some(self.book.read_here(&room, Scope::All, target, None).await),
            None => None,
        };
        let room_id = params.room_id.clone();
        let here = (here, mark);
        let writes = ReadWrites::for_one_room();
        self.write_room_read(&room_id, target, here, params, &writes)
            .await
    }

    pub(super) async fn mark_rooms_read(&self, params: MarkRoomsReadParams) -> Vec<String> {
        let writes = ReadWrites::default();
        let writes = &writes;
        let mut seen = HashSet::new();
        // Clear the visible badges first. The remaining rooms still get the
        // normal read request, including ones whose stored markers match.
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

        // Where each room is read up to, and whether it is marked unread,
        // is taken now, for all of them, before any is written: the writes
        // go a few at a time and wait out the homeserver's rate limits, and
        // a message that arrives meanwhile was not there when the user asked,
        // nor was a mark set meanwhile on another device. (A room marked
        // unread when asked has its mark cleared, whatever another device did
        // with it since: the homeserver cannot compare it before the write.)
        let chosen = |rooms: Vec<String>| async move {
            stream::iter(rooms)
                .map(|room_id| async move {
                    let (target, here, marked) = match self.room(&room_id) {
                        Ok(room) => {
                            let target = read_target(&room, None).await;
                            let here = match &target {
                                Some(target) => {
                                    Some(self.book.read_here(&room, Scope::All, target, None).await)
                                }
                                None => None,
                            };
                            let marked = self.book.may_be_marked(&room);
                            (target, (here, self.book.mark_here(&room, false)), marked)
                        }
                        Err(_) => (None, (None, None), false),
                    };
                    (room_id, target, here, marked)
                })
                .buffered(8)
                .collect::<Vec<_>>()
                .await
        };
        let unread = chosen(unread).await;
        let remaining = chosen(remaining).await;
        let mut failed = Vec::new();
        for rooms in [unread, remaining] {
            let batch_failures: Vec<_> = stream::iter(rooms)
                .map(|(room_id, target, here, marked)| async move {
                    let result = self
                        .write_room_read(
                            &room_id,
                            target,
                            here,
                            MarkRoomReadParams {
                                room_id: room_id.clone(),
                                private: params.private,
                                main_only: true,
                                // Marked unread since, on another device: the
                                // newer wish stands.
                                keep_marked_unread: !marked,
                            },
                            writes,
                        )
                        .await;
                    result.err().map(|error| {
                        tracing::warn!(%error, "marking a room as read failed");
                        room_id
                    })
                })
                .buffer_unordered(4)
                .filter_map(std::future::ready)
                .collect()
                .await;
            failed.extend(batch_failures);
        }
        failed
    }

    /// Writes a room's read up to `target`, chosen when the user asked and
    /// read here since (`here`).
    async fn write_room_read(
        &self,
        room_id: &str,
        target: Option<OwnedEventId>,
        (here, mark): (Option<ReadHere>, Option<MarkHere>),
        params: MarkRoomReadParams,
        writes: &ReadWrites,
    ) -> Result<()> {
        let room = self.room(room_id)?;
        if let Some(mut target) = target {
            let mut turn = self.read_turn(room.room_id()).await;
            if writes.one_room {
                // The user waits: placing the receipts of other devices does
                // not hold the read back.
                target = matrix_sdk::timeout::timeout(
                    self.keep_room_read_position(&room, target.clone()),
                    KEEP_READ_WITHIN,
                )
                .await
                .unwrap_or(target);
            }
            if !self.read_goes_back(&room, &turn, &target).await {
                self.reading_here(room.room_id(), &target).await;
                write_markers(&room, target.clone(), params.private, writes).await?;
                *turn = Some(target);
            }
            if let Some(here) = here {
                here.taken();
            }
        }
        if !params.keep_marked_unread && self.book.may_be_marked(&room) {
            clear_unread_mark(&room, writes).await?;
        }
        if let Some(mark) = mark {
            mark.taken();
        }
        Ok(())
    }

    async fn keep_room_read_position(&self, room: &Room, mut target: OwnedEventId) -> OwnedEventId {
        // A receipt from another device can be ahead of the events the
        // room currently shows, including on a reply in a hidden thread.
        if let Some(marker) = ledger::fully_read(room).await
            && self.read_precedes(room, &target, &marker).await
        {
            target = marker;
        }
        for kind in [ReceiptType::Read, ReceiptType::ReadPrivate] {
            if let Ok(Some((receipt, _))) = room
                .load_user_receipt(kind, &ReceiptThread::Unthreaded, room.own_user_id())
                .await
                && self.read_precedes(room, &target, &receipt).await
            {
                target = receipt;
            }
        }
        target
    }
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
    if let Some(target) = read_target(room, threads).await {
        let writes = ReadWrites::for_one_room();
        write_markers(room, target, private, &writes).await?;
        if room.is_marked_unread() {
            clear_unread_mark(room, &writes).await?;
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
        Some((cache, _handles)) => unread::read_target_in(room, &cache, threads).await,
        None => (None, true),
    }
}

async fn read_target(room: &Room, threads: Option<&[OwnedEventId]>) -> Option<OwnedEventId> {
    let (cache, _handles) = crate::util::room_event_cache(room).await?;
    // A room whose newest events held here are all of its threads, or
    // relations of events not held (a reaction to an older thread reply),
    // has its own latest event further back: fetched, a page at a time, as
    // v1.9.3 held more of a room than a sliding sync brings.
    let mut pages = 0;
    loop {
        let (target, found_main) = unread::read_target_in(room, &cache, threads).await;
        if found_main || pages == MAIN_PAGES {
            return target;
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
            if cache
                .pagination()
                .fill_gap(&token, MAIN_PAGE)
                .await
                .is_err()
            {
                return target;
            }
            continue;
        }
        match cache.pagination().run_backwards_once(MAIN_PAGE).await {
            Ok(outcome) if !outcome.reached_start || !outcome.events.is_empty() => {}
            _ => return target,
        }
    }
}

async fn write_markers(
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
        .write(|| async {
            client
                .send_until_answered(
                    request.clone(),
                    Some(client.request_config().disable_retry()),
                )
                .await
                .context("marking the room as read")
        })
        .await?;
    Ok(())
}

async fn clear_unread_mark(room: &Room, writes: &ReadWrites) -> Result<()> {
    let client = room.client();
    let request = set_room_account_data::v3::Request::new(
        room.own_user_id().to_owned(),
        room.room_id().to_owned(),
        &MarkedUnreadEventContent::new(false),
    )
    .context("preparing unread account data")?;
    writes
        .write(|| async {
            client
                .send(request.clone())
                .with_request_config(client.request_config().disable_retry())
                .await
                .context("clearing the unread mark")
        })
        .await?;
    Ok(())
}

/// How long marking one room read goes on before the user is told that it
/// could not be done: through a homeserver's rate limits, which say when it
/// will be taken, and through failures, which do not.
const LIMITED_PATIENCE: Duration = Duration::from_secs(15);
const FAILING_PATIENCE: Duration = Duration::from_secs(5);

/// The writes of one Mark as Read, tried again where the homeserver limits
/// how fast they come, cannot be reached or fails.
#[derive(Default)]
struct ReadWrites {
    /// When the homeserver takes the next write, for all rooms of a list.
    resume_at: Mutex<Option<Instant>>,
    /// One room, whose user waits for the answer: as many tries as fit into
    /// the patience above. For a list of rooms, each write is tried three
    /// times, however long the homeserver has it wait.
    one_room: bool,
}

impl ReadWrites {
    fn for_one_room() -> Self {
        Self {
            resume_at: Mutex::default(),
            one_room: true,
        }
    }

    async fn write<T, F: std::future::Future<Output = Result<T>> + SendOutsideWasm>(
        &self,
        mut send: impl FnMut() -> F + SendOutsideWasm,
    ) -> Result<T> {
        let started = Instant::now();
        let mut attempt = 0;
        loop {
            loop {
                let resume_at = *self.resume_at.lock().unwrap();
                match resume_at.and_then(|time| time.checked_duration_since(Instant::now())) {
                    Some(delay) => sleep(delay).await,
                    None => break,
                }
            }
            let error = match send().await {
                Ok(result) => return Ok(result),
                Err(error) => error,
            };
            let limited = error
                .matrix
                .as_ref()
                .filter(|info| info.status == 429)
                .map(|info| Duration::from_millis(u64::from(info.retry_after_ms.unwrap_or(1000))));
            let failing = error.code == ErrorCode::Network
                || error.matrix.as_ref().is_some_and(|info| info.status >= 500);
            let delay = match limited {
                Some(delay) => delay,
                None if failing => Duration::from_millis(500 << attempt.min(3)),
                None => return Err(error),
            };
            if self.one_room {
                let patience = match limited {
                    Some(_) => LIMITED_PATIENCE,
                    None => FAILING_PATIENCE,
                };
                if started.elapsed() + delay > patience {
                    return Err(error);
                }
            }
            if limited.is_some() {
                let mut resume_at = self.resume_at.lock().unwrap();
                *resume_at = (*resume_at).max(Some(Instant::now() + delay));
            }
            let last = !self.one_room && attempt == 2;
            // After the last of a limited write too: the notice's Retry can
            // start a new batch as soon as this one returns.
            if limited.is_some() || !last {
                sleep(delay).await;
            }
            if last {
                return Err(error);
            }
            attempt += 1;
        }
    }
}
