//! What each room last published, kept on the device, so that a restart
//! shows the counts and the unread messages it showed before.
//!
//! One record per room, in the SDK's state store of the sign-in (which goes
//! with the sign-in), written whole in one write: a record is either the
//! old one or the new one. It holds what the room showed, the IDs of its
//! unread messages and what the receipts read, never what a message says:
//! the messages themselves stay in the SDK's event cache, as the cache
//! keeps them, and are looked up there again by their IDs.
//!
//! A record counts only for the membership it was made in (the account's
//! join of the room), by the same rules and the same name of the account,
//! and in the form and meaning of this revision. A record that does not,
//! or that cannot be read, is no record: the room counts as it would
//! without one.
//!
//! Records are written in the order rooms are published and forgotten, by
//! one writer, each room's newest only: an older publication never lands
//! over a newer one or over the removal of a room left. A write that fails
//! is tried again, unless a newer one came meanwhile.

use std::{
    collections::{HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use dirac_protocol::rooms::ServerUnread;
use matrix_sdk::{
    Client, Room,
    ruma::{OwnedEventId, OwnedRoomId, RoomId},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Counting, Parts, Through};
use crate::account::unread::{Counted, Counts, RoomKind, Rules, Unknown};

/// The form of a record and the meaning of the counts in it: a record of
/// another revision is not read. Changes whenever either changes.
const REVISION: u32 = 1;

/// The key of a room's record in the state store.
fn key(room_id: &RoomId) -> Vec<u8> {
    format!("chat.dirac.unread.{room_id}").into_bytes()
}

/// A room's record.
#[derive(Serialize, Deserialize)]
pub(crate) struct Record {
    revision: u32,
    /// The account's membership the room was counted in
    /// (`Membership::identity`).
    pub membership: OwnedEventId,
    /// The rules and the account's name the room was counted by
    /// (`policy`).
    policy: u64,
    /// The book's publication it is, counting up through a run: for tests
    /// and for reading a store by hand.
    generation: u64,
    counts: StoredCounts,
    direct: bool,
    encrypted: bool,
    entries: Vec<Entry>,
    pending: bool,
    unknown: (u32, u32),
    /// The unknown counts of the last sample that counted, by scope.
    parts: Option<((u32, u32), (u32, u32))>,
    server: ServerUnread,
    latest_unread: bool,
    notifying: Vec<OwnedEventId>,
    through_all: bool,
    through_main: bool,
    through_threads: Vec<OwnedEventId>,
    /// The messages the homeserver's list of notifications said were read.
    server_read: Vec<OwnedEventId>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct StoredCounts(u32, u32, u32);

impl From<Counts> for StoredCounts {
    fn from(counts: Counts) -> Self {
        Self(counts.messages, counts.notifications, counts.mentions)
    }
}

impl From<StoredCounts> for Counts {
    fn from(StoredCounts(messages, notifications, mentions): StoredCounts) -> Self {
        Counts {
            messages,
            notifications,
            mentions,
        }
    }
}

/// An unread message of a record: its IDs and what it counted, without
/// what it says.
#[derive(Serialize, Deserialize)]
struct Entry {
    id: OwnedEventId,
    root: Option<OwnedEventId>,
    ts: u64,
    counts: StoredCounts,
    revision: Option<OwnedEventId>,
    /// For an edit of a message read before: who wrote the message.
    edit_author: Option<String>,
    unknown_author: bool,
    encrypted: bool,
    pushed: StoredCounts,
}

impl Entry {
    fn of(counted: &Counted) -> Self {
        Self {
            id: counted.id.clone(),
            root: counted.root.clone(),
            ts: counted.ts,
            counts: counted.counts.into(),
            revision: counted.revision.clone(),
            edit_author: counted.edit.as_ref().map(|(author, _)| author.clone()),
            unknown_author: counted.unknown_author,
            encrypted: counted.encrypted,
            pushed: counted.pushed.into(),
        }
    }

    /// The unread message, with the text of an edit left to be looked up
    /// again (`Value::Null` until it is).
    fn counted(self) -> Counted {
        Counted {
            id: self.id,
            root: self.root,
            ts: self.ts,
            counts: self.counts.into(),
            revision: self.revision,
            edit: self.edit_author.map(|author| (author, Value::Null)),
            unknown_author: self.unknown_author,
            encrypted: self.encrypted,
            pushed: self.pushed.into(),
        }
    }
}

/// What a record gives back.
pub(crate) struct Restored {
    pub counting: Counting,
    pub membership: OwnedEventId,
    pub parts: Option<Parts>,
    pub server_read: HashSet<OwnedEventId>,
}

/// What a record is made of besides the count.
pub(crate) struct Stamp<'a> {
    pub membership: &'a OwnedEventId,
    pub policy: u64,
    pub parts: Option<Parts>,
    pub server_read: &'a HashSet<OwnedEventId>,
}

impl Record {
    pub fn new(counting: &Counting, stamp: Stamp<'_>) -> Self {
        let pair = |unknown: Unknown| (unknown.total, unknown.highlight);
        let mut server_read: Vec<OwnedEventId> = stamp.server_read.iter().cloned().collect();
        server_read.sort();
        let mut through_threads: Vec<OwnedEventId> =
            counting.through.threads.iter().cloned().collect();
        through_threads.sort();
        Self {
            revision: REVISION,
            membership: stamp.membership.clone(),
            policy: stamp.policy,
            generation: 0,
            counts: counting.counts.into(),
            direct: counting.kind.direct,
            encrypted: counting.kind.encrypted,
            entries: counting.entries.iter().map(Entry::of).collect(),
            pending: counting.pending,
            unknown: pair(counting.unknown),
            parts: stamp
                .parts
                .map(|parts| (pair(parts.main), pair(parts.threads))),
            server: counting.server,
            latest_unread: counting.latest_unread,
            notifying: counting.notifying.to_vec(),
            through_all: counting.through.all,
            through_main: counting.through.main,
            through_threads,
            server_read,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }

    /// The record in `bytes`, if it is one of this revision.
    pub fn decode(bytes: &[u8]) -> Option<Self> {
        #[derive(Deserialize)]
        struct Head {
            revision: u32,
        }
        let head: Head = serde_json::from_slice(bytes).ok()?;
        if head.revision != REVISION {
            return None;
        }
        serde_json::from_slice(bytes).ok()
    }

    /// What the record gives back, if it was made by `policy`.
    pub fn restore(self, policy: u64, rules: &Arc<Rules>) -> Option<Restored> {
        if self.policy != policy {
            return None;
        }
        let unknown = |(total, highlight): (u32, u32)| Unknown { total, highlight };
        Some(Restored {
            counting: Counting {
                counts: self.counts.into(),
                kind: RoomKind {
                    direct: self.direct,
                    encrypted: self.encrypted,
                },
                entries: Arc::new(self.entries.into_iter().map(Entry::counted).collect()),
                pending: self.pending,
                unknown: unknown(self.unknown),
                server: self.server,
                latest_unread: self.latest_unread,
                notifying: Arc::new(self.notifying),
                through: Through {
                    all: self.through_all,
                    main: self.through_main,
                    threads: Arc::new(self.through_threads.into_iter().collect()),
                },
                rules: rules.clone(),
            },
            membership: self.membership,
            parts: self.parts.map(|(main, threads)| Parts {
                main: unknown(main),
                threads: unknown(threads),
            }),
            server_read: self.server_read.into_iter().collect(),
        })
    }

    #[cfg(test)]
    pub fn generation(&self) -> u64 {
        self.generation
    }
}

/// What a room's counts depend on besides its events: the rules that apply
/// in it and the account's name there. A stable hash (FNV-1a over their
/// JSON), the same in every run and on every platform.
pub(crate) fn policy(rules: &Rules, room_id: &RoomId, name: Option<&str>) -> u64 {
    let inputs = serde_json::json!({
        "defaults": rules.rules.defaults,
        "specials": rules.rules.specials,
        "keywords": rules.rules.keywords,
        "keywordMatch": rules.rules.keyword_match,
        "room": rules.room(room_id.as_str()),
        "name": name,
    });
    let bytes = serde_json::to_vec(&inputs).unwrap_or_default();
    bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// The account's member event in a room, as far as a membership goes.
pub(crate) struct Membership {
    pub event_id: OwnedEventId,
    /// The event made the account a member: what it was before is known,
    /// and it was not a member then. A change of name or avatar is not.
    pub joins: bool,
}

impl Membership {
    /// The account's member event in the room, if the store has it.
    pub async fn of(room: &Room) -> Option<Self> {
        use matrix_sdk::deserialized_responses::RawSyncOrStrippedState;
        use matrix_sdk::ruma::events::room::member::RoomMemberEventContent;
        let raw = room
            .get_state_event_static_for_key::<RoomMemberEventContent, _>(room.own_user_id())
            .await
            .ok()
            .flatten()?;
        let RawSyncOrStrippedState::Sync(raw) = raw else {
            return None;
        };
        let json: Value = serde_json::from_str(raw.json().get()).ok()?;
        let event_id = OwnedEventId::try_from(json["event_id"].as_str()?).ok()?;
        let before = json["unsigned"]["prev_content"]["membership"].as_str();
        let joins = json["content"]["membership"] == "join" && before.is_some_and(|b| b != "join");
        Some(Self { event_id, joins })
    }

    /// The membership this event belongs to, given the one known so far: a
    /// new one when the event made the account a member again, the known
    /// one when it only changed the account's name or avatar (or what it
    /// was before is not known), and the event itself when none is known.
    pub fn identity(&self, known: Option<&OwnedEventId>) -> OwnedEventId {
        match known {
            Some(known) if !self.joins || *known == self.event_id => known.clone(),
            _ => self.event_id.clone(),
        }
    }
}

/// Reads the room's record.
pub(crate) async fn read(client: &Client, room_id: &RoomId) -> Option<Record> {
    match client.state_store().get_custom_value(&key(room_id)).await {
        Ok(Some(bytes)) => Record::decode(&bytes),
        Ok(None) => None,
        Err(error) => {
            tracing::warn!(%room_id, %error, "reading the room's unread record failed");
            None
        }
    }
}

/// The writer of the records.
pub(crate) struct Checkpoint {
    client: Client,
    /// Each room's newest record not written yet; `None` removes it.
    queue: Mutex<HashMap<OwnedRoomId, Option<Vec<u8>>>>,
    /// A hash of each room's last record queued, so that a count that
    /// changes nothing writes nothing.
    queued: Mutex<HashMap<OwnedRoomId, u64>>,
    /// The rooms that may have a record: a room never kept is not removed.
    known: Mutex<HashSet<OwnedRoomId>>,
    wake: tokio::sync::Notify,
    generation: AtomicU64,
    /// Tests: every write fails.
    #[cfg(test)]
    pub fail: std::sync::atomic::AtomicBool,
}

impl Checkpoint {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            queue: Mutex::default(),
            queued: Mutex::default(),
            known: Mutex::default(),
            wake: tokio::sync::Notify::new(),
            generation: AtomicU64::new(0),
            #[cfg(test)]
            fail: std::sync::atomic::AtomicBool::new(false),
        }
    }

    /// Queues the room's record, unless it says what the one queued last
    /// said. Called under the book's lock of what is published, so that
    /// records are queued in the order rooms are published and forgotten.
    pub fn put(&self, room_id: &RoomId, mut record: Record) {
        let mut hasher = DefaultHasher::new();
        record.encode().hash(&mut hasher);
        let hash = hasher.finish();
        if self.queued.lock().unwrap().insert(room_id.to_owned(), hash) == Some(hash) {
            return;
        }
        self.known(room_id);
        record.generation = self.generation.fetch_add(1, Ordering::Relaxed) + 1;
        self.queue
            .lock()
            .unwrap()
            .insert(room_id.to_owned(), Some(record.encode()));
        self.wake.notify_one();
    }

    /// The room has a record.
    pub fn known(&self, room_id: &RoomId) {
        self.known.lock().unwrap().insert(room_id.to_owned());
    }

    /// Queues the removal of the room's record, if it may have one.
    pub fn remove(&self, room_id: &RoomId) {
        if !self.known.lock().unwrap().remove(room_id) {
            return;
        }
        self.queued.lock().unwrap().remove(room_id);
        self.queue.lock().unwrap().insert(room_id.to_owned(), None);
        self.wake.notify_one();
    }

    /// Writes what is queued; `false` if a write failed (it stays queued,
    /// unless a newer one came meanwhile).
    pub async fn flush(&self) -> bool {
        let mut written = true;
        loop {
            let batch = std::mem::take(&mut *self.queue.lock().unwrap());
            if batch.is_empty() {
                return written;
            }
            for (room_id, record) in batch {
                #[cfg(feature = "test-hooks")]
                crate::test_hooks::unread_record(&room_id).await;
                if let Err(error) = self.write(&room_id, record.as_deref()).await {
                    tracing::warn!(%room_id, %error, "keeping the room's unread state failed");
                    written = false;
                    self.queue.lock().unwrap().entry(room_id).or_insert(record);
                }
            }
            if !written {
                // Tried again after a while, not at once.
                return false;
            }
        }
    }

    async fn write(
        &self,
        room_id: &RoomId,
        record: Option<&[u8]>,
    ) -> Result<(), matrix_sdk::StoreError> {
        #[cfg(test)]
        if self.fail.load(Ordering::SeqCst) {
            return Err(matrix_sdk::StoreError::Backend("a failed write".into()));
        }
        let store = self.client.state_store();
        match record {
            Some(bytes) => store
                .set_custom_value_no_read(&key(room_id), bytes.to_vec())
                .await
                .map(|_| ()),
            None => store.remove_custom_value(&key(room_id)).await.map(|_| ()),
        }
    }

    /// Writes records as they are queued, for as long as the account runs.
    pub async fn run(&self) {
        let mut pause = Duration::from_secs(1);
        loop {
            self.wake.notified().await;
            while !self.flush().await {
                matrix_sdk::sleep::sleep(pause).await;
                pause = (pause * 2).min(Duration::from_secs(60));
            }
            pause = Duration::from_secs(1);
        }
    }
}
