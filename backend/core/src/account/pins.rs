//! Pinning messages. A room's pins are one list in its state, which every
//! change writes whole: what the user asks for is a change to that list, and
//! it is made to the list as it is when the change is sent.
//!
//! The changes of a room go one at a time. One the homeserver takes is made
//! to each later list too, until sync brings it back: the list held here is
//! behind until then. One it does not take for now is tried again, on the
//! list the homeserver has by then, and is kept over a close of Dirac
//! (`kept`).

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{BackendError, rooms::SetPinnedParams};
use matrix_sdk::{
    HttpError, Room,
    ruma::{
        OwnedEventId, OwnedRoomId, RoomId,
        api::{client::state::get_state_event_for_key, error::ErrorKind},
        events::StateEventType,
        time::Instant,
    },
    sleep::sleep,
};
use matrix_sdk_ui::room_list_service::State;
use serde_json::{Value, json};

use super::{
    Active,
    spaces::{ReadError, ReadWrites},
    timeline::event_id,
};
use crate::error::{IntoBackendError, Result};

const PINS: &str = "m.room.pinned_events";

/// How long a change that was taken waits to show in a list that changed
/// otherwise.
const SYNCED_WITHIN: Duration = Duration::from_secs(60);

/// How often a change is tried again after a failure that may well be final.
const DOUBTFUL_TRIES: u32 = 5;

#[derive(Default)]
pub(crate) struct Pins {
    last: AtomicU64,
    rooms: Mutex<HashMap<OwnedRoomId, Arc<RoomPins>>>,
}

#[derive(Default)]
struct RoomPins {
    /// The turn to write the list.
    turn: tokio::sync::Mutex<()>,
    changes: Mutex<Changes>,
}

#[derive(Default)]
struct Changes {
    /// In the order asked, one for each message.
    wishes: Vec<Asked>,
    /// The state event of the last list written here.
    wrote: Option<OwnedEventId>,
    /// The changes taken are being followed until sync has them.
    followed: bool,
}

struct Asked {
    id: u64,
    event: OwnedEventId,
    pinned: bool,
    /// Made in the run before: it shows already.
    shown: bool,
    taken: Option<Taken>,
}

/// A change the homeserver has, and sync has not brought yet.
struct Taken {
    /// The state event the store had when it was made.
    from: Option<OwnedEventId>,
    at: Instant,
}

/// A change asked for.
pub(crate) struct Wish {
    id: u64,
}

fn apply(list: &mut Vec<String>, event: &str, pinned: bool) {
    match pinned {
        true if list.iter().any(|id| id == event) => {}
        true => list.push(event.to_owned()),
        false => list.retain(|id| id != event),
    }
}

impl Changes {
    fn has(&self, wish: &Wish) -> bool {
        self.wishes.iter().any(|asked| asked.id == wish.id)
    }

    /// Forgets the changes that sync has brought, as the store has the list
    /// now: what others do to them later stands.
    fn settle(&mut self, list: &[String], event: Option<&OwnedEventId>) {
        let caught_up = event.is_some() && event == self.wrote.as_ref();
        self.wishes.retain(|asked| {
            let Some(taken) = &asked.taken else {
                return true;
            };
            let there = list.iter().any(|id| *id == asked.event) == asked.pinned;
            let late = event != taken.from.as_ref() && taken.at.elapsed() > SYNCED_WITHIN;
            !(caught_up || there || late)
        });
    }

    /// The list with this change made, and those before it that the
    /// homeserver has already.
    fn made(&self, mut list: Vec<String>, wish: &Wish) -> Vec<String> {
        for asked in &self.wishes {
            if asked.taken.is_some() || asked.id == wish.id {
                apply(&mut list, asked.event.as_str(), asked.pinned);
            }
        }
        list
    }
}

impl Pins {
    fn of(&self, room: &RoomId) -> Arc<RoomPins> {
        let mut rooms = self.rooms.lock().unwrap();
        rooms.entry(room.to_owned()).or_default().clone()
    }

    /// Takes in a change the user asks for, in place of any before it to the
    /// same message.
    pub fn wish(&self, room: &RoomId, event: OwnedEventId, pinned: bool, shown: bool) -> Wish {
        let id = 1 + self.last.fetch_add(1, Ordering::SeqCst);
        let room = self.of(room);
        let mut changes = room.changes.lock().unwrap();
        let before = changes.wishes.iter().position(|asked| asked.event == event);
        // What shows already is changed where it shows.
        let shown = shown || before.is_some_and(|at| changes.wishes.remove(at).shown);
        changes.wishes.push(Asked {
            id,
            event,
            pinned,
            shown,
            taken: None,
        });
        Wish { id }
    }

    pub fn give_up(&self, room: &RoomId, wish: &Wish) {
        let room = self.of(room);
        let mut changes = room.changes.lock().unwrap();
        changes.wishes.retain(|asked| asked.id != wish.id);
    }

    /// The room's pins as the user sees them: with the changes of the run
    /// before that sync has not brought.
    pub fn shown(&self, room: &RoomId, mut list: Vec<String>) -> Vec<String> {
        let room = self.rooms.lock().unwrap().get(room).cloned();
        if let Some(room) = room {
            let changes = room.changes.lock().unwrap();
            for asked in changes.wishes.iter().filter(|asked| asked.shown) {
                apply(&mut list, asked.event.as_str(), asked.pinned);
            }
        }
        list
    }
}

/// What a try of a change failed with.
pub(super) struct TryFailed {
    error: BackendError,
    /// The change is tried again.
    again: bool,
}

impl TryFailed {
    /// `doubts`: how often it failed before in a way that may be final.
    pub(super) fn of(error: impl IntoBackendError, doubts: &AtomicU32) -> Self {
        let error = error.into_backend_error();
        let again = again(&error, doubts);
        Self { error, again }
    }
}

impl IntoBackendError for TryFailed {
    fn into_backend_error(self) -> BackendError {
        self.error
    }
}

impl ReadError for TryFailed {
    fn may_pass(&self) -> bool {
        self.again
    }
}

/// Whether a change that failed is tried again: for as long as the
/// homeserver is away, busy or limits requests, and after an error of its
/// own or one that names no reason, which may be its word on this very
/// change, a few times (`doubts`: how often it was so before).
fn again(error: &BackendError, doubts: &AtomicU32) -> bool {
    let Some(matrix) = &error.matrix else {
        return crate::error::passes(error);
    };
    let away = matches!(matrix.status, 408 | 429 | 502..=504 | 520..=524)
        || matrix.errcode == "M_LIMIT_EXCEEDED";
    let doubtful = matrix.status >= 500 || (matrix.errcode == "M_UNKNOWN" && matrix.status != 413);
    away || (doubtful && doubts.fetch_add(1, Ordering::Relaxed) < DOUBTFUL_TRIES)
}

fn ids(content: &Value) -> Vec<String> {
    let pinned = content.get("pinned").and_then(Value::as_array);
    let ids = pinned.into_iter().flatten().filter_map(Value::as_str);
    ids.map(str::to_owned).collect()
}

impl Active {
    /// Pins or unpins a message, once the homeserver has it. Fails only when
    /// it refuses that for good.
    pub(super) async fn set_pinned(self: &Arc<Self>, params: SetPinnedParams) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let event = event_id(&params.event_id)?;
        let wish = self
            .pins
            .wish(room.room_id(), event.clone(), params.pinned, false);
        let kept = self.kept.pin(room.room_id(), event, params.pinned);
        let writes = ReadWrites::for_one_room().keeping(&self.kept);
        let written = self.write_pin(&room, &wish, &writes, false).await;
        if let Some(kept) = kept {
            kept.done();
        }
        written
    }

    /// Writes one change in its turn. `ask`: the list is asked of the
    /// homeserver first, as before every new try, and while the syncs are
    /// not on.
    pub(super) async fn write_pin(
        self: &Arc<Self>,
        room: &Room,
        wish: &Wish,
        writes: &ReadWrites,
        ask: bool,
    ) -> Result<()> {
        let pins = self.pins.of(room.room_id());
        let turn = pins.turn.lock().await;
        let tried = AtomicBool::new(false);
        let doubts = AtomicU32::new(0);
        let wanted = || pins.changes.lock().unwrap().has(wish);
        let written = writes
            .write_while(wanted, "changing the pinned messages", || async {
                let state = self.sync.room_list_service().state().get();
                let behind = !matches!(state, State::Running);
                let ask = tried.swap(true, Ordering::Relaxed) || ask || behind;
                let written = self.try_pin(room, &pins, wish, ask).await;
                written.map_err(|error| TryFailed::of(error, &doubts))
            })
            .await;
        drop(turn);
        match &written {
            Ok(()) => self.follow_pins(room, &pins),
            Err(_) => self.pins.give_up(room.room_id(), wish),
        }
        written
    }

    async fn try_pin(
        &self,
        room: &Room,
        pins: &RoomPins,
        wish: &Wish,
        ask: bool,
    ) -> std::result::Result<(), matrix_sdk::Error> {
        let (held, from) = held_pins(room).await;
        let (next, needed) = {
            let asked = match ask {
                true => Some(self.pins_there(room).await?),
                false => None,
            };
            let mut changes = pins.changes.lock().unwrap();
            changes.settle(&held, from.as_ref());
            let next = match &asked {
                // The homeserver's own list has every change it took.
                Some(list) => {
                    let mut next = list.clone();
                    let mine = changes.wishes.iter().find(|asked| asked.id == wish.id);
                    if let Some(mine) = mine {
                        apply(&mut next, mine.event.as_str(), mine.pinned);
                    }
                    next
                }
                None => changes.made(held, wish),
            };
            let needed = asked.as_ref() != Some(&next);
            (next, needed)
        };
        let wrote = if needed {
            let content = json!({ "pinned": next });
            let config = self.client.request_config().disable_retry();
            let sent = room
                .send_state_event_raw(PINS, "", content.clone())
                .with_request_config(config)
                .await?;
            self.state_written(room, PINS, "", &content, &sent.event_id);
            Some(sent.event_id)
        } else {
            None
        };
        let mut changes = pins.changes.lock().unwrap();
        changes.wrote = wrote.or(changes.wrote.take());
        if let Some(mine) = changes.wishes.iter_mut().find(|asked| asked.id == wish.id) {
            mine.taken = Some(Taken {
                from,
                at: Instant::now(),
            });
        }
        Ok(())
    }

    /// The room's pins as the homeserver has them now.
    async fn pins_there(&self, room: &Room) -> std::result::Result<Vec<String>, HttpError> {
        let request = get_state_event_for_key::v3::Request::new(
            room.room_id().to_owned(),
            StateEventType::RoomPinnedEvents,
            String::new(),
        );
        let config = self.client.request_config().disable_retry();
        match self.client.send(request).with_request_config(config).await {
            Ok(response) => Ok(serde_json::from_str(response.event_or_content.get())
                .map(|content: Value| ids(&content))
                .unwrap_or_default()),
            Err(error) if error.client_api_error_kind() == Some(&ErrorKind::NotFound) => {
                Ok(Vec::new())
            }
            Err(error) => Err(error),
        }
    }

    /// Follows the room until sync has brought every change that was taken.
    fn follow_pins(self: &Arc<Self>, room: &Room, pins: &Arc<RoomPins>) {
        if std::mem::replace(&mut pins.changes.lock().unwrap().followed, true) {
            return;
        }
        let (active, room, pins) = (Arc::downgrade(self), room.clone(), pins.clone());
        self.tasks.spawn_tracked(async move {
            let mut infos = room.subscribe_info();
            loop {
                let (held, event) = held_pins(&room).await;
                let (any, shown) = {
                    let mut changes = pins.changes.lock().unwrap();
                    let shown = |changes: &Changes| {
                        let shown = changes.wishes.iter().filter(|asked| asked.shown);
                        shown.count()
                    };
                    let before = shown(&changes);
                    changes.settle(&held, event.as_ref());
                    let any = changes.wishes.iter().any(|asked| asked.taken.is_some());
                    changes.followed = any;
                    (any, before != shown(&changes))
                };
                if shown && let Some(active) = active.upgrade() {
                    active.book.look_again(room.room_id());
                }
                if !any {
                    return;
                }
                tokio::select! {
                    info = infos.next() => if info.is_none() { return },
                    () = sleep(SYNCED_WITHIN) => {}
                }
            }
        });
    }
}

/// The room's pins as sync last brought them, with their state event.
async fn held_pins(room: &Room) -> (Vec<String>, Option<OwnedEventId>) {
    let stored = room
        .get_state_event(StateEventType::RoomPinnedEvents, "")
        .await;
    let event = match stored {
        Ok(Some(event)) => super::room::state_json(&event),
        _ => None,
    };
    let Some(event) = event else {
        return (Vec::new(), None);
    };
    let id = event.get("event_id").and_then(Value::as_str);
    (
        event.get("content").map(ids).unwrap_or_default(),
        id.and_then(|id| id.try_into().ok()),
    )
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests;
