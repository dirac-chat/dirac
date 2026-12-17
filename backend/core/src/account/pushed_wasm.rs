//! Sync-driven notification withdrawal (`readElsewhere`) for WebAssembly.
//!
//! Browsers do not receive OS push notifications (`Backend::push`,
//! `NotificationClient`, or homeserver HTTP pushers), so only the in-memory
//! `readElsewhere` feed and sync-driven read/redaction takedowns live here.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

use dirac_protocol::push::ReadElsewhere;
use matrix_sdk::{
    ruma::{EventId, OwnedEventId, OwnedRoomId, RoomId},
    sync::RoomUpdates,
};
use tokio::sync::broadcast::{self, error::RecvError};

use super::{
    Active,
    ledger::{held_notification_was_read, notification_id_was_read},
};
use crate::{conn::Emitter, host::Host};

/// The key older builds used to persist posted notifications; removed on
/// sign-out so nothing is left behind.
pub(crate) fn posted_key(slot: &str) -> String {
    format!("push-posted/{slot}")
}

const POSTED_PER_ROOM: usize = 8;
const POSTED_ROOMS: usize = 256;

struct Posted {
    room_id: OwnedRoomId,
    event_id: OwnedEventId,
    edits: Option<OwnedEventId>,
}

fn trim_posted(posted: &mut Vec<Posted>) {
    let mut per_room: HashMap<OwnedRoomId, usize> = HashMap::new();
    let mut keep = vec![false; posted.len()];
    for (at, p) in posted.iter().enumerate().rev() {
        let rooms = per_room.len();
        let count = per_room.entry(p.room_id.clone()).or_insert(0);
        if *count == 0 && rooms >= POSTED_ROOMS {
            per_room.remove(&p.room_id);
            continue;
        }
        if *count < POSTED_PER_ROOM {
            *count += 1;
            keep[at] = true;
        }
    }
    let mut at = 0;
    posted.retain(|_| {
        let kept = keep[at];
        at += 1;
        kept
    });
}

pub(crate) struct Pushes {
    read_elsewhere: broadcast::Sender<ReadElsewhere>,
    seq: AtomicU64,
    posted: Mutex<Vec<Posted>>,
}

impl Pushes {
    pub(crate) fn new(_host: Arc<dyn Host>, _slot: String) -> Self {
        Self {
            read_elsewhere: broadcast::channel(256).0,
            seq: AtomicU64::new(0),
            posted: Mutex::new(Vec::new()),
        }
    }

    pub(crate) fn note_posted(
        &self,
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
        edits: Option<OwnedEventId>,
    ) {
        let mut posted = self.posted.lock().unwrap();
        if let Some(pos) = posted.iter().position(|p| p.event_id == event_id) {
            posted.remove(pos);
        }
        posted.push(Posted {
            room_id,
            event_id,
            edits,
        });
        trim_posted(&mut posted);
    }

    pub(crate) async fn record_posted(
        &self,
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
        edits: Option<OwnedEventId>,
    ) {
        self.note_posted(room_id, event_id, edits);
    }

    pub(crate) fn unlist_posted(&self, id: OwnedEventId) {
        self.posted.lock().unwrap().retain(|p| p.event_id != id);
    }

    pub(crate) fn wake(&self) {}

    fn forget_posted(&self, id: &EventId) {
        self.posted.lock().unwrap().retain(|p| p.event_id != id);
    }

    fn take_deleted(&self, room_id: &RoomId, id: &EventId) -> Vec<OwnedEventId> {
        let mut posted = self.posted.lock().unwrap();
        let mut gone = Vec::new();
        let mut listed = false;
        posted.retain(|p| {
            let matches_self = p.room_id == room_id && p.event_id == id;
            let matches_edit = p.room_id == room_id && p.edits.as_deref() == Some(id);
            if matches_self {
                listed = true;
            }
            if matches_self || matches_edit {
                gone.push(p.event_id.clone());
                false
            } else {
                true
            }
        });
        if !listed {
            gone.insert(0, id.to_owned());
        }
        gone
    }
}

impl Active {
    /// Takes down what was told of a deleted event, and of the edits of it.
    pub(super) async fn withdraw_deleted(&self, room_id: &RoomId, id: &EventId) {
        for gone_id in self.pushes.take_deleted(room_id, id) {
            self.send_take_down(Some(room_id.to_string()), Some(gone_id.to_string()));
        }
    }

    /// Takes down notifications: of an event, of a room, or with neither,
    /// all of the account's. Returns the value's `seq`.
    pub(super) fn take_down(&self, room_id: Option<String>, event_id: Option<String>) -> u64 {
        if let Some(id) = event_id
            .as_deref()
            .and_then(|id| OwnedEventId::try_from(id).ok())
        {
            self.pushes.forget_posted(&id);
        }
        self.send_take_down(room_id, event_id)
    }

    fn send_take_down(&self, room_id: Option<String>, event_id: Option<String>) -> u64 {
        let seq = self.pushes.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let through = event_id.is_none().then(|| self.book.stamped());
        let _ = self.pushes.read_elsewhere.send(ReadElsewhere {
            room_id,
            event_id,
            unread_rooms: Vec::new(),
            through,
            seq,
        });
        seq
    }

    pub(super) async fn read_elsewhere_stream(
        &self,
        emitter: &Emitter,
    ) -> crate::error::Result<()> {
        let mut feed = self.pushes.read_elsewhere.subscribe();
        emitter.snap(&None::<ReadElsewhere>);
        loop {
            match feed.recv().await {
                Ok(read) => emitter.snap(&Some(read)),
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }

    fn told_and_shown(&self) -> Vec<(OwnedRoomId, OwnedEventId)> {
        let mut shown = self.told.lock().unwrap().shown();
        for p in self.pushes.posted.lock().unwrap().iter() {
            if !shown.iter().any(|(_, id)| *id == p.event_id) {
                shown.push((p.room_id.clone(), p.event_id.clone()));
            }
        }
        shown
    }

    fn rooms_told(&self) -> HashSet<OwnedRoomId> {
        self.told_and_shown()
            .into_iter()
            .map(|(room, _)| room)
            .collect()
    }

    async fn retire_read_by_sync(&self, room_id: &RoomId) {
        let Some(room) = self.client.get_room(room_id) else {
            return;
        };
        let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
            return;
        };
        let mut read = HashSet::new();
        {
            let _applied = self.client.hold_applied_sync().await;
            for (of, id) in self.told_and_shown() {
                if of != room_id {
                    continue;
                }
                let was_read = match cache.find_event(&id).await {
                    Ok(Some(event)) => held_notification_was_read(&room, &event).await,
                    _ => notification_id_was_read(&room, &id, None, None, 0).await,
                };
                if was_read {
                    read.insert(id);
                }
            }
            if !read.is_empty() {
                let mut told = self.told.lock().unwrap();
                told.retire(&read);
                for id in &read {
                    self.take_down(Some(room_id.to_string()), Some(id.to_string()));
                }
            }
        }
    }
}

/// Takes down what was told of messages a sync brings as read, for as long as
/// the account runs.
pub(super) async fn read_by_sync_task(
    active: Arc<Active>,
    mut updates: broadcast::Receiver<RoomUpdates>,
) {
    loop {
        let mut rooms: HashSet<OwnedRoomId> = match updates.recv().await {
            Ok(update) => update.joined.into_keys().collect(),
            Err(RecvError::Lagged(_)) => active.rooms_told(),
            Err(RecvError::Closed) => return,
        };
        let told = active.rooms_told();
        rooms.retain(|room_id| told.contains(room_id));
        if rooms.is_empty() {
            continue;
        }
        super::ledger::syncs_settled(&active.client).await;
        for room_id in rooms {
            active.retire_read_by_sync(&room_id).await;
        }
    }
}
