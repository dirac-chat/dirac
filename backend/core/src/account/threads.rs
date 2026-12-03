//! The `threads` stream: the threads of one room, keyed by the event each
//! starts at.
//!
//! The homeserver lists a room's threads, newest activity first, each root
//! with its latest reply bundled (`/threads`); the stream takes the latest
//! page of that list. On top come the threads the room's events show: what
//! the event cache holds when the stream starts, and what arrives after. For
//! a thread the event cache knows, its root and its latest reply are read
//! from there, with their edits and removals; the homeserver's list stands
//! in for what the cache does not hold.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use dirac_protocol::{
    BackendError,
    rooms::RoomParams,
    timeline::{EventSummary, RoomThread, ThreadUnread},
};
use eyeball_im::VectorDiff;
use futures_util::StreamExt;
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    event_cache::{RoomEventCache, RoomEventCacheUpdate},
    room::{IncludeRelations, ListThreadsOptions, RelationsOptions},
    ruma::{EventId, OwnedEventId, UInt, api::Direction, events::relation::RelationType},
};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::{
    Active,
    rooms::body_from_raw,
    unread::{self, Counts, Touch},
};
use crate::{
    conn::Emitter,
    error::Result,
    util::{KeyedDiffer, raw_value, room_event_cache},
};

/// How many threads the stream asks the homeserver for: one page of its
/// list, the newest.
const LISTED: u32 = 30;
/// How many of a thread's newest replies are asked for when every reply the
/// stream knows of was removed.
const REFETCHED: u32 = 20;
/// How long the first list waits for the homeserver's list of threads. On
/// desktop and Android the SDK retries a failing homeserver for minutes; the
/// list shows what the device holds instead.
const LIST_PATIENCE: std::time::Duration = std::time::Duration::from_secs(15);

/// What the stream knows of one thread besides what the event cache holds.
#[derive(Default)]
struct Known {
    /// The root, as the homeserver's list or a fetch gave it.
    root: Option<TimelineEvent>,
    /// The latest reply, as the homeserver's list bundled it with the root,
    /// or as the homeserver gave it when the replies known were removed.
    latest: Option<TimelineEvent>,
    /// The newest reply that came in while the stream ran, or that the
    /// device held when it started.
    seen: Option<TimelineEvent>,
    /// The latest reply (or the latest edit of it) by the event cache's own
    /// summary of the thread.
    pointed: Option<OwnedEventId>,
    /// The root was asked for once, whatever came of it.
    fetched: bool,
    /// The homeserver was asked for the thread's replies and had none that
    /// were not removed; asked again when a reply comes.
    emptied: bool,
    /// What the stream shows for the thread; `None` while it has no reply
    /// to show.
    shown: Option<RoomThread>,
}

/// The `m.relates_to` of an event's content, as far as threads care.
struct Relation {
    rel_type: String,
    event_id: OwnedEventId,
}

fn relation(event: &Value) -> Option<Relation> {
    let relates_to = event.pointer("/content/m.relates_to")?;
    Some(Relation {
        rel_type: relates_to.get("rel_type")?.as_str()?.to_owned(),
        event_id: EventId::parse(relates_to.get("event_id")?.as_str()?).ok()?,
    })
}

/// The thread an event is a reply in.
fn thread_of(event: &Value) -> Option<OwnedEventId> {
    relation(event)
        .filter(|relation| relation.rel_type == "m.thread")
        .map(|relation| relation.event_id)
}

/// The event a redaction removes.
fn redacts(event: &Value) -> Option<OwnedEventId> {
    if event.get("type")?.as_str()? != "m.room.redaction" {
        return None;
    }
    let id = event
        .get("redacts")
        .or_else(|| event.pointer("/content/redacts"))?
        .as_str()?;
    EventId::parse(id).ok()
}

fn removed(event: &Value) -> bool {
    event.pointer("/unsigned/redacted_because").is_some()
}

/// When the event was sent, by its own field: the SDK's timestamp of a
/// bundled reply is capped at its root's.
fn sent_at(event: &Value) -> u64 {
    event
        .get("origin_server_ts")
        .and_then(Value::as_u64)
        .unwrap_or_default()
}

fn event_id_of(event: &Value) -> Option<OwnedEventId> {
    EventId::parse(event.get("event_id")?.as_str()?).ok()
}

/// The content an edit gives the event it replaces, if it may: an edit
/// counts only from the sender of the original.
fn edited_content(original: &Value, edit: &Value) -> Option<Value> {
    if edit.get("sender") != original.get("sender") {
        return None;
    }
    let relation = relation(edit)?;
    if relation.rel_type != "m.replace" {
        return None;
    }
    edit.pointer("/content/m.new_content").cloned()
}

/// An event reduced for the list, as its latest edit reads: the newest of
/// the edits the event cache holds, else the one the homeserver bundled.
fn summary(event: &Value, edits: &[Value]) -> EventSummary {
    let mut shown = event.clone();
    if !removed(event) {
        let held = edits
            .iter()
            .filter_map(|edit| {
                let ts = edit.get("origin_server_ts").and_then(Value::as_u64)?;
                Some((ts, edited_content(event, edit)?))
            })
            .max_by_key(|(ts, _)| *ts)
            .map(|(_, content)| content);
        let bundled = || {
            event
                .pointer("/unsigned/m.relations/m.replace")
                .and_then(|edit| edited_content(event, edit))
        };
        if let Some(content) = held.or_else(bundled) {
            shown["content"] = content;
        }
    }
    EventSummary {
        event_id: event
            .get("event_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        sender: event
            .get("sender")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        sender_profile: None,
        ts: event
            .get("origin_server_ts")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        body: body_from_raw(&shown),
        local: false,
        failed: false,
    }
}

/// Decrypts again an event this device could not read when it came: its
/// key may have arrived since.
async fn readable(room: &Room, event: &mut TimelineEvent) {
    if !event.kind.is_utd() {
        return;
    }
    if let Ok(decrypted) = room
        .decrypt_event(event.raw().cast_ref_unchecked(), None)
        .await
        && !decrypted.kind.is_utd()
    {
        *event = decrypted;
    }
}

/// The edits of an event the event cache holds, as JSON.
async fn edits_of(cache: &RoomEventCache, event_id: &EventId) -> Vec<Value> {
    cache
        .find_event_relations(event_id, Some(vec![RelationType::Replacement]))
        .await
        .unwrap_or_default()
        .iter()
        .filter_map(|edit| raw_value(edit.raw()))
        .collect()
}

/// The newest of the replies the stream knows of for a thread that is not
/// removed, with when it was sent. The event cache's copy of a reply says
/// whether it was removed; a copy that can be read wins over one that
/// cannot.
async fn newest_reply(
    room: &Room,
    cache: &RoomEventCache,
    root_id: &EventId,
    known: &mut Known,
    gone: &HashSet<OwnedEventId>,
) -> Option<(u64, Value)> {
    let mut candidates = Vec::new();
    for event in [known.latest.as_mut(), known.seen.as_mut()]
        .into_iter()
        .flatten()
    {
        readable(room, event).await;
        candidates.push(event.clone());
    }
    if let Some(id) = &known.pointed
        && let Ok(Some(event)) = cache.find_event(id).await
    {
        // The summary names the latest edit of a reply when there is one.
        let target = raw_value(event.raw())
            .and_then(|json| relation(&json))
            .filter(|relation| relation.rel_type == "m.replace")
            .map(|relation| relation.event_id);
        match target {
            Some(target) => {
                if let Ok(Some(original)) = cache.find_event(&target).await {
                    candidates.push(original);
                }
            }
            None => candidates.push(event),
        }
    }
    let mut newest: Option<(u64, Value)> = None;
    for candidate in candidates {
        let Some(id) = candidate.event_id().map(ToOwned::to_owned) else {
            continue;
        };
        if gone.contains(&id) {
            continue;
        }
        let held = cache.find_event(&id).await.ok().flatten();
        let copy = match &held {
            Some(held) if !held.kind.is_utd() || candidate.kind.is_utd() => held,
            Some(held) if raw_value(held.raw()).is_some_and(|json| removed(&json)) => held,
            _ => &candidate,
        };
        let Some(json) = raw_value(copy.raw()) else {
            continue;
        };
        if removed(&json) || thread_of(&json).as_deref() != Some(root_id) {
            continue;
        }
        let ts = sent_at(&json);
        if newest.as_ref().is_none_or(|(at, _)| ts > *at) {
            newest = Some((ts, json));
        }
    }
    newest
}

/// Works out what the list shows for a thread, from the event cache and
/// what the homeserver gave.
async fn refresh(
    room: &Room,
    cache: &RoomEventCache,
    root_id: &EventId,
    known: &mut Known,
    gone: &HashSet<OwnedEventId>,
) {
    // The root: the event cache's copy, or the homeserver's.
    let mut root = cache.find_event(root_id).await.ok().flatten();
    if root.is_none() {
        if known.root.is_none() && !known.fetched {
            known.fetched = true;
            known.root = room.load_or_fetch_event(root_id, None).await.ok();
        }
        if let Some(event) = known.root.as_mut() {
            readable(room, event).await;
        }
        root = known.root.clone();
    }

    // The latest reply that is not removed, among the replies the stream
    // knows of. Only when all of them were removed are the thread's newest
    // replies asked for.
    let mut latest = newest_reply(room, cache, root_id, known, gone).await;
    if latest.is_none() && !known.emptied {
        let options = RelationsOptions {
            dir: Direction::Backward,
            limit: Some(UInt::from(REFETCHED)),
            include_relations: IncludeRelations::RelationsOfType(RelationType::Thread),
            ..Default::default()
        };
        let replies = room
            .relations(root_id.to_owned(), options)
            .await
            .map(|relations| relations.chunk)
            .unwrap_or_default();
        known.latest = replies
            .into_iter()
            .filter(|reply| {
                raw_value(reply.raw()).is_some_and(|json| {
                    !removed(&json) && event_id_of(&json).is_none_or(|id| !gone.contains(&id))
                })
            })
            .max_by_key(|reply| raw_value(reply.raw()).map(|json| sent_at(&json)));
        known.emptied = known.latest.is_none();
        latest = newest_reply(room, cache, root_id, known, gone).await;
    }
    let Some((ts, latest)) = latest else {
        known.shown = None;
        return;
    };
    let latest_edits = match latest.get("event_id").and_then(Value::as_str) {
        Some(id) => match EventId::parse(id) {
            Ok(id) => edits_of(cache, &id).await,
            Err(_) => Vec::new(),
        },
        None => Vec::new(),
    };
    let root = match root.as_ref().and_then(|event| raw_value(event.raw())) {
        Some(json) => Some(summary(&json, &edits_of(cache, root_id).await)),
        None => None,
    };
    known.shown = Some(RoomThread {
        root_id: root_id.to_string(),
        root,
        latest: summary(&latest, &latest_edits),
        ts,
        unread: ThreadUnread::default(),
    });
}

/// The threads among the events the event cache holds in memory (those
/// replied to, and roots the homeserver sent with a summary), each with
/// replies found for it.
async fn held_threads(cache: &RoomEventCache) -> Vec<(OwnedEventId, Option<TimelineEvent>)> {
    let mut found = Vec::new();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            found.extend(replies_in(event));
            None::<()>
        })
        .await;
    found
}

/// The thread an event adds a reply to, if it is a reply, or a root the
/// homeserver bundled its latest reply with.
fn replies_in(event: &TimelineEvent) -> Option<(OwnedEventId, Option<TimelineEvent>)> {
    if let Some(json) = raw_value(event.raw())
        && let Some(root) = thread_of(&json)
    {
        return Some((root, Some(event.clone())));
    }
    if event.thread_summary().is_some_and(|s| s.num_replies > 0)
        && let Some(id) = event.event_id()
    {
        return Some((id.to_owned(), event.bundled_latest_thread_event()));
    }
    None
}

/// Takes in a reply the stream learned of: it stands for its thread if it
/// is newer than the one that does.
fn learn(known: &mut Known, reply: Option<TimelineEvent>) {
    let Some(reply) = reply else {
        return;
    };
    let at = |event: &TimelineEvent| raw_value(event.raw()).map(|json| sent_at(&json));
    let same = |event: &TimelineEvent| event.event_id() == reply.event_id();
    if known
        .seen
        .as_ref()
        .is_none_or(|seen| same(seen) || at(&reply) >= at(seen))
    {
        known.seen = Some(reply);
        known.emptied = false;
    }
}

/// What the stream shows, keyed by root, with what is unread in each
/// thread.
fn shown(
    threads: &BTreeMap<OwnedEventId, Known>,
    unread: &BTreeMap<OwnedEventId, ThreadUnread>,
) -> Vec<(String, RoomThread)> {
    threads
        .iter()
        .filter_map(|(root, known)| {
            let mut thread = known.shown.clone()?;
            thread.unread = unread.get(root).copied().unwrap_or_default();
            Some((thread.root_id.clone(), thread))
        })
        .collect()
}

/// What is unread in each thread of a room: the unread messages of the
/// room's own count that are replies in it, grouped by thread, each group
/// after the room's rules. So a thread never shows a message the room does
/// not count, and the threads together never show more than the room.
async fn thread_unread(active: &Active, room: &Room) -> BTreeMap<OwnedEventId, ThreadUnread> {
    let rules = active.rules();
    let counting = active.book.get(room, &rules).await;
    let mut by_thread: BTreeMap<OwnedEventId, Counts> = BTreeMap::new();
    for entry in counting.entries.iter() {
        if let Some(root) = &entry.root {
            let counts = by_thread.entry(root.clone()).or_default();
            counts.messages = counts.messages.saturating_add(entry.counts.messages);
            counts.notifications = counts
                .notifications
                .saturating_add(entry.counts.notifications);
            counts.mentions = counts.mentions.saturating_add(entry.counts.mentions);
        }
    }
    by_thread
        .into_iter()
        .filter_map(|(root, counts)| {
            let shown = unread::apply(
                &rules,
                room.room_id().as_str(),
                counting.kind,
                counts,
                false,
            );
            (!shown.muted).then_some((
                root,
                ThreadUnread {
                    messages: counts.messages,
                    notifications: shown.notifications,
                    mentions: shown.mentions,
                },
            ))
        })
        .collect()
}

impl Active {
    pub(super) async fn threads_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let Some((cache, _handles)) = room_event_cache(&room).await else {
            emitter.snap(&Vec::<RoomThread>::new());
            return std::future::pending().await;
        };
        // Subscribed before anything is read, so that nothing falls between.
        let (_, mut updates) = cache
            .subscribe()
            .await
            .map_err(|e| BackendError::internal(format!("following the room's events: {e}")))?;
        let room_id = room.room_id().to_owned();
        let touches = self.touches().filter_map(move |touch| {
            let mine = match touch {
                Touch::Room(id) => id == room_id,
                Touch::All => true,
            };
            async move { mine.then_some(()) }
        });
        futures_util::pin_mut!(touches);

        let mut threads: BTreeMap<OwnedEventId, Known> = BTreeMap::new();
        let options = ListThreadsOptions {
            limit: Some(LISTED.into()),
            ..Default::default()
        };
        match matrix_sdk::timeout::timeout(room.list_threads(options), LIST_PATIENCE)
            .await
            .map_err(|_| "no answer in time".to_owned())
            .and_then(|listed| listed.map_err(|error| error.to_string()))
        {
            Ok(list) => {
                for root in list.chunk {
                    let Some(id) = root.event_id().map(ToOwned::to_owned) else {
                        continue;
                    };
                    let latest = root.bundled_latest_thread_event();
                    threads.insert(
                        id,
                        Known {
                            root: Some(root),
                            latest,
                            ..Known::default()
                        },
                    );
                }
            }
            Err(error) => {
                tracing::warn!(room = %room.room_id(), %error, "could not list the room's threads");
            }
        }
        for (root, reply) in held_threads(&cache).await {
            learn(threads.entry(root).or_default(), reply);
        }
        // Replies known to be removed, also where the copy at hand is older.
        let mut gone: HashSet<OwnedEventId> = HashSet::new();
        for (root_id, known) in threads.iter_mut() {
            refresh(&room, &cache, root_id, known, &gone).await;
        }
        // What is unread, thread by thread, from the room's own count:
        // looked at again whenever the room's count may have changed.
        let unread_now = async || thread_unread(self, &room).await;
        let mut unread = unread_now().await;
        let mut differ = KeyedDiffer::new();
        let first = shown(&threads, &unread);
        differ.reset(first.clone());
        emitter.snap(&first.into_iter().map(|(_, t)| t).collect::<Vec<_>>());

        loop {
            let mut changes = Changes::default();
            // What the events change; a touch of the room (a sync, keys)
            // has the threads whose events this device could not read
            // looked at again.
            tokio::select! {
                update = updates.recv() => {
                    if !changes.take(update, &threads) {
                        return Ok(());
                    }
                }
                touch = touches.next() => {
                    let touch: Option<()> = touch;
                    if touch.is_none() {
                        return Ok(());
                    }
                    changes.dirty.extend(unreadable(&threads));
                    changes.counts = true;
                }
            }
            // Changes come in bursts; one look covers a burst.
            while let Some(update) = futures_util::FutureExt::now_or_never(updates.recv()) {
                if !changes.take(update, &threads) {
                    return Ok(());
                }
            }
            let Changes {
                mut dirty,
                all,
                removed,
                counts,
                replies,
                pointed,
            } = changes;
            gone.extend(removed);
            if all {
                dirty.extend(threads.keys().cloned());
                for (root, reply) in held_threads(&cache).await {
                    learn(threads.entry(root.clone()).or_default(), reply);
                    dirty.insert(root);
                }
            }
            for (root, reply) in replies {
                learn(threads.entry(root).or_default(), Some(reply));
            }
            for (root, latest) in pointed {
                threads.entry(root).or_default().pointed = latest;
            }
            if dirty.is_empty() && !counts {
                continue;
            }
            let dirty_was_empty = dirty.is_empty();
            for root_id in dirty {
                let known = threads.entry(root_id.clone()).or_default();
                refresh(&room, &cache, &root_id, known, &gone).await;
            }
            // A reply that came, went or became readable can change what is
            // unread before the room is touched.
            if counts || !dirty_was_empty {
                unread = unread_now().await;
            }
            let ops = differ.update(shown(&threads, &unread));
            if !ops.is_empty() {
                emitter.diff(&ops);
            }
        }
    }
}

/// What a burst of the event cache's updates changes.
#[derive(Default)]
struct Changes {
    /// The threads to look at again.
    dirty: BTreeSet<OwnedEventId>,
    /// Updates were missed: every thread is looked at again.
    all: bool,
    /// Events that were removed.
    removed: Vec<OwnedEventId>,
    /// What is unread may have changed.
    counts: bool,
    /// Replies that came, by thread.
    replies: Vec<(OwnedEventId, TimelineEvent)>,
    /// The event cache's summaries of threads: their latest reply.
    pointed: Vec<(OwnedEventId, Option<OwnedEventId>)>,
}

impl Changes {
    /// Takes one update in; false when the event cache has closed.
    fn take(
        &mut self,
        update: std::result::Result<RoomEventCacheUpdate, RecvError>,
        threads: &BTreeMap<OwnedEventId, Known>,
    ) -> bool {
        match update {
            Ok(RoomEventCacheUpdate::UpdateTimelineEvents(diffs)) => {
                for event in diffs.diffs.into_iter().flat_map(events_of) {
                    self.event(&event, threads);
                }
                true
            }
            Ok(RoomEventCacheUpdate::UpdateThreadSummary {
                thread_root,
                thread_summary,
            }) => {
                self.pointed
                    .push((thread_root.clone(), thread_summary.latest_reply));
                self.dirty.insert(thread_root);
                true
            }
            Ok(_) => true,
            Err(RecvError::Lagged(_)) => {
                self.all = true;
                true
            }
            Err(RecvError::Closed) => false,
        }
    }

    fn event(&mut self, event: &TimelineEvent, threads: &BTreeMap<OwnedEventId, Known>) {
        let Some(json) = raw_value(event.raw()) else {
            return;
        };
        if let Some((root, reply)) = replies_in(event) {
            self.dirty.insert(root.clone());
            if let Some(reply) = reply {
                self.replies.push((root, reply));
            }
        }
        let target = redacts(&json);
        if let Some(target) = &target {
            self.removed.push(target.clone());
        }
        // The event itself (decrypted or removed since), what it edits and
        // what it removes, when that is a root or a latest reply.
        let touched = event
            .event_id()
            .map(ToOwned::to_owned)
            .into_iter()
            .chain(relation(&json).map(|r| r.event_id))
            .chain(target);
        for id in touched {
            self.dirty.extend(owner(threads, &id));
        }
    }
}

/// The events a change to the event cache's list brings or replaces.
fn events_of(diff: VectorDiff<TimelineEvent>) -> Vec<TimelineEvent> {
    match diff {
        VectorDiff::Append { values } | VectorDiff::Reset { values } => {
            values.into_iter().collect()
        }
        VectorDiff::PushBack { value }
        | VectorDiff::PushFront { value }
        | VectorDiff::Insert { value, .. }
        | VectorDiff::Set { value, .. } => vec![value],
        VectorDiff::Clear
        | VectorDiff::PopBack
        | VectorDiff::PopFront
        | VectorDiff::Remove { .. }
        | VectorDiff::Truncate { .. } => Vec::new(),
    }
}

/// The thread whose root or shown latest reply is this event.
fn owner(threads: &BTreeMap<OwnedEventId, Known>, id: &EventId) -> Option<OwnedEventId> {
    threads.iter().find_map(|(root, known)| {
        let latest = known
            .shown
            .as_ref()
            .and_then(|shown| shown.latest.event_id.as_deref());
        (root.as_str() == id.as_str() || latest == Some(id.as_str())).then(|| root.clone())
    })
}

/// The threads whose root or latest reply this device could not read.
fn unreadable(threads: &BTreeMap<OwnedEventId, Known>) -> Vec<OwnedEventId> {
    threads
        .iter()
        .filter(|(_, known)| {
            known.shown.as_ref().is_some_and(|shown| {
                std::iter::once(&shown.latest)
                    .chain(shown.root.as_ref())
                    .any(|event| {
                        matches!(event.body, dirac_protocol::timeline::EventBody::Utd { .. })
                    })
            }) || known.root.as_ref().is_some_and(|root| root.kind.is_utd())
        })
        .map(|(root, _)| root.clone())
        .collect()
}
