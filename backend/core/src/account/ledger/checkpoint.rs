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
//! join of the room, followed through the account's later member events
//! that only change its name or avatar), by the same rules and the same
//! name of the account, for a room of the same kind, and in the form and
//! meaning of this revision. A record that does not, or that cannot be
//! read, is no record: the room counts as it would without one, and the
//! record is removed.
//!
//! Only a count of this run that is whole is kept: one taken from syncs
//! applied whole, after a sync of this run brought the room, with what the
//! homeserver counted known (`Book::count`). Until then the last one kept
//! stays, whatever is published meanwhile.
//!
//! Records are written in the order rooms are published and forgotten, by
//! one writer, each room's newest only: an older publication never lands
//! over a newer one or over the removal of a room left. A write that fails
//! is tried again, unless a newer one came meanwhile. Only a backend that
//! runs its account alone keeps records (`Host::fences_store_writers`):
//! two writing at once could each put back an older one.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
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
    ruma::{EventId, OwnedEventId, OwnedRoomId, RoomId},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{ByThread, Counting, Parts, Through, samples::Slot};
use crate::account::unread::{Counted, Counts, RoomKind, Rules, Unknown};

/// The form of a record and the meaning of the counts in it: a record of
/// another revision is not read. Changes whenever either changes.
const REVISION: u32 = 2;

/// The key of a room's record in the state store.
fn key(room_id: &RoomId) -> Vec<u8> {
    format!("chat.dirac.unread.{room_id}").into_bytes()
}

/// A room's record.
#[derive(Serialize, Deserialize)]
pub(crate) struct Record {
    revision: u32,
    /// The account's membership the room was counted in (`Seen`): the
    /// member event that made the account a member, and the last member
    /// event of the account seen in it.
    pub membership: OwnedEventId,
    member_event: OwnedEventId,
    /// The rules and the account's name the room was counted by
    /// (`policy`).
    policy: u64,
    /// The account had no name of its own in the room, and the rules read
    /// its own display name: `policy_unnamed` is the policy without it, for
    /// a start that does not know that name yet.
    name_fallback: bool,
    policy_unnamed: u64,
    /// The book's publication it is, counting up through a run: for tests
    /// and for reading a store by hand.
    generation: u64,
    counts: StoredCounts,
    direct: bool,
    encrypted: bool,
    entries: Vec<Entry>,
    pending: bool,
    unknown: (u32, u32),
    /// The threads' part of `unknown`.
    #[serde(default)]
    unknown_threads: (u32, u32),
    /// The same, thread by thread (`Counting::unknown_by_thread`).
    #[serde(default)]
    unknown_by_thread: BTreeMap<OwnedEventId, (u32, u32)>,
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
    /// The account's receipts and fully-read marker the room was counted
    /// against: a receipt not among them came after the record.
    receipts: Vec<Slot>,
    /// The user had marked the room unread.
    marked_unread: bool,
    /// What the room showed at least (`Counting::floor`): it shows that
    /// after a restart too, until something reads the room.
    #[serde(default)]
    floor: Option<(u32, u32, u32)>,
    /// The room's own timeline was counted one by one
    /// (`Counting::main_whole`).
    #[serde(default)]
    main_whole: bool,
    /// `unknown` and `parts` were estimated since the last read, and so
    /// hold the counts after a restart up as they did before it
    /// (`Counting::estimated_at`).
    #[serde(default)]
    estimate_current: bool,
    #[serde(default)]
    parts_current: bool,
    /// The newest event of the account's own met in the room: one newer
    /// after a restart is a read.
    #[serde(default)]
    own_newest: Option<OwnedEventId>,
    /// Of `unknown_by_thread`, the highlights the homeserver's list proved
    /// a blocked person's, thread by thread: the threads show without them,
    /// as they did (`unknown` and `unknown_threads` are already without
    /// them). Written only where there are any, which someone who blocks
    /// nobody never has: such a record is the same as alpha.9 wrote it, and
    /// alpha.9 reads one with it as one without.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    blocked_by_thread: BTreeMap<OwnedEventId, u32>,
    /// How many highlights the list proved a blocked person's in all
    /// (`Counting::attributed_blocked`); written only when there are any.
    #[serde(default, skip_serializing_if = "is_zero")]
    attributed_blocked: u32,
}

fn is_zero(n: &u32) -> bool {
    *n == 0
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
    pub membership: Seen,
    pub parts: Option<Parts>,
    /// The threads' part of the count as the homeserver counted it, before
    /// what the list proved a blocked person's: for the next estimate.
    pub by_thread: ByThread,
    pub server_read: HashSet<OwnedEventId>,
    /// The account's name in the room is not known yet, and the record was
    /// made with its own display name (`Record::restore`).
    pub name_unconfirmed: bool,
    /// The record's estimates were made since the last read before it.
    pub estimate_current: bool,
    pub parts_current: bool,
    pub own_newest: Option<OwnedEventId>,
}

/// What a record is made of besides the count.
pub(crate) struct Stamp<'a> {
    pub membership: &'a Seen,
    pub policy: Policy,
    pub parts: Option<Parts>,
    /// The threads' part of the count as the homeserver counted it.
    pub by_thread: &'a ByThread,
    pub server_read: &'a HashSet<OwnedEventId>,
    pub receipts: &'a BTreeSet<Slot>,
    pub marked_unread: bool,
    /// `parts` were made since the last read.
    pub parts_current: bool,
    pub own_newest: Option<&'a OwnedEventId>,
}

/// The rules and the account's name a room is counted by (`policy`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Policy {
    /// With the name the rules read.
    pub named: u64,
    /// The name was the account's own display name, the room having none
    /// of its own; and the policy without it.
    pub fallback: Option<u64>,
}

impl Policy {
    pub fn of(rules: &Rules, room_id: &RoomId, name: Option<&str>, own_in_room: bool) -> Self {
        Self {
            named: policy(rules, room_id, name),
            fallback: (!own_in_room).then(|| policy(rules, room_id, None)),
        }
    }
}

/// What a room is like now, for a record to count in it.
pub(crate) struct Now<'a> {
    pub rules: &'a Arc<Rules>,
    pub policy: Policy,
    /// The account's own display name is known: a record made with it can
    /// be checked against it.
    pub name_known: bool,
    pub kind: RoomKind,
}

impl Record {
    pub fn new(counting: &Counting, stamp: Stamp<'_>) -> Self {
        let pair = |unknown: Unknown| (unknown.total, unknown.highlight);
        let mut server_read: Vec<OwnedEventId> = stamp.server_read.iter().cloned().collect();
        server_read.sort();
        let mut through_threads: Vec<OwnedEventId> =
            counting.through.threads.iter().cloned().collect();
        through_threads.sort();
        let mut receipts: Vec<Slot> = stamp.receipts.iter().cloned().collect();
        receipts.sort();
        Self {
            revision: REVISION,
            membership: stamp.membership.identity.clone(),
            member_event: stamp.membership.last.clone(),
            policy: stamp.policy.named,
            name_fallback: stamp.policy.fallback.is_some(),
            policy_unnamed: stamp.policy.fallback.unwrap_or(stamp.policy.named),
            generation: 0,
            counts: counting.counts.into(),
            direct: counting.kind.direct,
            encrypted: counting.kind.encrypted,
            entries: counting.entries.iter().map(Entry::of).collect(),
            pending: counting.pending,
            unknown: pair(counting.unknown),
            unknown_threads: pair(counting.unknown_threads),
            unknown_by_thread: stamp
                .by_thread
                .iter()
                .map(|(root, beyond)| (root.clone(), pair(*beyond)))
                .collect(),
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
            receipts,
            marked_unread: stamp.marked_unread,
            floor: counting
                .floor
                .map(|floor| (floor.messages, floor.notifications, floor.mentions)),
            main_whole: counting.main_whole,
            estimate_current: counting.reads != 0 && counting.estimated_at == counting.reads,
            parts_current: stamp.parts_current,
            own_newest: stamp.own_newest.cloned(),
            blocked_by_thread: stamp
                .by_thread
                .iter()
                .filter_map(|(root, counted)| {
                    let shown = counting
                        .unknown_by_thread
                        .get(root)
                        .map_or(0, |shown| shown.highlight);
                    let blocked = counted.highlight.saturating_sub(shown);
                    (blocked > 0).then(|| (root.clone(), blocked))
                })
                .collect(),
            attributed_blocked: counting.attributed_blocked,
        }
    }

    /// The membership it was made in.
    pub fn seen(&self) -> Seen {
        Seen {
            identity: self.membership.clone(),
            last: self.member_event.clone(),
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
        let head: Head = crate::util::from_json_slice(bytes).ok()?;
        if head.revision != REVISION {
            return None;
        }
        crate::util::from_json_slice(bytes).ok()
    }

    /// What the record gives back, if it counts for the room as it is now:
    /// made by the same rules and name of the account, for a room of the
    /// same kind. A record made with the account's own display name counts
    /// before that name is known, by the rest of its policy, until a count
    /// of this run knows it.
    pub fn restore(self, now: Now<'_>) -> Option<Restored> {
        let kind = RoomKind {
            direct: self.direct,
            encrypted: self.encrypted,
        };
        if kind != now.kind {
            return None;
        }
        let name_unconfirmed = if self.policy == now.policy.named {
            false
        } else if self.name_fallback
            && !now.name_known
            && now.policy.fallback == Some(self.policy_unnamed)
        {
            true
        } else {
            return None;
        };
        let rules = now.rules;
        let membership = self.seen();
        let unknown = |(total, highlight): (u32, u32)| Unknown { total, highlight };
        let receipts: Arc<BTreeSet<Slot>> = Arc::new(self.receipts.into_iter().collect());
        let by_thread: ByThread = self
            .unknown_by_thread
            .into_iter()
            .map(|(root, beyond)| (root, unknown(beyond)))
            .collect();
        // Shown as before the restart: without what the list proved a
        // blocked person's. A record that does not say which thread that
        // was (alpha.9's) shows no thread's highlight where the threads
        // showed none together; elsewhere each as counted, as alpha.9 did.
        let unknown_threads = unknown(self.unknown_threads);
        let none_shown = rules.has_blocked_mentions() && unknown_threads.highlight == 0;
        let shown_by_thread: ByThread = by_thread
            .iter()
            .map(|(root, counted)| {
                let blocked = self.blocked_by_thread.get(root).copied().unwrap_or(0);
                let highlight = if none_shown {
                    0
                } else {
                    counted.highlight.saturating_sub(blocked)
                };
                (
                    root.clone(),
                    Unknown {
                        total: counted.total,
                        highlight,
                    },
                )
            })
            .collect();
        Some(Restored {
            counting: Counting {
                counts: self.counts.into(),
                kind,
                entries: Arc::new(self.entries.into_iter().map(Entry::counted).collect()),
                pending: self.pending,
                unknown: unknown(self.unknown),
                unknown_threads,
                unknown_by_thread: Arc::new(shown_by_thread),
                server: self.server,
                latest_unread: self.latest_unread,
                notifying: Arc::new(self.notifying),
                through: Through {
                    all: self.through_all,
                    main: self.through_main,
                    threads: Arc::new(self.through_threads.into_iter().collect()),
                },
                rules: rules.clone(),
                provisional: true,
                marked_unread: Some(self.marked_unread),
                checked: 0,
                receipts: receipts.clone(),
                frontier: Some(receipts),
                told: 0,
                // Given by the book as it restores the record.
                reads: 0,
                estimated_at: 0,
                whole: false,
                main_whole: self.main_whole,
                floor: self
                    .floor
                    .map(|(messages, notifications, mentions)| super::Figures {
                        messages,
                        notifications,
                        mentions,
                    }),
                attributed_blocked: self.attributed_blocked,
            },
            membership,
            parts: self.parts.map(|(main, threads)| Parts {
                main: unknown(main),
                threads: unknown(threads),
            }),
            by_thread,
            server_read: self.server_read.into_iter().collect(),
            name_unconfirmed,
            estimate_current: self.estimate_current,
            parts_current: self.parts_current,
            own_newest: self.own_newest,
        })
    }

    #[cfg(test)]
    pub fn generation(&self) -> u64 {
        self.generation
    }

    /// Tests: the IDs of its unread messages, and of those the homeserver's
    /// list said were read.
    #[cfg(test)]
    pub fn ids(&self) -> (Vec<OwnedEventId>, Vec<OwnedEventId>) {
        (
            self.entries.iter().map(|entry| entry.id.clone()).collect(),
            self.server_read.clone(),
        )
    }
}

/// What a room's counts depend on besides its events: the rules that apply
/// in it and the account's name there. A stable hash (FNV-1a over their
/// JSON), the same in every run and on every platform.
pub(crate) fn policy(rules: &Rules, room_id: &RoomId, name: Option<&str>) -> u64 {
    let mut inputs = serde_json::json!({
        "defaults": rules.rules.defaults,
        "specials": rules.rules.specials,
        "keywords": rules.rules.keywords,
        "keywordMatch": rules.rules.keyword_match,
        "room": rules.room(room_id.as_str()),
        "name": name,
    });
    // The people blocked from mentioning, only where there are any: the
    // record of an account that blocks nobody is the same as before there
    // was such a list, and alpha.8's records still count.
    if rules.has_blocked_mentions() {
        inputs["blockedMentions"] = rules.blocked_hash().into();
    }
    let bytes = serde_json::to_vec(&inputs).unwrap_or_default();
    bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// The account's membership a room is counted in: the member event that
/// made the account a member, and the last member event of the account
/// seen since, which only changed its name or avatar.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Seen {
    pub identity: OwnedEventId,
    pub last: OwnedEventId,
}

/// The account's member event in a room, as far as a membership goes.
pub(crate) struct Membership {
    pub event_id: OwnedEventId,
    /// The member event it replaced, as the homeserver says
    /// (`unsigned.replaces_state`).
    replaces: Option<OwnedEventId>,
    /// The account's membership before it, as the homeserver says
    /// (`unsigned.prev_content`).
    before: Option<String>,
}

impl Membership {
    /// The account's member event in the room, if the store has it and it
    /// says the account is a member.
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
        Self::parse(&serde_json::from_str(raw.json().get()).ok()?)
    }

    pub(super) fn parse(json: &Value) -> Option<Self> {
        if json["content"]["membership"] != "join" {
            return None;
        }
        let event_id = OwnedEventId::try_from(json["event_id"].as_str()?).ok()?;
        let unsigned = &json["unsigned"];
        Some(Self {
            event_id,
            replaces: unsigned["replaces_state"]
                .as_str()
                .and_then(|id| OwnedEventId::try_from(id).ok()),
            before: unsigned["prev_content"]["membership"]
                .as_str()
                .map(str::to_owned),
        })
    }

    /// The membership this event belongs to, given the one seen so far, and
    /// whether it is that one. It is when the event is the last one seen,
    /// or only changes the account's name or avatar after it: the account
    /// was a member before it, and the event it replaced is the last one
    /// seen (where the homeserver names it). Anything else, a membership
    /// not known before it included, starts a new membership.
    pub fn follow(&self, known: Option<&Seen>) -> (Seen, bool) {
        let new = Seen {
            identity: self.event_id.clone(),
            last: self.event_id.clone(),
        };
        match known {
            None => (new, true),
            Some(known) if known.last == self.event_id => (known.clone(), true),
            Some(known) if self.continues(&known.last) => (
                Seen {
                    identity: known.identity.clone(),
                    last: self.event_id.clone(),
                },
                true,
            ),
            Some(_) => (new, false),
        }
    }

    fn continues(&self, last: &EventId) -> bool {
        self.before.as_deref() == Some("join")
            && match &self.replaces {
                Some(replaces) => replaces == last,
                // A homeserver that does not name it: the membership before
                // is all there is to go by.
                None => true,
            }
    }
}

/// What the store holds under a room's record key.
pub(crate) enum Stored {
    Nothing,
    /// Something that is no record of this revision.
    Unreadable,
    Record(Box<Record>),
}

/// Reads the room's record.
#[cfg(test)]
pub(crate) async fn read(client: &Client, room_id: &RoomId) -> Option<Record> {
    match stored(client, room_id).await {
        Stored::Record(record) => Some(*record),
        _ => None,
    }
}

/// What the store holds under the room's record key. A store that cannot
/// be read holds nothing as far as this goes.
pub(crate) async fn stored(client: &Client, room_id: &RoomId) -> Stored {
    match client.state_store().get_custom_value(&key(room_id)).await {
        Ok(Some(bytes)) => match Record::decode(&bytes) {
            Some(record) => Stored::Record(Box::new(record)),
            None => Stored::Unreadable,
        },
        Ok(None) => Stored::Nothing,
        Err(error) => {
            tracing::warn!(%room_id, %error, "reading the room's unread record failed");
            Stored::Nothing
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
                    continue;
                }
                #[cfg(feature = "test-hooks")]
                if crate::test_hooks::waiting_for_unread_count(&room_id)
                    && let Some(record) = record.as_deref().and_then(Record::decode)
                {
                    // These fixtures use plain rooms. Their counts combine
                    // held events with the homeserver's residual counts.
                    crate::test_hooks::unread_record_written(
                        &room_id,
                        record.counts.0.saturating_add(record.unknown.0),
                        record.counts.2.saturating_add(record.unknown.1),
                    )
                    .await;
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
