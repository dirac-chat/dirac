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
//! With the account's SDK client at hand the targets are the SDK's own
//! (`SdkTargets`): the state store keeps them, written where the SDK learns
//! of them, in the same transaction as what told it
//! (`matrix_sdk_base::store::redaction_targets`), and the SDK publishes
//! which rooms they withhold before it writes. What this account's send
//! queue holds waiting for an answer is kept here, as a custom value of the
//! same store (`dirac.search.queued`).

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::Mutex,
};

use matrix_sdk::{
    SendOutsideWasm, SyncOutsideWasm, async_trait,
    ruma::{OwnedEventId, OwnedRoomId},
};
use matrix_sdk_base::store::redaction_targets::{
    RedactionTarget, RedactionTargetKind, RedactionTargets, RedactionTargetsWrite,
};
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
    /// Everything in the room: its targets were too many to keep, or a
    /// record of them could not be read.
    Room,
    /// Everything in the index: a record whose room could not be read, or
    /// targets in too many rooms to keep.
    Everything,
}

/// The rooms withheld from reads.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Pending {
    pub(crate) rooms: HashSet<String>,
    /// Every room is.
    pub(crate) everything: bool,
}

impl Pending {
    pub(crate) fn contains(&self, room_id: &str) -> bool {
        self.everything || self.rooms.contains(room_id)
    }

    #[cfg(test)]
    pub(crate) fn is_empty(&self) -> bool {
        !self.everything && self.rooms.is_empty()
    }

    /// How many rooms are withheld, for the state: one for everything.
    pub(crate) fn len(&self) -> usize {
        self.rooms.len() + usize::from(self.everything)
    }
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
    /// The SDK's own count of narrowings, where its store keeps the
    /// targets: added to this one.
    sdk: std::sync::OnceLock<RedactionTargets>,
}

impl Revision {
    pub(crate) fn new() -> Self {
        Self {
            total: watch::channel(1).0,
            narrowed: std::sync::atomic::AtomicU64::new(1),
            sdk: std::sync::OnceLock::new(),
        }
    }

    /// How many times what may be shown narrowed: what replies are stamped
    /// with. A release moves only the total, which wakes the state's
    /// readers; what was read before it is still true, as nothing it showed
    /// was taken away.
    pub(crate) fn narrowings(&self) -> u64 {
        self.narrowed.load(std::sync::atomic::Ordering::SeqCst)
            + self.sdk.get().map_or(0, RedactionTargets::narrowings)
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

    /// Writes, before a page of `room_id`'s history is asked for from
    /// `token` (from its newest event without one), that it was, and how
    /// to ask for the same page again. A run that stops before the targets
    /// of its answer were recorded leaves the page lost: the next start
    /// holds the room, keeping what the index has of it, until the page
    /// was asked for again and its targets recorded (`lost_pages`). `None`
    /// where nothing outlasts the run.
    async fn begin_fetch(
        &self,
        _room_id: &str,
        _token: Option<&str>,
    ) -> Result<Option<u64>, String> {
        Ok(None)
    }

    /// The pages of history a run that stopped left lost, each holding
    /// its room until it is `recovered`.
    async fn lost_pages(&self) -> Result<Vec<LostPage>, String> {
        Ok(Vec::new())
    }

    /// The lost page `seq` of `room_id` was asked for again, and says that
    /// `event_ids` were redacted: written in its place, in one write, which
    /// lets its room go once nothing else holds it. `None` where the page
    /// cannot be had again: the room is invalidated in its place.
    async fn recovered(
        &self,
        _seq: u64,
        _room_id: &str,
        _event_ids: Option<Vec<String>>,
    ) -> Result<(), String> {
        Ok(())
    }

    /// Where the walk that finds the lost page `seq` again got to
    /// (`Rescan`), as an earlier run kept it; `None` where none was kept.
    async fn rescan(&self, _seq: u64) -> Result<Option<Rescan>, String> {
        Ok(None)
    }

    /// Keeps where the walk that finds the lost page `seq` again got to,
    /// or, with `None`, that it is done with.
    async fn set_rescan(&self, _seq: u64, _rescan: Option<&Rescan>) -> Result<(), String> {
        Ok(())
    }

    /// Records the targets the fetch begun as `intent` brought, then lets
    /// go of the intent.
    async fn finish_fetch(
        &self,
        _intent: Option<u64>,
        room_id: &str,
        event_ids: Vec<String>,
    ) -> Result<(), String> {
        self.record_many(&[(room_id.to_owned(), event_ids)]).await
    }

    /// Whether the SDK writes a sync's targets itself, with the sync: the
    /// live feed then records none of its own. Recorded again once the index
    /// applied them, they would withhold their rooms a second time.
    fn sync_kept(&self) -> bool {
        false
    }

    /// Records that `event_ids` of `room_id` were redacted.
    #[cfg(test)]
    async fn record(&self, room_id: &str, event_ids: &[String]) -> Result<(), String> {
        self.record_many(&[(room_id.to_owned(), event_ids.to_vec())])
            .await
    }

    /// The first `limit` targets not acknowledged, in order.
    async fn read(&self, limit: usize) -> Result<Vec<Target>, String>;

    /// The index applied every target up to `seq`. The SDK's store applies
    /// them to the event cache first, which keeps them too.
    async fn acknowledge(&self, seq: u64) -> Result<(), String>;

    /// The index applied these targets, each an event of a room: a
    /// redaction of this account's waiting for its answer that redacts one
    /// of them waits no more, as its sync brought it (its answer was lost)
    /// and the index deleted the event for good. Its room is released once
    /// nothing else of it is pending. Called before the targets are
    /// acknowledged, and again if they are applied again: the release is
    /// written down (see [`RELEASED`]), so that the send queue telling of
    /// the same redaction again, now or at a later start, withholds nothing.
    async fn applied(&self, events: &[(String, String)]) -> Result<(), String>;

    /// The rooms withheld: those with targets not acknowledged, and those
    /// with a redaction of this account's waiting for its answer. `None`
    /// until the store said which: until then nothing is read.
    fn pending_rooms(&self) -> Option<Pending>;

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

    /// Updates of the send queue were missed: as at the start, the
    /// redactions it holds are not known until it was read again
    /// (`queue_known`), and no room is known to be readable meanwhile.
    fn queue_unknown(&self) {}
}

/// A page of history a run that stopped asked for and never recorded the
/// targets of (`TargetStore::lost_pages`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LostPage {
    /// The intent's place in the SDK's table.
    pub(crate) seq: u64,
    pub(crate) room_id: String,
    /// Where the page started; `None` for a room's newest event, as of
    /// `at`.
    pub(crate) token: Option<String>,
    /// When it was asked for, in milliseconds since the epoch.
    pub(crate) at: u64,
    /// For a fetch of the SDK's, not a page of the index's own: its `GET`
    /// request's path and query (`FetchReplay`), empty where it is not
    /// known.
    pub(crate) path: Option<String>,
}

/// A walk from a room's newest event that stands for a lost page that
/// cannot be asked for again as it was: one asked for from the room's
/// newest event, which has moved since, or one whose token the homeserver
/// refuses. It reads the room's history (or the lost fetch's own list,
/// `endpoint`) back from its newest event, each page's targets recorded as
/// it goes, until it is past `need` events sent before `before`, or at the
/// first. Kept with the page's
/// intent (`TargetStore::set_rescan`), so that a stop goes on from where it
/// got to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Rescan {
    /// The lost page it stands for: its room, where it started, and the
    /// request of a fetch of the SDK's (`LostPage::path`).
    pub(crate) room_id: String,
    pub(crate) token: Option<String>,
    #[serde(default)]
    pub(crate) origin: Option<String>,
    /// The `GET` request whose pages it reads, from its newest one on:
    /// the lost fetch's own, where that pages back from the newest event
    /// itself; `None` for the room's history (`/messages`).
    #[serde(default)]
    pub(crate) endpoint: Option<String>,
    /// Where the walk goes on; `None` at the room's newest event.
    pub(crate) from: Option<String>,
    /// In milliseconds since the epoch.
    pub(crate) before: u64,
    pub(crate) need: u32,
    /// How many events sent before `before` it went past.
    pub(crate) seen: u32,
}

impl Rescan {
    /// Whether it goes through the room's whole history.
    pub(super) fn is_whole(&self) -> bool {
        self.endpoint.is_none() && self.need == u32::MAX
    }
}

/// Where the walk standing for a lost page is kept (`Rescan`).
fn rescan_key(seq: u64) -> Vec<u8> {
    format!("dirac.search.rescan.{seq}").into_bytes()
}

/// How a page of history is asked for again (`SdkTargets::begin_fetch`),
/// as the SDK keeps it with the page's intent.
#[derive(Serialize, Deserialize)]
struct Replay {
    from: Option<String>,
    at: u64,
}

/// What a page of history's intent is called in the SDK's table.
const HISTORY: &str = "search history";

/// Where an earlier version kept its targets, in the state store: read
/// once, moved into the SDK's table, and deleted.
const META: &[u8] = b"dirac.search.targets";

/// The redactions of this account's waiting for their answer.
const QUEUED: &[u8] = b"dirac.search.queued";

/// The events of this account's redactions the index applied while they
/// waited for their answer ([`TargetStore::applied`]), the newest last: the
/// send queue may still hold such a redaction, and tell of it again, but
/// it withholds nothing any more.
const RELEASED: &[u8] = b"dirac.search.released";

/// How many released events are kept, the oldest dropped first: enough for
/// every redaction a send queue holds at once.
const RELEASED_CAP: usize = 1000;

/// Adds `event` to `released`, once, the oldest dropped past the cap.
fn release_into(released: &mut Vec<(String, String)>, event: &(String, String)) {
    if !released.contains(event) {
        released.push(event.clone());
    }
    if released.len() > RELEASED_CAP {
        let over = released.len() - RELEASED_CAP;
        released.drain(..over);
    }
}

fn place(seq: u64) -> Vec<u8> {
    format!("dirac.search.target.{seq}").into_bytes()
}

/// What `META` holds: the store's name, and the places an earlier version
/// used, from `first` up to at least `next`.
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

/// Targets counted in memory, for this run only: where there is no SDK
/// store (`SearchIndex::with_transport` without a client), and in tests.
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
    released: Vec<(String, String)>,
}

impl Kept {
    fn insert(&mut self, room_id: &str, what: What) -> bool {
        let key = (room_id.to_owned(), what.clone());
        if self.places.contains_key(&key) {
            return false;
        }
        self.next += 1;
        let seq = self.next;
        // A redaction of this account's waiting for its answer is a target
        // now: it waits no more.
        if let What::Event(event_id) = &what {
            self.queued
                .retain(|_, (room, event)| !(room == room_id && event == event_id));
        }
        self.entries.insert(seq, (room_id.to_owned(), what));
        self.places.insert(key, seq);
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

    /// The redaction waiting as `key` is a target. Whether one was added.
    fn accept(&mut self, key: &str) -> bool {
        let Some((room_id, event_id)) = self.queued.remove(key) else {
            return false;
        };
        let applied = self.released.contains(&(room_id.clone(), event_id.clone()));
        !applied && !event_id.is_empty() && self.insert(&room_id, What::Event(event_id))
    }

    /// Past [`CAP`], the room with the most targets has them replaced by
    /// one invalidation, placed after everything there is: an older
    /// acknowledgment cannot take it.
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
            source: format!("memory-{:016x}", rand_u64()),
            inner: Mutex::new(Kept::default()),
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

    async fn record_many(&self, batch: &[(String, Vec<String>)]) -> Result<(), String> {
        let mut kept = self.inner.lock().unwrap();
        let mut added = false;
        for (room_id, event_ids) in batch {
            for event_id in event_ids {
                added |= kept.insert(room_id, What::Event(event_id.clone()));
            }
        }
        kept.hold();
        if added {
            self.revision.bump();
        }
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

    async fn applied(&self, events: &[(String, String)]) -> Result<(), String> {
        let mut kept = self.inner.lock().unwrap();
        let gone: Vec<(String, String)> = kept
            .queued
            .values()
            .filter(|entry| events.contains(entry))
            .cloned()
            .collect();
        for event in &gone {
            release_into(&mut kept.released, event);
        }
        kept.queued.retain(|_, entry| !gone.contains(entry));
        if !gone.is_empty() {
            self.revision.widen();
        }
        Ok(())
    }

    fn pending_rooms(&self) -> Option<Pending> {
        let kept = self.inner.lock().unwrap();
        let mut rooms: HashSet<String> = kept.counts.keys().cloned().collect();
        rooms.extend(kept.queued.values().map(|(room_id, _)| room_id.clone()));
        let everything = rooms.remove("");
        Some(Pending { rooms, everything })
    }

    async fn queue(&self, key: &str, room_id: &str, event_id: &str) -> Result<(), String> {
        let mut kept = self.inner.lock().unwrap();
        // Applied already: it withholds nothing.
        if kept
            .released
            .contains(&(room_id.to_owned(), event_id.to_owned()))
        {
            return Ok(());
        }
        let fresh = kept
            .queued
            .insert(key.to_owned(), (room_id.to_owned(), event_id.to_owned()))
            .is_none();
        if fresh {
            self.revision.bump();
        }
        Ok(())
    }

    async fn accepted(&self, key: &str) -> Result<(), String> {
        let mut kept = self.inner.lock().unwrap();
        // Counted before it stops waiting: the room stays withheld through
        // the handoff.
        if kept.accept(key) {
            kept.hold();
            self.revision.bump();
        } else {
            self.revision.widen();
        }
        Ok(())
    }

    async fn dropped(&self, key: &str) -> Result<(), String> {
        if self.inner.lock().unwrap().queued.remove(key).is_some() {
            self.revision.widen();
        }
        Ok(())
    }

    async fn queue_known(&self) -> Result<(), String> {
        self.revision.widen();
        Ok(())
    }

    async fn load(&self) -> Result<(), String> {
        Ok(())
    }
}

/// Applies `targets` to the account's event cache
/// (`EventCache::apply_known_redactions`): the copies it holds of the events
/// are redacted, and those of which it holds none are kept as deleted. A
/// whole room's invalidation forgets what the cache holds of the room, and
/// one of everything all of it: the cache fetches it again from the
/// homeserver, which sends deleted events redacted.
async fn project_into_event_cache<'a>(
    client: &matrix_sdk::Client,
    targets: impl Iterator<Item = &'a RedactionTarget>,
) -> Result<(), String> {
    let mut events: BTreeMap<&matrix_sdk::ruma::RoomId, Vec<OwnedEventId>> = BTreeMap::new();
    let mut rooms = std::collections::BTreeSet::new();
    let mut everything = false;
    for target in targets {
        match (&target.kind, target.room_id.as_deref()) {
            (RedactionTargetKind::Event(event_id), Some(room_id)) => {
                events.entry(room_id).or_default().push(event_id.clone());
            }
            (RedactionTargetKind::Room, Some(room_id)) => {
                rooms.insert(room_id);
            }
            _ => everything = true,
        }
    }
    // Without an event cache nothing holds a copy to redact.
    let Some(cache) = client.event_cache() else {
        return Ok(());
    };
    if everything {
        return cache.clear_all_rooms().await.map_err(|e| e.to_string());
    }
    for (room_id, event_ids) in events {
        cache
            .apply_known_redactions(room_id, &event_ids)
            .await
            .map_err(|e| e.to_string())?;
    }
    for room_id in rooms {
        cache
            .forget_room(room_id)
            .await
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The targets of the account's SDK state store
/// (`matrix_sdk_base::store::redaction_targets`), and this account's
/// redactions waiting for their answer.
pub(crate) struct SdkTargets {
    revision: std::sync::Arc<Revision>,
    client: matrix_sdk::Client,
    sdk: RedactionTargets,
    source: Mutex<String>,
    waiting: Mutex<Waiting>,
    /// The targets read and not acknowledged yet, by place.
    read: Mutex<BTreeMap<u64, RedactionTarget>>,
    /// Writes of `QUEUED` one at a time, in the order of the changes.
    writing: tokio::sync::Mutex<()>,
    /// The deletions of events this run applied to the index (which keeps
    /// them, and never takes such an event in again): a page read again
    /// that says the same is not recorded again, so what is shown is not
    /// withheld anew for nothing. At most [`APPLIED_KEPT`]; past that it
    /// starts over, which only records some again.
    applied: Mutex<HashSet<(OwnedRoomId, OwnedEventId)>>,
}

/// How many applied deletions [`SdkTargets`] remembers.
const APPLIED_KEPT: usize = 50_000;

#[derive(Default)]
struct Waiting {
    /// This account's redactions waiting for their answer, by key: room,
    /// and what they redact ("" while it is not known).
    queued: HashMap<String, (String, String)>,
    /// Waiting in an earlier run, and not told again by the send queue.
    restored: HashSet<String>,
    /// The targets kept were read, and the send queue's told.
    loaded: bool,
    queue_known: bool,
    /// What an earlier run wrote down as waiting was read into `queued`
    /// and `restored`: nothing writes `QUEUED` before.
    merged: bool,
    /// See [`RELEASED`]; read with `queued`.
    released: Vec<(String, String)>,
}

impl SdkTargets {
    /// Nothing is readable until [`TargetStore::load`] read what is kept
    /// and the send queue's redactions were told.
    pub(crate) fn new(revision: std::sync::Arc<Revision>, client: matrix_sdk::Client) -> Self {
        let sdk = client.redaction_targets();
        let _ = revision.sdk.set(sdk.clone());
        // What the SDK withholds or releases wakes the readers of the state
        // and the drainer. The revision holds the SDK's targets, whose
        // sender keeps this going: held weakly, the account's end ends it,
        // and lets the client's stores close.
        let mut changes = sdk.subscribe();
        let woken = std::sync::Arc::downgrade(&revision);
        matrix_sdk::executor::spawn(async move {
            while changes.changed().await.is_ok() {
                let Some(revision) = woken.upgrade() else {
                    return;
                };
                revision.widen();
            }
        });
        Self {
            revision,
            client,
            sdk,
            source: Mutex::new(String::new()),
            waiting: Mutex::default(),
            read: Mutex::default(),
            writing: tokio::sync::Mutex::new(()),
            applied: Mutex::default(),
        }
    }

    /// Takes `writing`, once what an earlier run wrote down as waiting was
    /// merged: a write of this run's must not replace it unread, whichever
    /// comes first at a start, the send queue's account or the load.
    async fn write_lock(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        let writing = self.writing.lock().await;
        if self.waiting.lock().unwrap().merged {
            return Ok(writing);
        }
        let kept: HashMap<String, (String, String)> = match self
            .client
            .state_store()
            .get_custom_value(QUEUED)
            .await
            .map_err(|e| e.to_string())?
        {
            Some(bytes) => match crate::util::from_json_slice(&bytes) {
                Ok(kept) => kept,
                Err(error) => {
                    // The rooms are inside what cannot be read: everything
                    // waits until the index is rebuilt.
                    tracing::error!(%error, "the redactions waiting for their answer cannot be read");
                    self.sdk
                        .record(RedactionTargetsWrite {
                            everything: true,
                            ..Default::default()
                        })
                        .await
                        .map_err(|e| e.to_string())?;
                    HashMap::new()
                }
            },
            None => HashMap::new(),
        };
        // Unreadable, it is as if empty: what it named is withheld again
        // until the index applies it again, which only costs time.
        let released: Vec<(String, String)> = match self
            .client
            .state_store()
            .get_custom_value(RELEASED)
            .await
            .map_err(|e| e.to_string())?
        {
            Some(bytes) => crate::util::from_json_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(%error, "the redactions the search index released cannot be read");
                Vec::new()
            }),
            None => Vec::new(),
        };
        let mut waiting = self.waiting.lock().unwrap();
        for event in &released {
            release_into(&mut waiting.released, event);
        }
        for (key, entry) in kept {
            // Released before the run stopped, ahead of its removal here.
            if waiting.released.contains(&entry) {
                continue;
            }
            if !waiting.queued.contains_key(&key) {
                waiting.queued.insert(key.clone(), entry);
                waiting.restored.insert(key);
            }
        }
        let held = waiting.released.clone();
        waiting.queued.retain(|_, entry| !held.contains(entry));
        waiting.merged = true;
        drop(waiting);
        Ok(writing)
    }

    /// Writes what waits for its answer. Called under `writing`.
    async fn persist_queued(&self) -> Result<(), String> {
        let queued = serde_json::to_vec(&self.waiting.lock().unwrap().queued).unwrap();
        self.client
            .state_store()
            .set_custom_value(QUEUED, queued)
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// Writes what the index released. Called under `writing`.
    async fn persist_released(&self, released: &[(String, String)]) -> Result<(), String> {
        self.client
            .state_store()
            .set_custom_value(RELEASED, serde_json::to_vec(released).unwrap())
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// The target of the redaction queued as `key`, written to the SDK's
    /// table before it stops waiting. Called under `writing`. One whose
    /// event the index applied already ([`RELEASED`]) only stops waiting.
    async fn accept_now(&self, key: &str) -> Result<bool, String> {
        let Some((room_id, event_id)) = self.waiting.lock().unwrap().queued.get(key).cloned()
        else {
            return Ok(false);
        };
        let applied = self
            .waiting
            .lock()
            .unwrap()
            .released
            .contains(&(room_id.clone(), event_id.clone()));
        if !applied
            && let (Ok(room_id), Ok(event_id)) = (
                OwnedRoomId::try_from(room_id.as_str()),
                OwnedEventId::try_from(event_id.as_str()),
            )
        {
            let mut write = RedactionTargetsWrite::default();
            write.events.entry(room_id).or_default().insert(event_id);
            self.sdk.record(write).await.map_err(|e| e.to_string())?;
        }
        {
            let mut waiting = self.waiting.lock().unwrap();
            waiting.queued.remove(key);
            waiting.restored.remove(key);
        }
        Ok(true)
    }

    /// Moves what an earlier version kept as custom values into the SDK's
    /// table, in one transaction, and only then deletes them. A record that
    /// cannot be read names no room: everything is invalidated.
    async fn import_old(&self) -> Result<(), String> {
        let store = self.client.state_store();
        let places = match store
            .get_custom_value(META)
            .await
            .map_err(|e| e.to_string())?
        {
            Some(bytes) => match crate::util::from_json_slice::<Places>(&bytes) {
                Ok(places) => places,
                Err(error) => {
                    tracing::error!(%error, "the record of the search index's redactions cannot be read: the index is rebuilt");
                    let places = Places {
                        source: format!("state-{:016x}", rand_u64()),
                        first: 1,
                        next: 1,
                    };
                    self.sdk
                        .record(RedactionTargetsWrite {
                            everything: true,
                            ..Default::default()
                        })
                        .await
                        .map_err(|e| e.to_string())?;
                    places
                }
            },
            None => Places {
                source: format!("state-{:016x}", rand_u64()),
                first: 1,
                next: 1,
            },
        };
        let mut write = RedactionTargetsWrite::default();
        let mut found = Vec::new();
        let mut seq = places.first;
        loop {
            let value = store
                .get_custom_value(&place(seq))
                .await
                .map_err(|e| e.to_string())?;
            match value {
                Some(bytes) => {
                    found.push(seq);
                    match crate::util::from_json_slice::<Kept1>(&bytes) {
                        Ok(Kept1 { room_id, what }) => match (OwnedRoomId::try_from(room_id), what)
                        {
                            (Ok(room_id), What::Event(event_id)) => {
                                match OwnedEventId::try_from(event_id) {
                                    Ok(event_id) => {
                                        write.events.entry(room_id).or_default().insert(event_id);
                                    }
                                    // Its room is known: all of it is.
                                    Err(_) => {
                                        write.rooms.insert(room_id);
                                    }
                                }
                            }
                            (Ok(room_id), What::Room) => {
                                write.rooms.insert(room_id);
                            }
                            _ => write.everything = true,
                        },
                        Err(error) => {
                            tracing::error!(%error, seq, "a redaction waiting for the search index cannot be read: the index is rebuilt");
                            write.everything = true;
                        }
                    }
                }
                None if seq >= places.next => break,
                None => {}
            }
            seq += 1;
        }
        self.sdk.record(write).await.map_err(|e| e.to_string())?;
        // Moved: what the old places held is in the SDK's table now.
        let next = seq.max(places.next);
        store
            .set_custom_value(
                META,
                serde_json::to_vec(&Places {
                    source: places.source.clone(),
                    first: next,
                    next,
                })
                .unwrap(),
            )
            .await
            .map_err(|e| e.to_string())?;
        for seq in found {
            if let Err(error) = store.remove_custom_value(&place(seq)).await {
                tracing::debug!(%error, seq, "could not delete a moved redaction's old record");
            }
        }
        // The SDK's table numbers its targets from 1 again: under the old
        // name, a number the index already applied for a room in the old
        // places would pass a new one of the table's as applied.
        *self.source.lock().unwrap() = format!("{}/sdk", places.source);
        Ok(())
    }
}

#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
impl TargetStore for SdkTargets {
    fn source(&self) -> String {
        self.source.lock().unwrap().clone()
    }

    fn sync_kept(&self) -> bool {
        true
    }

    async fn begin_fetch(&self, room_id: &str, token: Option<&str>) -> Result<Option<u64>, String> {
        let room_id = OwnedRoomId::try_from(room_id).map_err(|e| e.to_string())?;
        let replay = serde_json::to_string(&Replay {
            from: token.map(str::to_owned),
            at: u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().get()),
        })
        .map_err(|e| e.to_string())?;
        let intent = self
            .sdk
            .begin_replayable(&room_id, HISTORY, replay)
            .await
            .map_err(|e| e.to_string())?;
        Ok(Some(intent))
    }

    async fn lost_pages(&self) -> Result<Vec<LostPage>, String> {
        use matrix_sdk_base::store::redaction_targets::FetchReplay;
        let lost = self.sdk.lost().await.map_err(|e| e.to_string())?;
        Ok(lost
            .into_iter()
            .map(|lost| {
                if lost.operation == HISTORY {
                    // One that cannot be read is asked for from the newest
                    // event, as of now, as far back as it takes.
                    let replay = serde_json::from_str::<Replay>(&lost.replay)
                        .unwrap_or(Replay { from: None, at: 0 });
                    LostPage {
                        seq: lost.seq,
                        room_id: lost.room_id.to_string(),
                        token: replay.from,
                        at: replay.at,
                        path: None,
                    }
                } else {
                    // One that cannot be read stands for nothing known:
                    // the room's whole history is read again.
                    let replay =
                        serde_json::from_str::<FetchReplay>(&lost.replay).unwrap_or(FetchReplay {
                            path: String::new(),
                            at: 0,
                        });
                    LostPage {
                        seq: lost.seq,
                        room_id: lost.room_id.to_string(),
                        token: None,
                        at: replay.at,
                        path: Some(replay.path),
                    }
                }
            })
            .collect())
    }

    async fn recovered(
        &self,
        seq: u64,
        room_id: &str,
        event_ids: Option<Vec<String>>,
    ) -> Result<(), String> {
        let room_id = OwnedRoomId::try_from(room_id).map_err(|e| e.to_string())?;
        let mut targets = std::collections::BTreeSet::new();
        let mut whole = event_ids.is_none();
        for event_id in event_ids.into_iter().flatten() {
            match OwnedEventId::try_from(event_id.as_str()) {
                Ok(event_id) => {
                    targets.insert(event_id);
                }
                Err(_) => whole = true,
            }
        }
        // What cannot be named one by one is named by its room.
        let mut write = RedactionTargetsWrite {
            retire: Some(seq),
            ..Default::default()
        };
        if whole {
            write.rooms.insert(room_id.clone());
        } else if !targets.is_empty() {
            write.events.insert(room_id, targets);
        }
        let _writing = Box::pin(self.write_lock()).await?;
        self.sdk.record(write).await.map_err(|e| e.to_string())
    }

    async fn rescan(&self, seq: u64) -> Result<Option<Rescan>, String> {
        let kept = self
            .client
            .state_store()
            .get_custom_value(&rescan_key(seq))
            .await
            .map_err(|e| e.to_string())?;
        // One that cannot be read starts again from the newest event.
        Ok(kept.and_then(|bytes| crate::util::from_json_slice(&bytes).ok()))
    }

    async fn set_rescan(&self, seq: u64, rescan: Option<&Rescan>) -> Result<(), String> {
        let store = self.client.state_store();
        match rescan {
            Some(rescan) => store
                .set_custom_value(&rescan_key(seq), serde_json::to_vec(rescan).unwrap())
                .await
                .map(|_| ()),
            None => store
                .remove_custom_value(&rescan_key(seq))
                .await
                .map(|_| ()),
        }
        .map_err(|e| e.to_string())
    }

    async fn finish_fetch(
        &self,
        intent: Option<u64>,
        room_id: &str,
        event_ids: Vec<String>,
    ) -> Result<(), String> {
        // Recorded first: a stop in between leaves the intent, which the
        // next start drops, and the targets, which it applies.
        self.record_many(&[(room_id.to_owned(), event_ids)]).await?;
        if let Some(intent) = intent {
            let room_id = OwnedRoomId::try_from(room_id).map_err(|e| e.to_string())?;
            self.sdk
                .finish(intent, &room_id, Default::default())
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    async fn record_many(&self, batch: &[(String, Vec<String>)]) -> Result<(), String> {
        let mut write = RedactionTargetsWrite::default();
        // What cannot be named one by one is named by what holds it.
        for (room_id, event_ids) in batch {
            let Ok(room_id) = OwnedRoomId::try_from(room_id.as_str()) else {
                write.everything = true;
                continue;
            };
            for event_id in event_ids {
                match OwnedEventId::try_from(event_id.as_str()) {
                    Ok(event_id) => {
                        if self
                            .applied
                            .lock()
                            .unwrap()
                            .contains(&(room_id.clone(), event_id.clone()))
                        {
                            continue;
                        }
                        write
                            .events
                            .entry(room_id.clone())
                            .or_default()
                            .insert(event_id);
                    }
                    Err(_) => {
                        write.rooms.insert(room_id.clone());
                    }
                }
            }
        }
        let _writing = Box::pin(self.write_lock()).await?;
        self.sdk.record(write).await.map_err(|e| e.to_string())?;
        // A redaction of this account's waiting for its answer is a target
        // now, written down: it waits no more.
        let released = {
            let mut waiting = self.waiting.lock().unwrap();
            let before = waiting.queued.len();
            waiting.queued.retain(|_, (room, event)| {
                !batch
                    .iter()
                    .any(|(room_id, event_ids)| room == room_id && event_ids.contains(event))
            });
            waiting.queued.len() != before
        };
        if released {
            self.revision.widen();
            self.persist_queued().await?;
        }
        Ok(())
    }

    async fn read(&self, limit: usize) -> Result<Vec<Target>, String> {
        let targets = self.sdk.read(limit).await.map_err(|e| e.to_string())?;
        self.read
            .lock()
            .unwrap()
            .extend(targets.iter().map(|target| (target.seq, target.clone())));
        Ok(targets
            .into_iter()
            .map(|target| Target {
                seq: target.seq,
                room_id: target
                    .room_id
                    .map(|room_id| room_id.to_string())
                    .unwrap_or_default(),
                what: match target.kind {
                    RedactionTargetKind::Event(event_id) => What::Event(event_id.to_string()),
                    RedactionTargetKind::Room => What::Room,
                    RedactionTargetKind::Everything => What::Everything,
                },
            })
            .collect())
    }

    async fn acknowledge(&self, seq: u64) -> Result<(), String> {
        let done: BTreeMap<u64, RedactionTarget> = {
            let mut read = self.read.lock().unwrap();
            let rest = read.split_off(&(seq + 1));
            std::mem::replace(&mut *read, rest)
        };
        if done.is_empty() {
            return Ok(());
        }
        // The event cache keeps what it holds of these events too: they are
        // redacted there before the journal forgets them, and so are no
        // more shown or brought back once the search index applied them.
        let applied = match project_into_event_cache(&self.client, done.values()).await {
            Ok(()) => self
                .sdk
                .acknowledge(done.keys().copied().collect())
                .await
                .map_err(|e| e.to_string()),
            Err(error) => Err(error),
        };
        if let Err(error) = applied {
            self.read.lock().unwrap().extend(done);
            return Err(error);
        }
        {
            let mut kept = self.applied.lock().unwrap();
            for target in done.values() {
                if let (Some(room_id), RedactionTargetKind::Event(event_id)) =
                    (&target.room_id, &target.kind)
                {
                    if kept.len() >= APPLIED_KEPT {
                        kept.clear();
                    }
                    kept.insert((room_id.clone(), event_id.clone()));
                }
            }
        }
        self.revision.widen();
        Ok(())
    }

    async fn applied(&self, events: &[(String, String)]) -> Result<(), String> {
        let _writing = Box::pin(self.write_lock()).await?;
        let (gone, released) = {
            let waiting = self.waiting.lock().unwrap();
            let gone: Vec<(String, (String, String))> = waiting
                .queued
                .iter()
                .filter(|(_, entry)| events.contains(entry))
                .map(|(key, entry)| (key.clone(), entry.clone()))
                .collect();
            let mut released = waiting.released.clone();
            for (_, event) in &gone {
                release_into(&mut released, event);
            }
            (gone, released)
        };
        if gone.is_empty() {
            return Ok(());
        }
        // The release first: a stop before the queue is written leaves an
        // entry that the next start drops as released.
        self.persist_released(&released).await?;
        {
            let mut waiting = self.waiting.lock().unwrap();
            waiting.released = released;
            for (key, _) in &gone {
                waiting.queued.remove(key);
                waiting.restored.remove(key);
            }
        }
        self.revision.widen();
        self.persist_queued().await
    }

    fn pending_rooms(&self) -> Option<Pending> {
        let waiting = self.waiting.lock().unwrap();
        if !waiting.loaded || !waiting.queue_known {
            return None;
        }
        let sdk = self.sdk.pending()?;
        let mut rooms: HashSet<String> = sdk.rooms.iter().map(|room| room.to_string()).collect();
        rooms.extend(waiting.queued.values().map(|(room_id, _)| room_id.clone()));
        Some(Pending {
            rooms,
            everything: sdk.everything,
        })
    }

    async fn queue(&self, key: &str, room_id: &str, event_id: &str) -> Result<(), String> {
        let _writing = Box::pin(self.write_lock()).await?;
        {
            let mut waiting = self.waiting.lock().unwrap();
            waiting.restored.remove(key);
            // The index applied its event already: it withholds nothing,
            // however often the send queue tells of it.
            if waiting
                .released
                .contains(&(room_id.to_owned(), event_id.to_owned()))
            {
                return Ok(());
            }
            let fresh = waiting
                .queued
                .insert(key.to_owned(), (room_id.to_owned(), event_id.to_owned()))
                .is_none_or(|(_, before)| before != event_id);
            if !fresh {
                return Ok(());
            }
            self.revision.bump();
        }
        self.persist_queued().await
    }

    async fn accepted(&self, key: &str) -> Result<(), String> {
        let _writing = Box::pin(self.write_lock()).await?;
        // Written as a target before it stops waiting: the room stays
        // withheld through the handoff.
        if self.accept_now(key).await? {
            self.revision.widen();
            self.persist_queued().await?;
        }
        Ok(())
    }

    async fn dropped(&self, key: &str) -> Result<(), String> {
        let _writing = Box::pin(self.write_lock()).await?;
        {
            let mut waiting = self.waiting.lock().unwrap();
            waiting.restored.remove(key);
            if waiting.queued.remove(key).is_none() {
                return Ok(());
            }
        }
        self.revision.widen();
        self.persist_queued().await
    }

    fn queue_unknown(&self) {
        self.waiting.lock().unwrap().queue_known = false;
        self.revision.bump();
    }

    async fn queue_known(&self) -> Result<(), String> {
        let _writing = Box::pin(self.write_lock()).await?;
        let restored: Vec<String> = {
            let mut waiting = self.waiting.lock().unwrap();
            waiting.queue_known = true;
            if waiting.loaded {
                waiting.restored.iter().cloned().collect()
            } else {
                Vec::new()
            }
        };
        for key in restored {
            self.accept_now(&key).await?;
        }
        self.revision.widen();
        self.persist_queued().await
    }

    async fn load(&self) -> Result<(), String> {
        let _writing = Box::pin(self.write_lock()).await?;
        if self.waiting.lock().unwrap().loaded {
            return Ok(());
        }
        self.sdk.load().await.map_err(|e| e.to_string())?;
        self.import_old().await?;
        let restored: Vec<String> = {
            let mut waiting = self.waiting.lock().unwrap();
            waiting.loaded = true;
            if waiting.queue_known {
                waiting.restored.iter().cloned().collect()
            } else {
                Vec::new()
            }
        };
        for key in restored {
            self.accept_now(&key).await?;
        }
        self.persist_queued().await?;
        self.revision.bump();
        Ok(())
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
            store.pending_rooms().unwrap().rooms,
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
        // Once for the acknowledgment, and not again for the same one.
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
            store.pending_rooms().unwrap().rooms,
            HashSet::from(["!a:x".to_owned()])
        );
        // Nothing is applied before the homeserver accepted it.
        assert!(store.read(10).await.unwrap().is_empty());
        store.accepted("txn1").await.unwrap();
        assert_eq!(
            store.pending_rooms().unwrap().rooms,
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
        let first = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        first.load().await.unwrap();
        first.queue_known().await.unwrap();
        first.queue("txn-gone", "!a:x", "$1").await.unwrap();
        first.queue("txn-still", "!b:x", "$2").await.unwrap();
        drop(first);

        let second = SdkTargets::new(Arc::new(Revision::new()), client);
        second.load().await.unwrap();
        assert!(second.pending_rooms().is_none());
        second.queue("txn-still", "!b:x", "$2").await.unwrap();
        second.queue_known().await.unwrap();
        assert_eq!(
            second.pending_rooms().unwrap().rooms,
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

    /// A redaction of this account's whose answer was lost waits until the
    /// index applied the very target it names, which the SDK wrote from
    /// the sync: then its room is released, and stays released at the next
    /// start. A target of another event leaves it waiting.
    /// A page read again that says what this run already applied (an
    /// unblock's second look at a room's history meets old deletions)
    /// withholds nothing anew: what is shown stays.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn a_deletion_applied_already_is_not_recorded_again() {
        let dir = temp_dir("targets-applied-again");
        let client = super::super::tests::stored_client(&dir.join("state")).await;
        let revision = Arc::new(Revision::new());
        let targets = SdkTargets::new(revision.clone(), client);
        targets.load().await.unwrap();
        targets.queue_known().await.unwrap();
        targets.record("!a:x", &ids(&["$1"])).await.unwrap();
        let read = targets.read(10).await.unwrap();
        targets.acknowledge(read.last().unwrap().seq).await.unwrap();
        assert!(targets.pending_rooms().unwrap().is_empty());
        let narrowed = revision.narrowings();
        targets.record("!a:x", &ids(&["$1"])).await.unwrap();
        assert_eq!(revision.narrowings(), narrowed, "withheld anew");
        assert!(targets.pending_rooms().unwrap().is_empty());
        assert!(targets.read(10).await.unwrap().is_empty());
        // Another deletion is recorded, and withholds its room.
        targets.record("!a:x", &ids(&["$1", "$2"])).await.unwrap();
        assert!(revision.narrowings() > narrowed);
        assert_eq!(targets.read(10).await.unwrap().len(), 1);
        std::fs::remove_dir_all(dir).ok();
    }

    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_own_redaction_waits_until_its_own_target_is_applied() {
        let dir = temp_dir("targets-applied");
        let client = super::super::tests::stored_client(&dir.join("state")).await;
        let targets = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        targets.load().await.unwrap();
        targets.queue_known().await.unwrap();
        targets.queue("txn", "!a:x", "$1").await.unwrap();
        let synced = |event_id: &str| {
            let mut write = RedactionTargetsWrite::default();
            write
                .events
                .entry(OwnedRoomId::try_from("!a:x").unwrap())
                .or_default()
                .insert(OwnedEventId::try_from(event_id).unwrap());
            write
        };
        let a = HashSet::from(["!a:x".to_owned()]);

        client
            .redaction_targets()
            .record(synced("$2"))
            .await
            .unwrap();
        let read = targets.read(10).await.unwrap();
        targets.acknowledge(read[0].seq).await.unwrap();
        targets
            .applied(&[("!a:x".to_owned(), "$2".to_owned())])
            .await
            .unwrap();
        assert_eq!(targets.pending_rooms().unwrap().rooms, a);
        // The same event in another room is another target.
        targets
            .applied(&[("!b:x".to_owned(), "$1".to_owned())])
            .await
            .unwrap();
        assert_eq!(targets.pending_rooms().unwrap().rooms, a);

        client
            .redaction_targets()
            .record(synced("$1"))
            .await
            .unwrap();
        let read = targets.read(10).await.unwrap();
        assert_eq!(read.len(), 1);
        // Withheld until the index applied it, by the target alone now.
        assert_eq!(targets.pending_rooms().unwrap().rooms, a);
        targets
            .applied(&[("!a:x".to_owned(), "$1".to_owned())])
            .await
            .unwrap();
        assert_eq!(targets.pending_rooms().unwrap().rooms, a);
        targets.acknowledge(read[0].seq).await.unwrap();
        assert!(targets.pending_rooms().unwrap().is_empty());
        // Once the send queue answers after all, nothing comes back.
        targets.accepted("txn").await.unwrap();
        assert!(targets.read(10).await.unwrap().is_empty());
        drop(targets);

        let again = SdkTargets::new(Arc::new(Revision::new()), client);
        again.load().await.unwrap();
        again.queue_known().await.unwrap();
        assert!(again.pending_rooms().unwrap().is_empty());
        assert!(again.read(10).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The release of a redaction whose target the index applied, in the
    /// drainer's order (released, then acknowledged), survives a stop at
    /// any point: before the acknowledgment, the target is applied again
    /// and the release changes nothing; and the send queue, which still
    /// holds the redaction whose answer was lost, telling of it again at
    /// the next start or after missed updates withholds nothing.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn a_release_survives_a_stop_and_the_queue_telling_again() {
        let dir = temp_dir("targets-released");
        let client = super::super::tests::stored_client(&dir.join("state")).await;
        let synced = || {
            let mut write = RedactionTargetsWrite::default();
            write
                .events
                .entry(OwnedRoomId::try_from("!a:x").unwrap())
                .or_default()
                .insert(OwnedEventId::try_from("$1").unwrap());
            write
        };
        let event = [("!a:x".to_owned(), "$1".to_owned())];
        let first = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        first.load().await.unwrap();
        first.queue_known().await.unwrap();
        first.queue("txn", "!a:x", "$1").await.unwrap();
        client.redaction_targets().record(synced()).await.unwrap();
        assert_eq!(first.read(10).await.unwrap().len(), 1);
        first.applied(&event).await.unwrap();
        // Stopped before the acknowledgment.
        drop(first);

        let second = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        // The send queue still holds it, and says so at the start.
        second.queue("txn", "!a:x", "$1").await.unwrap();
        second.load().await.unwrap();
        second.queue_known().await.unwrap();
        // Withheld by the target alone, which is applied again.
        let read = second.read(10).await.unwrap();
        assert_eq!(read.len(), 1);
        second.applied(&event).await.unwrap();
        second.acknowledge(read[0].seq).await.unwrap();
        assert!(second.pending_rooms().unwrap().is_empty());
        // Updates of the queue were missed, and it tells of it again.
        second.queue_unknown();
        second.queue("txn", "!a:x", "$1").await.unwrap();
        second.queue_known().await.unwrap();
        assert!(second.pending_rooms().unwrap().is_empty());
        // Its answer comes after all: nothing is applied again.
        second.accepted("txn").await.unwrap();
        assert!(second.read(10).await.unwrap().is_empty());
        drop(second);

        // A stop after the release was written and before the queue was:
        // the entry left in the queue's record is dropped at the start.
        client
            .state_store()
            .set_custom_value(QUEUED, br#"{"txn2":["!b:x","$2"]}"#.to_vec())
            .await
            .unwrap();
        client
            .state_store()
            .set_custom_value(RELEASED, br#"[["!a:x","$1"],["!b:x","$2"]]"#.to_vec())
            .await
            .unwrap();
        let third = SdkTargets::new(Arc::new(Revision::new()), client);
        third.load().await.unwrap();
        third.queue_known().await.unwrap();
        assert!(third.pending_rooms().unwrap().is_empty());
        assert!(third.read(10).await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same for the targets counted in memory.
    #[tokio::test]
    async fn a_release_in_memory_is_kept_when_the_queue_tells_again() {
        let targets = MemoryTargets::new(Arc::new(Revision::new()));
        targets.queue("txn", "!a:x", "$1").await.unwrap();
        targets
            .applied(&[("!a:x".to_owned(), "$1".to_owned())])
            .await
            .unwrap();
        assert!(targets.pending_rooms().unwrap().is_empty());
        targets.queue("txn", "!a:x", "$1").await.unwrap();
        assert!(targets.pending_rooms().unwrap().is_empty());
        targets.accepted("txn").await.unwrap();
        assert!(targets.read(10).await.unwrap().is_empty());
    }

    /// A redaction waiting at the end of a run outlasts it whichever comes
    /// first at the next start: the send queue's account of what it holds
    /// (here nothing: the homeserver took it before the run ended) or the
    /// load of what was kept. Either way it is a target.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_own_redaction_waiting_outlasts_the_run_in_either_order() {
        for queue_first in [true, false] {
            let dir = temp_dir(&format!("targets-order-{queue_first}"));
            let client = super::super::tests::stored_client(&dir.join("state")).await;
            let first = SdkTargets::new(Arc::new(Revision::new()), client.clone());
            first.load().await.unwrap();
            first.queue_known().await.unwrap();
            first.queue("txn", "!a:x", "$1").await.unwrap();
            drop(first);

            let second = SdkTargets::new(Arc::new(Revision::new()), client);
            if queue_first {
                second.queue_known().await.unwrap();
                second.load().await.unwrap();
            } else {
                second.load().await.unwrap();
                second.queue_known().await.unwrap();
            }
            assert_eq!(
                second.pending_rooms().unwrap().rooms,
                HashSet::from(["!a:x".to_owned()]),
                "queue first: {queue_first}"
            );
            let read = second.read(10).await.unwrap();
            assert_eq!(read.len(), 1, "queue first: {queue_first}");
            assert_eq!(
                (read[0].room_id.as_str(), &read[0].what),
                ("!a:x", &What::Event("$1".to_owned()))
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// What an earlier version kept as custom values is moved into the
    /// SDK's table once, under a name of the table's own, and the old
    /// records go; one that cannot be read, whose room is inside it,
    /// invalidates everything.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn an_earlier_versions_targets_move_into_the_sdk_store() {
        let dir = temp_dir("targets-moved");
        let client = super::super::tests::stored_client(&dir.join("state")).await;
        let store = client.state_store();
        let old = |room_id: &str, what: What| {
            serde_json::to_vec(&Kept1 {
                room_id: room_id.to_owned(),
                what,
            })
            .unwrap()
        };
        store
            .set_custom_value(
                META,
                serde_json::to_vec(&Places {
                    source: "state-old".to_owned(),
                    first: 1,
                    next: 3,
                })
                .unwrap(),
            )
            .await
            .unwrap();
        store
            .set_custom_value(&place(1), old("!a:x", What::Event("$1".to_owned())))
            .await
            .unwrap();
        store
            .set_custom_value(&place(2), old("!b:x", What::Room))
            .await
            .unwrap();
        // Written before the record of the places could say so.
        store
            .set_custom_value(&place(3), old("!c:x", What::Event("$3".to_owned())))
            .await
            .unwrap();
        // An event that cannot be named: its room can.
        store
            .set_custom_value(&place(4), old("!d:x", What::Event("no ID".to_owned())))
            .await
            .unwrap();

        let targets = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        targets.load().await.unwrap();
        targets.queue_known().await.unwrap();
        assert_eq!(targets.source(), "state-old/sdk");
        assert_eq!(
            targets.pending_rooms().unwrap().rooms,
            HashSet::from([
                "!a:x".to_owned(),
                "!b:x".to_owned(),
                "!c:x".to_owned(),
                "!d:x".to_owned()
            ])
        );
        let read = targets.read(10).await.unwrap();
        assert_eq!(read.len(), 4);
        assert!(
            read.iter()
                .any(|t| t.room_id == "!d:x" && t.what == What::Room)
        );
        for seq in 1..=4 {
            assert!(store.get_custom_value(&place(seq)).await.unwrap().is_none());
        }
        // The same for a redaction seen now.
        targets
            .record_many(&[("!e:x".to_owned(), vec!["no ID".to_owned()])])
            .await
            .unwrap();
        assert!(targets.pending_rooms().unwrap().rooms.contains("!e:x"));
        let read = targets.read(10).await.unwrap();
        assert!(
            read.iter()
                .any(|t| t.room_id == "!e:x" && t.what == What::Room)
        );

        // A record that cannot be read: its room is unknown.
        store
            .set_custom_value(&place(4), b"not a record".to_vec())
            .await
            .unwrap();
        store
            .set_custom_value(
                META,
                serde_json::to_vec(&Places {
                    source: "state-old".to_owned(),
                    first: 4,
                    next: 5,
                })
                .unwrap(),
            )
            .await
            .unwrap();
        let again = SdkTargets::new(Arc::new(Revision::new()), client.clone());
        // A fresh client's mirror is what reads the table at a start.
        drop(targets);
        again.load().await.unwrap();
        again.queue_known().await.unwrap();
        assert!(again.pending_rooms().unwrap().everything);
        let read = again.read(10).await.unwrap();
        assert_eq!(read.last().unwrap().what, What::Everything);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
