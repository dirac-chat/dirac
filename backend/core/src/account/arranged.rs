//! The lists the user arranges: the spaces and folders on the rail, and the
//! rooms pinned in the room lists. Each is one content in the account data
//! that every change writes whole, and every device writes: what the user
//! asks for is one move, and it is made to the list as the homeserver has it
//! when it is sent.
//!
//! A move shows at once and until sync brings the list with it. Those of a
//! list are written together, in the order made; one that makes no sense for
//! the list by then, as its space was left, is dropped. What the homeserver
//! does not take for now is tried again, and kept over a close of Dirac
//! (`kept`).

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{
    BackendError, Json,
    rooms::{AccountDataParams, ArrangeParams, ArrangedList, ArrangedPlace},
    session::DroppedSendKind,
};
use matrix_sdk::{
    HttpError, RoomState,
    event_handler::RawEvent,
    ruma::{
        OwnedRoomId, RoomId,
        api::{
            client::config::{get_global_account_data, set_global_account_data},
            error::ErrorKind,
        },
        events::AnyGlobalAccountDataEvent,
        serde::Raw,
        time::Instant,
    },
};
use matrix_sdk_ui::room_list_service::State as ListState;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::watch;

use super::{
    Active,
    kept::KeptAct,
    pins::TryFailed,
    send_queue::{Lost, tell_dropped},
    spaces::ReadWrites,
};
use crate::{conn::Emitter, error::Result, util::now_ms};

/// How long sync may still bring a list from before the last write.
const SYNCED_WITHIN: Duration = Duration::from_secs(60);

/// A move the homeserver has not taken.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(super) struct Move {
    asked: ArrangeParams,
    /// It also puts the item on the list.
    adds: bool,
    /// When the user made it, in milliseconds.
    pub at: u64,
}

impl Move {
    fn new(asked: ArrangeParams) -> Self {
        Self {
            adds: asked.to == ArrangedPlace::On,
            at: now_ms(),
            asked,
        }
    }

    pub fn list(&self) -> ArrangedList {
        self.asked.list
    }

    /// Whether `next`, made right after it, says all that the two do.
    fn gives_way_to(&self, next: &Move) -> bool {
        self.asked.item == next.asked.item
            && !matches!(self.asked.to, ArrangedPlace::Together { .. })
    }
}

/// The account data event a list is in.
pub(super) fn type_of(list: ArrangedList) -> &'static str {
    match list {
        ArrangedList::Spaces => "in.cinny.spaces",
        ArrangedList::PinnedRooms => "chat.dirac.pinned_rooms",
    }
}

pub(super) fn list_of(event_type: &str) -> Option<ArrangedList> {
    [ArrangedList::Spaces, ArrangedList::PinnedRooms]
        .into_iter()
        .find(|list| type_of(*list) == event_type)
}

/// Where the entries are in the content: the first that is a list is read,
/// and the first is written.
fn keys_of(list: ArrangedList) -> &'static [&'static str] {
    match list {
        ArrangedList::Spaces => &["sidebar", "shortcut"],
        ArrangedList::PinnedRooms => &["room_ids"],
    }
}

fn entries(list: ArrangedList, content: Option<&Value>) -> Vec<Value> {
    let content = content.and_then(Value::as_object);
    let mut lists = keys_of(list).iter().filter_map(|key| content?.get(*key));
    lists.find_map(Value::as_array).cloned().unwrap_or_default()
}

/// Where an entry is: on the list, or in a folder of it.
#[derive(Clone, Copy)]
enum At {
    Top(usize),
    In(usize, usize),
}

fn folder_content(entry: &mut Value) -> Option<&mut Vec<Value>> {
    entry.get_mut("content")?.as_array_mut()
}

fn folder_at(entries: &[Value], id: &str) -> Option<usize> {
    entries.iter().position(|entry| {
        entry.get("id").is_some_and(|own| own == id) && entry["content"].is_array()
    })
}

fn find(entries: &[Value], id: &str) -> Option<At> {
    if let Some(at) = entries.iter().position(|entry| entry == id) {
        return Some(At::Top(at));
    }
    let within = entries.iter().enumerate().find_map(|(folder, entry)| {
        let content = entry.get("content")?.as_array()?;
        let at = content.iter().position(|space| space == id)?;
        Some(At::In(folder, at))
    });
    within.or_else(|| folder_at(entries, id).map(At::Top))
}

/// Makes a move, unless it says nothing for this list.
fn make(entries: &mut Vec<Value>, made: &Move, joined: &impl Fn(&str) -> bool) -> bool {
    let ArrangeParams {
        item, to, loose, ..
    } = &made.asked;
    let mut next = entries.clone();
    if *to != ArrangedPlace::Out {
        for space in loose {
            if joined(space) && find(&next, space).is_none() {
                next.push(json!(space));
            }
        }
    }
    let held = find(&next, item).is_some();
    let folder = folder_at(&next, item);
    let known = match to {
        ArrangedPlace::Out => held,
        _ => folder.is_some() || (joined(item) && (held || made.adds)),
    };
    if !known {
        return false;
    }
    if held && *to == ArrangedPlace::On {
        *entries = next;
        return true;
    }
    // Out of where it is, with everything in it if it is a folder.
    let mut emptied = Vec::new();
    let taken = match folder {
        Some(at) => next.remove(at),
        None => {
            next.retain(|entry| entry != item);
            for entry in &mut next {
                let Some(content) = folder_content(entry) else {
                    continue;
                };
                let before = content.len();
                content.retain(|space| space != item);
                if content.is_empty() && before > 0 {
                    emptied.push(entry["id"].clone());
                }
            }
            json!(item)
        }
    };
    let spaces = match taken["content"].as_array() {
        Some(content) => content.clone(),
        None => vec![taken.clone()],
    };
    let beside = |next: &mut Vec<Value>, other: &str, after: usize| {
        match find(next, other) {
            Some(At::Top(at)) => next.insert(at + after, taken.clone()),
            Some(At::In(folder, at)) => {
                if let Some(content) = folder_content(&mut next[folder]) {
                    content.splice(at + after..at + after, spaces.clone());
                }
            }
            None => return false,
        }
        true
    };
    let placed = match to {
        ArrangedPlace::Out => true,
        ArrangedPlace::On => {
            next.push(taken.clone());
            true
        }
        ArrangedPlace::Before { other } => beside(&mut next, other, 0),
        ArrangedPlace::After { other } => beside(&mut next, other, 1),
        ArrangedPlace::Into { folder } | ArrangedPlace::Together { folder, .. }
            if folder_at(&next, folder).is_some() =>
        {
            let at = folder_at(&next, folder).unwrap_or_default();
            if let Some(content) = folder_content(&mut next[at]) {
                content.extend(spaces.clone());
            }
            true
        }
        ArrangedPlace::Into { .. } => false,
        ArrangedPlace::Together { other, folder } => match find(&next, other) {
            _ if !joined(other) => false,
            Some(At::Top(at)) if next[at].is_string() => {
                let mut content = vec![json!(other)];
                content.extend(spaces.clone());
                next[at] = json!({ "id": folder, "content": content });
                true
            }
            Some(At::In(..)) => beside(&mut next, other, 1),
            _ => false,
        },
    };
    if !placed {
        if !made.adds {
            return false;
        }
        // It is on the list all the same.
        next.push(taken.clone());
    }
    next.retain(|entry| {
        !(emptied.contains(&entry["id"]) && entry["content"].as_array().is_some_and(Vec::is_empty))
    });
    *entries = next;
    true
}

/// The content with the moves made that make sense for it.
fn with_moves<'a>(
    list: ArrangedList,
    content: Option<&Value>,
    moves: impl Iterator<Item = &'a Move>,
    joined: &impl Fn(&str) -> bool,
) -> Option<Value> {
    let before = entries(list, content);
    let mut after = before.clone();
    for made in moves {
        make(&mut after, made, joined);
    }
    if after == before {
        return content.cloned();
    }
    let mut next = match content {
        Some(Value::Object(content)) => content.clone(),
        _ => Default::default(),
    };
    next.insert(keys_of(list)[0].to_owned(), after.into());
    Some(next.into())
}

struct Waiting {
    /// Its place in the record.
    seq: u64,
    id: u64,
    made: Move,
    /// Of the run before.
    restored: bool,
    kept: Option<KeptAct>,
}

/// What the homeserver has by its own answer to this device.
struct Written {
    content: Value,
    /// The contents it had before, which sync may still bring.
    before: Vec<Option<Value>>,
    at: Instant,
}

#[derive(Default)]
struct State {
    /// The content as sync brought it last, or as the store had it.
    synced: Option<Value>,
    /// This run's sync brought one.
    heard: bool,
    /// Ahead of what sync brought.
    written: Option<Written>,
    /// Sync brought a content while one written here was on its way: which
    /// of them is the later is not known.
    unsure: bool,
    /// In the order made.
    waiting: Vec<Waiting>,
    /// Those in the last try.
    tried: Vec<u64>,
    /// A task writes them.
    writing: bool,
}

impl State {
    fn content(&self) -> Option<&Value> {
        let written = self.written.as_ref().map(|written| &written.content);
        written.or(self.synced.as_ref())
    }

    fn with_waiting(
        &self,
        list: ArrangedList,
        content: Option<&Value>,
        joined: &impl Fn(&str) -> bool,
    ) -> Option<Value> {
        let moves = self.waiting.iter().map(|waiting| &waiting.made);
        with_moves(list, content, moves, joined)
    }

    /// Takes in what sync brought.
    fn hear(&mut self, content: Option<Value>) {
        self.heard = true;
        let earlier = self.written.as_ref().is_some_and(|written| {
            written.before.contains(&content) && written.at.elapsed() < SYNCED_WITHIN
        });
        if !earlier {
            let written = self.written.take().map(|written| written.content);
            self.unsure = written.is_some() && written != content;
        }
        self.synced = content;
    }

    /// Takes in what the homeserver has: as it was read there, and as it is
    /// after a write.
    fn learn(&mut self, read: Option<Option<Value>>, now: Option<Value>) {
        self.unsure &= read.is_none();
        let mut before = vec![self.synced.clone()];
        before.extend(read);
        if let Some(written) = self.written.take() {
            before.extend(written.before);
            before.push(Some(written.content));
        }
        before.retain(|content| *content != now);
        if now != self.synced {
            self.written = now.map(|content| Written {
                content,
                before,
                at: Instant::now(),
            });
        }
    }

    /// Takes out those of the last try.
    fn settle(&mut self) -> Vec<Waiting> {
        let tried = std::mem::take(&mut self.tried);
        let (settled, waiting) = std::mem::take(&mut self.waiting)
            .into_iter()
            .partition(|waiting| tried.contains(&waiting.id));
        self.waiting = waiting;
        settled
    }
}

#[derive(Default)]
struct OneList {
    state: Mutex<State>,
    /// Told when what is shown may have changed.
    changed: watch::Sender<()>,
}

#[derive(Default)]
pub(crate) struct Arranged {
    last: AtomicU64,
    spaces: OneList,
    pinned_rooms: OneList,
}

impl Arranged {
    fn of(&self, list: ArrangedList) -> &OneList {
        match list {
            ArrangedList::Spaces => &self.spaces,
            ArrangedList::PinnedRooms => &self.pinned_rooms,
        }
    }

    fn next(&self) -> u64 {
        1 + self.last.fetch_add(1, Ordering::SeqCst)
    }

    /// Takes in a move of the run before. `keep`: keeps it on, at its place
    /// in the record.
    pub(super) fn restore(&self, made: Move, keep: impl FnOnce(u64) -> Option<KeptAct>) {
        let id = self.next();
        let waiting = Waiting {
            seq: id,
            id,
            restored: true,
            kept: keep(id),
            made,
        };
        let list = self.of(waiting.made.list());
        list.state.lock().unwrap().waiting.push(waiting);
        list.changed.send_replace(());
    }

    /// Takes in what a write of the whole content left.
    pub fn written(&self, list: ArrangedList, content: Value) {
        let list = self.of(list);
        list.state.lock().unwrap().learn(None, Some(content));
        list.changed.send_replace(());
    }
}

impl Active {
    fn in_room(&self, id: &str) -> bool {
        let room = RoomId::parse(id)
            .ok()
            .and_then(|id| self.client.get_room(&id));
        room.is_some_and(|room| room.state() == RoomState::Joined)
    }

    /// Follows the lists from here on. Before the syncs start.
    pub(super) fn follow_arranged(&self) {
        let arranged = self.arranged.clone();
        self.client
            .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                if let Ok(mut event) = serde_json::from_str::<Value>(raw.get())
                    && let Some(list) = event["type"].as_str().and_then(list_of)
                {
                    let list = arranged.of(list);
                    let content = event.get_mut("content").map(Value::take);
                    list.state.lock().unwrap().hear(content);
                    list.changed.send_replace(());
                }
                async {}
            });
    }

    /// Reads the list from the store until sync has brought one.
    async fn stored_arrangement(&self, list: ArrangedList) -> Result<()> {
        let one = self.arranged.of(list);
        if one.state.lock().unwrap().heard {
            return Ok(());
        }
        let content = self
            .account_data(&AccountDataParams {
                event_type: type_of(list).to_owned(),
                room_id: None,
                after_sync: None,
            })
            .await?;
        let mut state = one.state.lock().unwrap();
        if !state.heard {
            state.synced = content;
        }
        Ok(())
    }

    /// The `accountData` stream of a list the user arranges.
    pub(super) async fn arranged_stream(
        &self,
        list: ArrangedList,
        after_sync: bool,
        emitter: &Emitter,
    ) -> Result<()> {
        if after_sync {
            self.first_sync().await;
        }
        self.stored_arrangement(list).await?;
        let one = self.arranged.of(list);
        let mut changed = one.changed.subscribe();
        let mut last: Option<Option<Json>> = None;
        loop {
            changed.borrow_and_update();
            let shown = {
                let state = one.state.lock().unwrap();
                state.with_waiting(list, state.content(), &|id| self.in_room(id))
            };
            if last.as_ref() != Some(&shown) {
                emitter.snap(&shown);
                self.first_screen.arranged(list, &shown);
                last = Some(shown);
            }
            if changed.changed().await.is_err() {
                return Ok(());
            }
        }
    }

    /// Moves something where the user put it. The homeserver has it later.
    pub(super) async fn arrange(self: &Arc<Self>, params: ArrangeParams) -> Result<()> {
        let list = params.list;
        self.stored_arrangement(list).await?;
        let one = self.arranged.of(list);
        let mut made = Move::new(params);
        {
            let mut state = one.state.lock().unwrap();
            let joined = |id: &str| self.in_room(id);
            let shown = state.with_waiting(list, state.content(), &joined);
            if !make(&mut entries(list, shown.as_ref()), &made, &joined) {
                return Err(BackendError::not_found("not on the list any more"));
            }
            let id = self.arranged.next();
            let mut seq = id;
            // Moved on before the homeserver took the last move.
            if let Some(last) = state.waiting.pop_if(|last| last.made.gives_way_to(&made)) {
                seq = last.seq;
                made.adds |= last.made.adds;
                let mut loose = last.made.asked.loose;
                loose.retain(|space| !made.asked.loose.contains(space));
                loose.append(&mut made.asked.loose);
                made.asked.loose = loose;
            }
            let kept = self.kept.arrange(seq, made.clone());
            state.waiting.push(Waiting {
                seq,
                id,
                made,
                restored: false,
                kept,
            });
        }
        one.changed.send_replace(());
        self.write_arranged(list);
        Ok(())
    }

    /// Has the moves of the run before made.
    pub(super) fn finish_arranged(self: &Arc<Self>) {
        self.write_arranged(ArrangedList::Spaces);
        self.write_arranged(ArrangedList::PinnedRooms);
    }

    fn write_arranged(self: &Arc<Self>, list: ArrangedList) {
        {
            let mut state = self.arranged.of(list).state.lock().unwrap();
            if state.writing || state.waiting.is_empty() {
                return;
            }
            state.writing = true;
        }
        let active = self.clone();
        self.tasks.spawn_tracked(async move {
            let writes = ReadWrites::for_one_room().keeping(&active.kept);
            // Ends in the same moment that nothing waits any more.
            let goes_on = || {
                let mut state = active.arranged.of(list).state.lock().unwrap();
                state.writing = !state.waiting.is_empty();
                state.writing
            };
            while goes_on() {
                active.write_moves(list, &writes).await;
            }
        });
    }

    /// Writes what waits, for as long as that takes.
    async fn write_moves(&self, list: ArrangedList, writes: &ReadWrites) {
        let one = self.arranged.of(list);
        let waits = || !one.state.lock().unwrap().waiting.is_empty();
        let restored = {
            let state = one.state.lock().unwrap();
            state.waiting.iter().any(|waiting| waiting.restored)
        };
        if restored {
            // Which spaces were left meanwhile is known then.
            self.first_sync().await;
            self.whole_list().await;
        }
        let ask = AtomicBool::new(restored);
        let doubts = AtomicU32::new(0);
        let written = writes
            .write_while(waits, "changing a list the user arranges", || async {
                let state = self.sync.room_list_service().state().get();
                let behind = !matches!(state, ListState::Running);
                let ask = ask.swap(true, Ordering::Relaxed) || behind;
                let written = self.try_moves(list, ask).await;
                written.map_err(|error| TryFailed::of(error, &doubts))
            })
            .await;
        let Err(error) = written else {
            return;
        };
        tracing::info!(%error, ?list, "a move was refused");
        let refused = one.state.lock().unwrap().settle();
        one.changed.send_replace(());
        if let Some(last) = refused.last() {
            self.tell_lost_move(&last.made, false);
        }
        for kept in refused.into_iter().filter_map(|refused| refused.kept) {
            kept.done();
        }
    }

    async fn try_moves(
        &self,
        list: ArrangedList,
        ask: bool,
    ) -> std::result::Result<(), matrix_sdk::Error> {
        let one = self.arranged.of(list);
        let ask = {
            let mut state = one.state.lock().unwrap();
            state.tried = state.waiting.iter().map(|waiting| waiting.id).collect();
            ask || state.unsure
        };
        let read = match ask {
            true => Some(self.arrangement_there(list).await?),
            false => None,
        };
        let (before, after) = {
            let mut state = one.state.lock().unwrap();
            state.tried = state.waiting.iter().map(|waiting| waiting.id).collect();
            let before = match &read {
                Some(read) => read.clone(),
                None => state.content().cloned(),
            };
            let after = state.with_waiting(list, before.as_ref(), &|id| self.in_room(id));
            (before, after)
        };
        let wrote = after.as_ref().filter(|_| after != before);
        if let Some(content) = wrote {
            let request = set_global_account_data::v3::Request::new_raw(
                self.user_id.clone(),
                type_of(list).into(),
                Raw::new(content)?.cast_unchecked(),
            );
            let config = self.client.request_config().disable_retry();
            self.client
                .send(request)
                .with_request_config(config)
                .await?;
        }
        let settled = {
            let mut state = one.state.lock().unwrap();
            state.learn(read, after.clone());
            state.settle()
        };
        one.changed.send_replace(());
        if let Some(content) = wrote {
            let written = (None, type_of(list).to_owned(), content.clone());
            let _ = self.account_data_written.send(written);
        }
        for kept in settled.into_iter().filter_map(|settled| settled.kept) {
            kept.done();
        }
        Ok(())
    }

    /// The list as the homeserver has it now.
    async fn arrangement_there(
        &self,
        list: ArrangedList,
    ) -> std::result::Result<Option<Value>, HttpError> {
        let request =
            get_global_account_data::v3::Request::new(self.user_id.clone(), type_of(list).into());
        let config = self.client.request_config().disable_retry();
        match self.client.send(request).with_request_config(config).await {
            Ok(response) => Ok(serde_json::from_str(response.account_data.json().get()).ok()),
            Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub(super) fn tell_lost_move(&self, made: &Move, gave_up: bool) {
        let ArrangeParams { item, list, to, .. } = &made.asked;
        let other = match to {
            ArrangedPlace::Before { other }
            | ArrangedPlace::After { other }
            | ArrangedPlace::Together { other, .. } => Some(other),
            _ => None,
        };
        // A folder is no room.
        let named = [Some(item), other].into_iter().flatten();
        let mut rooms = named.filter_map(|id| RoomId::parse(id).ok());
        let any = || {
            self.client
                .joined_rooms()
                .first()
                .map(|r| r.room_id().to_owned())
        };
        let Some(room_id): Option<OwnedRoomId> = rooms.next().or_else(any) else {
            return;
        };
        let lost = Lost {
            what: match list {
                ArrangedList::Spaces => DroppedSendKind::SpaceOrder,
                ArrangedList::PinnedRooms => DroppedSendKind::PinnedRooms,
            },
            room_id,
            event_id: None,
            gave_up,
            identity_replaced: false,
        };
        tell_dropped(self, lost);
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests;
