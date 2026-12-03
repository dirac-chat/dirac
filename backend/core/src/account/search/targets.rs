//! Redaction targets: the IDs of the events the account's stores learned
//! were redacted, kept until the index has applied them. A room with one
//! not applied yet is withheld from every read (`Active::gate`), and one
//! drainer applies them in order (`drain`).
//!
//! What is pending is published in one place: a target is counted for its
//! room, and the revision moved, in the same step as it is written, so that
//! no read can see the write without the room being withheld. The room is
//! released only when its last target was applied.
//!
//! The text of ordinary messages needs none of this: what the index misses
//! of it is only missing. What must not be missed is that something went.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Mutex,
};

use matrix_sdk::{SendOutsideWasm, SyncOutsideWasm, async_trait};
use tokio::sync::watch;

/// The most targets kept one by one, over all rooms. Past it, the room with
/// the most has them replaced by one invalidation of the room ([`What::Room`]),
/// so there is one at most for each room besides the targets.
pub(crate) const CAP: usize = 100_000;

/// What a target names.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum What {
    /// One event, redacted.
    Event(String),
    /// Everything in the room: its targets were too many to keep.
    Room,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    /// Its place in the store: targets are applied, and acknowledged, in
    /// this order.
    pub(crate) seq: u64,
    pub(crate) room_id: String,
    pub(crate) what: What,
}

/// The privacy revision: it moves wherever what a read may show narrows (a
/// room withheld or left, a forget, a deletion, the end of the session) and
/// when a room is released again. A read stamped with an older revision is
/// not shown (`SearchStamp`). A read is checked against the narrowings
/// alone: one that only released a room does not make it read again.
pub(crate) struct Revision {
    total: watch::Sender<u64>,
    narrowed: std::sync::atomic::AtomicU64,
}

impl Revision {
    pub(crate) fn new() -> Self {
        Self {
            total: watch::channel(1).0,
            narrowed: std::sync::atomic::AtomicU64::new(1),
        }
    }

    /// How many times what may be shown narrowed: what replies are stamped
    /// with. A release moves only the total, which wakes the state's
    /// readers; what was read before it is still true, as nothing it showed
    /// was taken away.
    pub(crate) fn narrowings(&self) -> u64 {
        self.narrowed.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// What may be shown narrowed: counted before it is published.
    pub(crate) fn bump(&self) {
        self.narrowed
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.total.send_modify(|revision| *revision += 1);
    }

    /// A room was released: shown again from now on.
    pub(crate) fn widen(&self) {
        self.total.send_modify(|revision| *revision += 1);
    }

    /// Every move, narrowing or release.
    #[cfg(test)]
    pub(crate) fn total(&self) -> u64 {
        *self.total.borrow()
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<u64> {
        self.total.subscribe()
    }
}

/// Where targets are kept.
#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
pub(crate) trait TargetStore: SendOutsideWasm + SyncOutsideWasm {
    /// Names the store and its incarnation: a store made again counts its
    /// places from the start (`Op::Invalidate::source`).
    fn source(&self) -> String;

    /// Records that `event_ids` of `room_id` were redacted. Recording one
    /// again changes nothing.
    async fn record(&self, room_id: &str, event_ids: &[String]) -> Result<(), String>;

    /// The first `limit` targets not acknowledged, in order.
    async fn read(&self, limit: usize) -> Result<Vec<Target>, String>;

    /// The index applied every target up to `seq`.
    async fn acknowledge(&self, seq: u64) -> Result<(), String>;

    /// The rooms withheld: those with targets not acknowledged, and those
    /// with a redaction of this account's waiting to be sent. `None` until
    /// the store said which: until then nothing is read.
    fn pending_rooms(&self) -> Option<HashSet<String>>;

    /// A redaction of `event_id` this account queued as `key`: its room is
    /// withheld while it waits, and nothing is applied before the
    /// homeserver accepted it.
    fn queue(&self, key: &str, room_id: &str, event_id: &str);

    /// The homeserver accepted the redaction queued as `key`: it is a
    /// target from now on, recorded before it stops waiting.
    async fn accepted(&self, key: &str) -> Result<(), String>;

    /// The redaction queued as `key` will not be sent.
    fn dropped(&self, key: &str);
}

/// Targets kept in memory, for this run: what the fork's stores keep for
/// good stands in for it once they do.
pub(crate) struct MemoryTargets {
    revision: std::sync::Arc<Revision>,
    source: String,
    inner: Mutex<Kept>,
}

#[derive(Default)]
struct Kept {
    next: u64,
    entries: BTreeMap<u64, (String, What)>,
    places: HashMap<(String, What), u64>,
    counts: HashMap<String, usize>,
    queued: HashMap<String, (String, String)>,
}

impl Kept {
    fn insert(&mut self, room_id: &str, what: What) -> bool {
        let key = (room_id.to_owned(), what.clone());
        if self.places.contains_key(&key) {
            return false;
        }
        self.next += 1;
        self.entries.insert(self.next, (room_id.to_owned(), what));
        self.places.insert(key, self.next);
        *self.counts.entry(room_id.to_owned()).or_default() += 1;
        true
    }

    fn remove(&mut self, seq: u64) {
        if let Some((room_id, what)) = self.entries.remove(&seq) {
            self.places.remove(&(room_id.clone(), what));
            if let Some(count) = self.counts.get_mut(&room_id) {
                *count -= 1;
                if *count == 0 {
                    self.counts.remove(&room_id);
                }
            }
        }
    }

    /// Past [`CAP`], the room with the most targets has them replaced by
    /// one invalidation, placed after everything there is: an older
    /// acknowledgement cannot take it.
    fn hold(&mut self) {
        while self.entries.len() > CAP {
            let Some((room_id, _)) = self
                .counts
                .iter()
                .filter(|(_, count)| **count > 1)
                .max_by_key(|(_, count)| **count)
                .map(|(room, count)| (room.clone(), *count))
            else {
                return;
            };
            tracing::warn!(%room_id, "too many redactions wait for the search index: the room is fetched again");
            let seqs: Vec<u64> = self
                .entries
                .iter()
                .filter(|(_, (room, _))| *room == room_id)
                .map(|(seq, _)| *seq)
                .collect();
            for seq in seqs {
                self.remove(seq);
            }
            self.insert(&room_id, What::Room);
        }
    }
}

impl MemoryTargets {
    pub(crate) fn new(revision: std::sync::Arc<Revision>) -> Self {
        Self {
            revision,
            source: format!("memory-{:016x}", rand_u64()),
            inner: Mutex::default(),
        }
    }

    /// Replaces `room_id`'s targets by one invalidation, as past the cap.
    #[cfg(test)]
    pub(crate) fn invalidate_now(&self, room_id: &str) {
        let mut kept = self.inner.lock().unwrap();
        let seqs: Vec<u64> = kept
            .entries
            .iter()
            .filter(|(_, (room, _))| room == room_id)
            .map(|(seq, _)| *seq)
            .collect();
        for seq in seqs {
            kept.remove(seq);
        }
        kept.insert(room_id, What::Room);
        self.revision.bump();
    }

    fn record_now(&self, room_id: &str, event_ids: &[String]) {
        let mut kept = self.inner.lock().unwrap();
        let mut added = false;
        for event_id in event_ids {
            added |= kept.insert(room_id, What::Event(event_id.clone()));
        }
        kept.hold();
        // Published with the write, under the same lock.
        if added {
            self.revision.bump();
        }
    }
}

/// A number no two runs share, for naming a store's incarnation.
pub(crate) fn rand_u64() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
    hasher.write_u64(
        matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now()
            .get()
            .into(),
    );
    hasher.finish()
}

#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
impl TargetStore for MemoryTargets {
    fn source(&self) -> String {
        self.source.clone()
    }

    async fn record(&self, room_id: &str, event_ids: &[String]) -> Result<(), String> {
        self.record_now(room_id, event_ids);
        Ok(())
    }

    async fn read(&self, limit: usize) -> Result<Vec<Target>, String> {
        let kept = self.inner.lock().unwrap();
        Ok(kept
            .entries
            .iter()
            .take(limit)
            .map(|(seq, (room_id, what))| Target {
                seq: *seq,
                room_id: room_id.clone(),
                what: what.clone(),
            })
            .collect())
    }

    async fn acknowledge(&self, seq: u64) -> Result<(), String> {
        let mut kept = self.inner.lock().unwrap();
        let done: Vec<u64> = kept.entries.range(..=seq).map(|(seq, _)| *seq).collect();
        if done.is_empty() {
            return Ok(());
        }
        for seq in done {
            kept.remove(seq);
        }
        // Once: the rooms released can be read again.
        self.revision.widen();
        Ok(())
    }

    fn pending_rooms(&self) -> Option<HashSet<String>> {
        let kept = self.inner.lock().unwrap();
        let mut rooms: HashSet<String> = kept.counts.keys().cloned().collect();
        rooms.extend(kept.queued.values().map(|(room_id, _)| room_id.clone()));
        Some(rooms)
    }

    fn queue(&self, key: &str, room_id: &str, event_id: &str) {
        let mut kept = self.inner.lock().unwrap();
        let fresh = kept
            .queued
            .insert(key.to_owned(), (room_id.to_owned(), event_id.to_owned()))
            .is_none();
        if fresh {
            self.revision.bump();
        }
    }

    async fn accepted(&self, key: &str) -> Result<(), String> {
        let mut kept = self.inner.lock().unwrap();
        // Recorded before it stops waiting: the room stays withheld through
        // the handoff.
        if let Some((room_id, event_id)) = kept.queued.get(key).cloned() {
            let added = kept.insert(&room_id, What::Event(event_id));
            kept.hold();
            kept.queued.remove(key);
            if added {
                self.revision.bump();
            }
        }
        Ok(())
    }

    fn dropped(&self, key: &str) {
        self.inner.lock().unwrap().queued.remove(key);
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;

    fn ids(list: &[&str]) -> Vec<String> {
        list.iter().map(|id| (*id).to_owned()).collect()
    }

    #[tokio::test]
    async fn a_room_is_withheld_from_its_first_target_to_its_last_acknowledged() {
        let revision = Arc::new(Revision::new());
        let store = MemoryTargets::new(revision.clone());
        let before = revision.total();
        store.record("!a:x", &ids(&["$1", "$2"])).await.unwrap();
        // Published with the write.
        assert!(revision.total() > before);
        assert_eq!(
            store.pending_rooms().unwrap(),
            HashSet::from(["!a:x".to_owned()])
        );
        // Recorded again: nothing moves.
        let recorded = revision.total();
        store.record("!a:x", &ids(&["$1"])).await.unwrap();
        assert_eq!(revision.total(), recorded);
        let read = store.read(10).await.unwrap();
        assert_eq!(read.len(), 2);
        store.acknowledge(read[0].seq).await.unwrap();
        assert!(!store.pending_rooms().unwrap().is_empty());
        let one = revision.total();
        store.acknowledge(read[1].seq).await.unwrap();
        assert!(store.pending_rooms().unwrap().is_empty());
        // Once for the acknowledgement, and not again for the same one.
        assert_eq!(revision.total(), one + 1);
        store.acknowledge(read[1].seq).await.unwrap();
        assert_eq!(revision.total(), one + 1);
    }

    #[tokio::test]
    async fn an_own_redaction_withholds_its_room_while_it_waits_and_after() {
        let revision = Arc::new(Revision::new());
        let store = MemoryTargets::new(revision.clone());
        store.queue("txn1", "!a:x", "$1");
        assert_eq!(
            store.pending_rooms().unwrap(),
            HashSet::from(["!a:x".to_owned()])
        );
        // Nothing is applied before the homeserver accepted it.
        assert!(store.read(10).await.unwrap().is_empty());
        store.accepted("txn1").await.unwrap();
        assert_eq!(
            store.pending_rooms().unwrap(),
            HashSet::from(["!a:x".to_owned()])
        );
        assert_eq!(
            store.read(10).await.unwrap()[0].what,
            What::Event("$1".to_owned())
        );
        // One dropped is never applied.
        store.queue("txn2", "!b:x", "$2");
        store.dropped("txn2");
        assert_eq!(store.read(10).await.unwrap().len(), 1);
    }

    #[test]
    fn past_the_cap_a_room_becomes_one_invalidation_after_the_rest() {
        let mut kept = Kept::default();
        for n in 0..CAP {
            kept.insert("!big:x", What::Event(format!("$b{n}")));
        }
        kept.insert("!small:x", What::Event("$s".to_owned()));
        kept.hold();
        assert_eq!(kept.entries.len(), 2);
        let last = kept.entries.iter().next_back().unwrap();
        assert_eq!(last.1, &("!big:x".to_owned(), What::Room));
        // Later than what was there: acknowledging up to the older target
        // leaves it.
        let first = *kept.entries.keys().next().unwrap();
        assert!(*last.0 > first);
    }
}
