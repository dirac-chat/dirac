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
//!
//! With the account's SDK stores at hand the targets outlast the run: each
//! is a custom value of the state store (`dirac.search.target.<seq>`), and
//! `dirac.search.targets` says which places hold them and names the store.
//! A target is counted, and its room withheld, before it is written: a
//! write that fails, or a run that ends between the two, loses only what the
//! next check of a result against the SDK's stores records again
//! (`Active::still_true`).

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Mutex,
};

use matrix_sdk::{SendOutsideWasm, SyncOutsideWasm, async_trait};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

/// The most targets kept one by one, over all rooms. Past it, the room with
/// the most has them replaced by one invalidation of the room ([`What::Room`]),
/// so there is one at most for each room besides the targets.
pub(crate) const CAP: usize = 100_000;

/// What a target names.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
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

    /// Records that these events of these rooms were redacted: every room
    /// is withheld at once, before anything is written. Recording one again
    /// changes nothing.
    async fn record_many(&self, batch: &[(String, Vec<String>)]) -> Result<(), String>;

    /// Records that `event_ids` of `room_id` were redacted.
    #[cfg(test)]
    async fn record(&self, room_id: &str, event_ids: &[String]) -> Result<(), String> {
        self.record_many(&[(room_id.to_owned(), event_ids.to_vec())])
            .await
    }

    /// The first `limit` targets not acknowledged, in order.
    async fn read(&self, limit: usize) -> Result<Vec<Target>, String>;

    /// The index applied every target up to `seq`.
    async fn acknowledge(&self, seq: u64) -> Result<(), String>;

    /// The rooms withheld: those with targets not acknowledged, and those
    /// with a redaction of this account's waiting for its answer. `None`
    /// until the store said which: until then nothing is read.
    fn pending_rooms(&self) -> Option<HashSet<String>>;

    /// A redaction of `event_id` this account sends as `key`: its room is
    /// withheld from now on, and that it waits is written down before this
    /// returns, so before it is sent. Nothing is applied before the
    /// homeserver accepted it.
    async fn queue(&self, key: &str, room_id: &str, event_id: &str) -> Result<(), String>;

    /// The homeserver accepted the redaction queued as `key`, or may have:
    /// it is a target from now on, written down before it stops waiting.
    async fn accepted(&self, key: &str) -> Result<(), String>;

    /// The redaction queued as `key` will not be applied by the homeserver.
    async fn dropped(&self, key: &str) -> Result<(), String>;

    /// The redactions the send queue holds at the start were told
    /// (`queue`). Until then, and until the targets kept were read, no room
    /// is known to be readable. One an earlier run wrote down as waiting
    /// that the queue no longer holds was sent, or may have been: it is a
    /// target.
    async fn queue_known(&self) -> Result<(), String>;

    /// Reads what an earlier run kept; nothing is readable before.
    async fn load(&self) -> Result<(), String>;
}

/// The place of the targets kept in the state store.
const META: &[u8] = b"dirac.search.targets";

/// The redactions of this account's waiting for their answer.
const QUEUED: &[u8] = b"dirac.search.queued";

fn place(seq: u64) -> Vec<u8> {
    format!("dirac.search.target.{seq}").into_bytes()
}

/// What `META` holds: the store's name, and the places in use, from
/// `first` up to at least `next`. Places in between may be empty; places
/// from `next` on that hold a target were written before `META` could say
/// so, and count too.
#[derive(Serialize, Deserialize)]
struct Places {
    source: String,
    first: u64,
    next: u64,
}

#[derive(Serialize, Deserialize)]
struct Kept1 {
    room_id: String,
    what: What,
}

/// Targets, counted in memory, and kept in the account's state store when
/// there is one ([`MemoryTargets::stored`]).
pub(crate) struct MemoryTargets {
    revision: std::sync::Arc<Revision>,
    source: Mutex<String>,
    inner: Mutex<Kept>,
    /// Where they are kept for good, and its writes one at a time, in the
    /// order of the changes.
    store: Option<matrix_sdk::Client>,
    writing: tokio::sync::Mutex<()>,
}

#[derive(Default)]
struct Kept {
    next: u64,
    entries: BTreeMap<u64, (String, What)>,
    places: HashMap<(String, What), u64>,
    counts: HashMap<String, usize>,
    queued: HashMap<String, (String, String)>,
    /// Waiting in an earlier run, and not told again by the send queue.
    restored: HashSet<String>,
    /// The places changed since the last write, and whether `queued` did.
    touched: Vec<u64>,
    queued_changed: bool,
    /// The targets kept were read, and the send queue's told.
    loaded: bool,
    queue_known: bool,
}

impl Kept {
    fn insert(&mut self, room_id: &str, what: What) -> bool {
        let seq = self.next + 1;
        self.insert_at(seq, room_id, what)
    }

    fn insert_at(&mut self, seq: u64, room_id: &str, what: What) -> bool {
        let key = (room_id.to_owned(), what.clone());
        if self.places.contains_key(&key) {
            return false;
        }
        self.next = self.next.max(seq);
        // A redaction of this account's waiting for its answer is a target
        // now: it waits no more.
        if let What::Event(event_id) = &what {
            let before = self.queued.len();
            self.queued
                .retain(|_, (room, event)| !(room == room_id && event == event_id));
            self.queued_changed |= self.queued.len() != before;
        }
        self.entries.insert(seq, (room_id.to_owned(), what));
        self.places.insert(key, seq);
        *self.counts.entry(room_id.to_owned()).or_default() += 1;
        self.touched.push(seq);
        true
    }

    fn remove(&mut self, seq: u64) {
        self.touched.push(seq);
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

    /// The redaction waiting as `key` is a target. Whether one was added.
    fn accept(&mut self, key: &str) -> bool {
        let Some((room_id, event_id)) = self.queued.remove(key) else {
            return false;
        };
        self.queued_changed = true;
        self.restored.remove(key);
        self.insert(&room_id, What::Event(event_id))
    }

    /// What an earlier run left waiting and the send queue did not tell
    /// again: sent, or perhaps sent. Whether a target was added.
    fn accept_restored(&mut self) -> bool {
        let keys: Vec<String> = self.restored.drain().collect();
        let mut added = false;
        for key in keys {
            added |= self.accept(&key);
        }
        added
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
    /// For this run only.
    pub(crate) fn new(revision: std::sync::Arc<Revision>) -> Self {
        Self {
            revision,
            source: Mutex::new(format!("memory-{:016x}", rand_u64())),
            inner: Mutex::new(Kept {
                loaded: true,
                queue_known: true,
                ..Kept::default()
            }),
            store: None,
            writing: tokio::sync::Mutex::new(()),
        }
    }

    /// Kept in `client`'s state store: nothing is readable until [`load`]
    /// read them and the send queue's redactions were told.
    ///
    /// [`load`]: MemoryTargets::load
    pub(crate) fn stored(revision: std::sync::Arc<Revision>, client: matrix_sdk::Client) -> Self {
        Self {
            revision,
            source: Mutex::new(String::new()),
            inner: Mutex::default(),
            store: Some(client),
            writing: tokio::sync::Mutex::new(()),
        }
    }

    /// Reads the targets and the waiting redactions an earlier run kept,
    /// and writes those counted meanwhile after them. On a failure nothing
    /// is readable, and it is tried again.
    async fn load_now(&self) -> Result<(), String> {
        let Some(client) = &self.store else {
            return Ok(());
        };
        let _writing = self.writing.lock().await;
        if self.inner.lock().unwrap().loaded {
            return Ok(());
        }
        let store = client.state_store();
        let places = match store
            .get_custom_value(META)
            .await
            .map_err(|e| e.to_string())?
        {
            Some(bytes) => serde_json::from_slice::<Places>(&bytes).map_err(|e| e.to_string())?,
            None => {
                let places = Places {
                    source: format!("state-{:016x}", rand_u64()),
                    first: 1,
                    next: 1,
                };
                store
                    .set_custom_value(META, serde_json::to_vec(&places).unwrap())
                    .await
                    .map_err(|e| e.to_string())?;
                places
            }
        };
        let mut found = Vec::new();
        let mut seq = places.first;
        // Past `next`, as long as places hold something: written before
        // `META` was.
        loop {
            let value = store
                .get_custom_value(&place(seq))
                .await
                .map_err(|e| e.to_string())?;
            match value {
                Some(bytes) => match serde_json::from_slice::<Kept1>(&bytes) {
                    Ok(kept) => found.push((seq, kept)),
                    Err(error) => {
                        tracing::error!(%error, seq, "a redaction waiting for the search index could not be read")
                    }
                },
                None if seq >= places.next => break,
                None => {}
            }
            seq += 1;
        }
        let waiting: HashMap<String, (String, String)> = match store
            .get_custom_value(QUEUED)
            .await
            .map_err(|e| e.to_string())?
        {
            Some(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
            None => HashMap::new(),
        };
        *self.source.lock().unwrap() = places.source;
        {
            let mut kept = self.inner.lock().unwrap();
            // Counted before the store was read: placed after what it holds.
            let early: Vec<(String, What)> =
                std::mem::take(&mut kept.entries).into_values().collect();
            kept.places.clear();
            kept.counts.clear();
            kept.next = 0;
            for (seq, one) in found {
                kept.insert_at(seq, &one.room_id, one.what);
            }
            kept.next = kept.next.max(seq.saturating_sub(1));
            kept.touched.clear();
            for (room_id, what) in early {
                kept.insert(&room_id, what);
            }
            for (key, entry) in waiting {
                if !kept.queued.contains_key(&key) {
                    kept.queued.insert(key.clone(), entry);
                    kept.restored.insert(key);
                }
            }
            kept.queued_changed = true;
            if kept.queue_known {
                kept.accept_restored();
            }
            kept.hold();
            kept.loaded = true;
            if !kept.entries.is_empty() {
                tracing::info!(
                    count = kept.entries.len(),
                    "redactions wait for the search index"
                );
            }
        }
        self.persist().await?;
        self.revision.bump();
        Ok(())
    }

    /// Writes what changed since the last write: the targets first, then
    /// the places in use, then what waits for its answer, and only then
    /// deletes what was applied. A write that fails leaves what it was to
    /// write for the next. Called under `writing`.
    async fn persist(&self) -> Result<(), String> {
        let Some(client) = &self.store else {
            let mut kept = self.inner.lock().unwrap();
            kept.touched.clear();
            kept.queued_changed = false;
            return Ok(());
        };
        let (touched, writes, places, queued) = {
            let mut kept = self.inner.lock().unwrap();
            if !kept.loaded {
                // Kept in memory meanwhile, and written once loaded.
                return Ok(());
            }
            let mut touched = std::mem::take(&mut kept.touched);
            touched.sort_unstable();
            touched.dedup();
            let writes: Vec<(u64, Option<Vec<u8>>)> = touched
                .iter()
                .map(|seq| {
                    let value = kept.entries.get(seq).map(|(room_id, what)| {
                        serde_json::to_vec(&Kept1 {
                            room_id: room_id.clone(),
                            what: what.clone(),
                        })
                        .unwrap()
                    });
                    (*seq, value)
                })
                .collect();
            let places = Places {
                source: self.source.lock().unwrap().clone(),
                first: kept.entries.keys().next().copied().unwrap_or(kept.next + 1),
                next: kept.next + 1,
            };
            let queued = std::mem::take(&mut kept.queued_changed)
                .then(|| serde_json::to_vec(&kept.queued).unwrap());
            (touched, writes, places, queued)
        };
        let written = async {
            let store = client.state_store();
            for (seq, value) in &writes {
                if let Some(value) = value {
                    store
                        .set_custom_value(&place(*seq), value.clone())
                        .await
                        .map_err(|e| e.to_string())?;
                }
            }
            store
                .set_custom_value(META, serde_json::to_vec(&places).unwrap())
                .await
                .map_err(|e| e.to_string())?;
            if let Some(queued) = &queued {
                store
                    .set_custom_value(QUEUED, queued.clone())
                    .await
                    .map_err(|e| e.to_string())?;
            }
            // Out of the places in use already: one left behind is never
            // read.
            for (seq, value) in &writes {
                if value.is_none()
                    && let Err(error) = store.remove_custom_value(&place(*seq)).await
                {
                    tracing::debug!(%error, seq, "could not delete an applied redaction's record");
                }
            }
            Ok::<(), String>(())
        }
        .await;
        if written.is_err() {
            let mut kept = self.inner.lock().unwrap();
            kept.touched.extend(touched);
            kept.queued_changed |= queued.is_some();
        }
        written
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
        self.source.lock().unwrap().clone()
    }

    async fn record_many(&self, batch: &[(String, Vec<String>)]) -> Result<(), String> {
        let _writing = self.writing.lock().await;
        {
            let mut kept = self.inner.lock().unwrap();
            let mut added = false;
            for (room_id, event_ids) in batch {
                for event_id in event_ids {
                    added |= kept.insert(room_id, What::Event(event_id.clone()));
                }
            }
            kept.hold();
            // Published with the count, under the same lock, before the
            // write.
            if added {
                self.revision.bump();
            }
        }
        self.persist().await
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
        let _writing = self.writing.lock().await;
        {
            let mut kept = self.inner.lock().unwrap();
            let done: Vec<u64> = kept.entries.range(..=seq).map(|(seq, _)| *seq).collect();
            if done.is_empty() {
                return Ok(());
            }
            for seq in done {
                kept.remove(seq);
            }
        }
        // Once: the rooms released can be read again.
        self.revision.widen();
        self.persist().await
    }

    fn pending_rooms(&self) -> Option<HashSet<String>> {
        let kept = self.inner.lock().unwrap();
        if !kept.loaded || !kept.queue_known {
            return None;
        }
        let mut rooms: HashSet<String> = kept.counts.keys().cloned().collect();
        rooms.extend(kept.queued.values().map(|(room_id, _)| room_id.clone()));
        Some(rooms)
    }

    async fn queue(&self, key: &str, room_id: &str, event_id: &str) -> Result<(), String> {
        let _writing = self.writing.lock().await;
        {
            let mut kept = self.inner.lock().unwrap();
            kept.restored.remove(key);
            let fresh = kept
                .queued
                .insert(key.to_owned(), (room_id.to_owned(), event_id.to_owned()))
                .is_none();
            if !fresh {
                return Ok(());
            }
            kept.queued_changed = true;
            self.revision.bump();
        }
        self.persist().await
    }

    async fn accepted(&self, key: &str) -> Result<(), String> {
        let _writing = self.writing.lock().await;
        {
            let mut kept = self.inner.lock().unwrap();
            // Counted before it stops waiting: the room stays withheld
            // through the handoff.
            if kept.accept(key) {
                kept.hold();
                self.revision.bump();
            }
        }
        self.persist().await
    }

    async fn dropped(&self, key: &str) -> Result<(), String> {
        let _writing = self.writing.lock().await;
        {
            let mut kept = self.inner.lock().unwrap();
            kept.restored.remove(key);
            if kept.queued.remove(key).is_none() {
                return Ok(());
            }
            kept.queued_changed = true;
        }
        self.revision.widen();
        self.persist().await
    }

    async fn queue_known(&self) -> Result<(), String> {
        let _writing = self.writing.lock().await;
        {
            let mut kept = self.inner.lock().unwrap();
            kept.queue_known = true;
            if kept.loaded && kept.accept_restored() {
                kept.hold();
                self.revision.bump();
            }
        }
        self.revision.widen();
        self.persist().await
    }

    async fn load(&self) -> Result<(), String> {
        self.load_now().await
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
        store.queue("txn1", "!a:x", "$1").await.unwrap();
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
        store.queue("txn2", "!b:x", "$2").await.unwrap();
        store.dropped("txn2").await.unwrap();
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

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("dirac-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    /// A redaction of this account's waiting for its answer outlasts the
    /// run: at the next start, one the send queue still holds waits on, and
    /// one it no longer holds was sent, or may have been, and is a target.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_own_redaction_waiting_outlasts_the_run() {
        let dir = temp_dir("targets-queued");
        let client = super::super::tests::stored_client(&dir.join("state")).await;
        let first = MemoryTargets::stored(Arc::new(Revision::new()), client.clone());
        first.load().await.unwrap();
        first.queue_known().await.unwrap();
        first.queue("txn-gone", "!a:x", "$1").await.unwrap();
        first.queue("txn-still", "!b:x", "$2").await.unwrap();
        drop(first);

        let second = MemoryTargets::stored(Arc::new(Revision::new()), client);
        second.load().await.unwrap();
        assert!(second.pending_rooms().is_none());
        second.queue("txn-still", "!b:x", "$2").await.unwrap();
        second.queue_known().await.unwrap();
        assert_eq!(
            second.pending_rooms().unwrap(),
            HashSet::from(["!a:x".to_owned(), "!b:x".to_owned()])
        );
        let read = second.read(10).await.unwrap();
        assert_eq!(read.len(), 1);
        assert_eq!(
            (read[0].room_id.as_str(), &read[0].what),
            ("!a:x", &What::Event("$1".to_owned()))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A target written before the record of the places in use could say
    /// so is read at the next start all the same.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn a_target_written_before_its_place_was_recorded_is_kept() {
        let dir = temp_dir("targets-past-next");
        let client = super::super::tests::stored_client(&dir.join("state")).await;
        let first = MemoryTargets::stored(Arc::new(Revision::new()), client.clone());
        first.load().await.unwrap();
        first.queue_known().await.unwrap();
        first.record("!a:x", &ids(&["$1"])).await.unwrap();
        first.record("!b:x", &ids(&["$2"])).await.unwrap();
        drop(first);
        // As if the app stopped between the second target and the record.
        let store = client.state_store();
        let mut places: serde_json::Value =
            serde_json::from_slice(&store.get_custom_value(META).await.unwrap().unwrap()).unwrap();
        let next = places["next"].as_u64().unwrap();
        places["next"] = serde_json::json!(next - 1);
        store
            .set_custom_value(META, serde_json::to_vec(&places).unwrap())
            .await
            .unwrap();

        let second = MemoryTargets::stored(Arc::new(Revision::new()), client);
        second.load().await.unwrap();
        second.queue_known().await.unwrap();
        assert_eq!(
            second.pending_rooms().unwrap(),
            HashSet::from(["!a:x".to_owned(), "!b:x".to_owned()])
        );
        let read = second.read(10).await.unwrap();
        assert_eq!(read.len(), 2);
        // Counted after them, not over them.
        second.record("!c:x", &ids(&["$3"])).await.unwrap();
        assert_eq!(second.read(10).await.unwrap().len(), 3);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
