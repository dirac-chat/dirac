//! Recent mentions: a room's history looked through for the messages of
//! others that mention the user.
//!
//! A page comes straight from the homeserver (`/messages`, decrypted where
//! this device has the keys) and touches no timeline. The UI walks back
//! through the history page by page and keeps what was found.
//!
//! A message mentions the user as it reads now: with its latest edit, which
//! the homeserver bundles with it or which the same page holds. Its
//! `m.mentions` names the user, or, without `m.mentions`, it links to them.
//! On request the user's display name in the room and their user name
//! count as well, where the text has them as whole words. Edits are not
//! listed apart from what they edit.
//!
//! A page names what it found by where it is, not by what it says: the UI
//! reads each with `room.mention`, as it is when it is shown, which also
//! drops one deleted, edited not to mention the user, or from someone
//! ignored since. An edit in the page whose message is older than the page
//! makes that message found when it now mentions the user; what a page
//! deletes or edits without holding it is named in `changed`, for the UI to
//! read again what it found before.
//!
//! One account looks through one room's history once at a time; a look with
//! a `scan` name stops with `room.stopMentions`.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex as StdMutex},
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode,
    notifications::KeywordMatch,
    rooms::RoomParams,
    timeline::{
        EventChange, EventChanges, FoundMention, Mention, MentionParams, Mentions, MentionsParams,
    },
};
use eyeball_im::VectorDiff;
use futures_util::{StreamExt, future, stream};
use matrix_sdk::{
    Room,
    deserialized_responses::{TimelineEvent, UnsignedEventLocation},
    event_cache::RoomEventCacheUpdate,
    room::MessagesOptions,
    ruma::{OwnedEventId, OwnedRoomId, OwnedUserId, RoomId, UserId, serde::Raw, time::Instant},
    sleep::sleep,
};
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::{Active, matching, walks::page_config};
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::{clamp_u32, raw_value},
};

/// The most events a page asks the homeserver for.
const PAGE_LIMIT: u32 = 100;
/// The most of the events this device holds that are looked through at once.
const LOADED_LIMIT: u32 = 1000;

/// How many messages older than a page are loaded at once for it.
const LOADS_AT_ONCE: usize = 8;
/// How many messages older than a page are loaded for it at most.
const OUTSIDE_LOADS: usize = 16;

const ENCRYPTED: &str = "m.room.encrypted";

/// The relation an event's content has: its type and the event it names.
fn relation(content: &Value) -> Option<(&str, &str)> {
    let relation = content.get("m.relates_to")?;
    Some((
        relation.get("rel_type")?.as_str()?,
        relation.get("event_id")?.as_str()?,
    ))
}

/// The event a redaction removes.
use crate::util::redacted_by;

/// The events a change of the event cache's list adds or replaces.
fn diff_events(diff: &VectorDiff<TimelineEvent>) -> Vec<&TimelineEvent> {
    match diff {
        VectorDiff::Append { values } | VectorDiff::Reset { values } => values.iter().collect(),
        VectorDiff::PushFront { value }
        | VectorDiff::PushBack { value }
        | VectorDiff::Insert { value, .. }
        | VectorDiff::Set { value, .. } => vec![value],
        _ => Vec::new(),
    }
}

/// Whether content mentions the user: by ID, or, among `names`, by a name
/// written as a whole word.
fn mentions_me(content: &Value, user_id: &UserId, names: &[String]) -> bool {
    if matching::mentions_user(content, user_id) {
        return true;
    }
    if names.is_empty() {
        return false;
    }
    let text = matching::text_of(content);
    names.iter().any(|name| {
        let name = matching::normalize(name);
        !name.is_empty() && matching::contains(&text, &name, KeywordMatch::WholeWord)
    })
}

/// The `m.new_content` of an edit, an object as every content of an event.
pub(super) fn replacement_of(edit: &Value) -> Option<&Value> {
    edit.pointer("/content/m.new_content")
        .filter(|content| content.is_object())
}

/// What an edit makes the message `target` say, as far as the edit alone
/// tells: its `m.new_content`, if it is one, by the message's own sender.
/// With the message at hand it is [`replacement`] that says.
pub(super) fn new_content<'a>(edit: &'a Value, sender: &str, target: &str) -> Option<&'a Value> {
    if edit["sender"].as_str() != Some(sender) || edit.get("state_key").is_some() {
        return None;
    }
    match relation(edit.get("content")?) {
        Some(("m.replace", edited)) if edited == target => replacement_of(edit),
        _ => None,
    }
}

/// What an edit makes `original` say, by the rules for edits of the spec, as
/// the SDK keeps them (`check_validity_of_replacement_events`): of this very
/// event, by its sender, of its type, neither of them a state event, and the
/// original no edit itself.
pub(super) fn replacement<'a>(original: &Value, edit: &'a Value) -> Option<&'a Value> {
    let is_edit = |event: &Value| {
        event
            .pointer("/content/m.relates_to/rel_type")
            .and_then(Value::as_str)
            == Some("m.replace")
    };
    if original.get("state_key").is_some()
        || is_edit(original)
        || original["type"].as_str()? != edit["type"].as_str()?
    {
        return None;
    }
    new_content(
        edit,
        original["sender"].as_str()?,
        original["event_id"].as_str()?,
    )
}

/// Whether a copy of an event is what a redaction left of it.
pub(super) fn redacted(event: &Value) -> bool {
    event.pointer("/unsigned/redacted_because").is_some()
        || event
            .get("content")
            .is_some_and(|content| content.as_object().is_some_and(serde_json::Map::is_empty))
}

/// What a message reads as now, by the one rule every reader of a message
/// keeps: the content of its newest valid edit (by its own sender, of it)
/// of which no copy is redacted, among every copy of its edits known here,
/// cached, bundled or in a page. `None` when it reads as sent, and when the
/// message itself was redacted: nothing of it is left to read.
pub(super) fn latest_content(original: &Value, edits: &[Value]) -> Option<Value> {
    latest_edit(original, edits).map(|(_, content)| content)
}

/// Like `latest_content`, with the ID of the edit it comes from.
pub(super) fn latest_edit(original: &Value, edits: &[Value]) -> Option<(String, Value)> {
    if redacted(original) {
        return None;
    }
    let gone: HashSet<&str> = edits
        .iter()
        .filter(|edit| redacted(edit))
        .filter_map(|edit| edit["event_id"].as_str())
        .collect();
    edits
        .iter()
        .filter(|edit| {
            edit["event_id"]
                .as_str()
                .is_some_and(|id| !gone.contains(id))
        })
        .filter_map(|edit| Some((edit, replacement(original, edit)?)))
        .max_by(|(a, _), (b, _)| {
            let ts = |edit: &Value| edit["origin_server_ts"].as_u64().unwrap_or_default();
            ts(a)
                .cmp(&ts(b))
                .then_with(|| a["event_id"].as_str().cmp(&b["event_id"].as_str()))
        })
        .and_then(|(edit, content)| Some((edit["event_id"].as_str()?.to_owned(), content.clone())))
}

/// Whether an event came encrypted, readable here or not.
pub(super) fn came_encrypted(event: &TimelineEvent) -> bool {
    event.kind.is_utd() || event.kind.encryption_info().is_some()
}

/// Whether the edit bundled with an event came encrypted, as the SDK noted
/// when it decrypted both.
pub(super) fn bundled_edit_came_encrypted(event: &TimelineEvent) -> bool {
    event
        .kind
        .unsigned_encryption_map()
        .is_some_and(|bundled| bundled.contains_key(&UnsignedEventLocation::RelationsReplace))
}

/// Takes the new content from an edit that is not one of its message: the
/// copy still tells which edit it is and whether that was deleted.
fn without_new_content(edit: &mut Value) {
    if let Some(content) = edit.get_mut("content").and_then(Value::as_object_mut) {
        content.remove("m.new_content");
    }
}

/// A copy of an edit, for `latest_content` and every other reader of edits;
/// `encrypted`: whether the message it edits came encrypted. By the rules of
/// the spec only an encrypted edit says what such a message reads as.
///
/// Every copy of an edit is made here, or with its message in
/// [`event_copy`]: the JSON alone no longer tells how it came.
pub(super) fn edit_copy(encrypted: bool, edit: &TimelineEvent) -> Option<Value> {
    let mut copy = raw_value(edit.raw())?;
    if encrypted && !came_encrypted(edit) {
        without_new_content(&mut copy);
    }
    Some(copy)
}

/// The JSON of an event, the edit bundled with it held to the same rule as
/// those of [`edit_copy`].
pub(super) fn event_copy(event: &TimelineEvent) -> Option<Value> {
    let mut copy = raw_value(event.raw())?;
    if came_encrypted(event)
        && !bundled_edit_came_encrypted(event)
        && let Some(edit) = copy.pointer_mut(BUNDLED_EDIT)
    {
        without_new_content(edit);
    }
    Some(copy)
}

/// The edit the homeserver bundles with an event, decrypted when it is
/// encrypted.
pub(super) async fn bundled_edit_of(room: &Room, event: &TimelineEvent) -> Option<Value> {
    readable_edit(room, event_copy(event)?.pointer(BUNDLED_EDIT)?).await
}

/// An edit, decrypted when it is encrypted; `None` while it cannot be.
pub(super) async fn readable_edit(room: &Room, edit: &Value) -> Option<Value> {
    if edit["type"] != ENCRYPTED {
        return Some(edit.clone());
    }
    let raw: Raw<Value> = Raw::new(edit).ok()?;
    let decrypted = room
        .decrypt_event(raw.cast_ref_unchecked(), None)
        .await
        .ok()?;
    raw_value(decrypted.raw()).filter(|edit| edit["type"] != ENCRYPTED)
}

/// Where an event's JSON has the edit the homeserver bundled with it.
const BUNDLED_EDIT: &str = "/unsigned/m.relations/m.replace";

/// What is left of an event a redaction names, for `latest_content`.
fn redacted_stub(event_id: &str) -> Value {
    serde_json::json!({ "event_id": event_id, "content": {} })
}

impl Active {
    /// The latest edit the homeserver bundled with an event, readable.
    pub(super) async fn bundled_edit(&self, room: &Room, event: &TimelineEvent) -> Option<Value> {
        bundled_edit_of(room, event).await
    }

    /// The names that count besides the user ID, with `names`.
    async fn mention_names(&self, room: &Room, names: bool) -> Vec<String> {
        if !names {
            return Vec::new();
        }
        let mut names: Vec<String> = self.book.matcher.name(room).await.into_iter().collect();
        names.push(self.user_id.localpart().to_owned());
        names
    }

    pub(super) async fn mentions(&self, params: MentionsParams) -> Result<Mentions> {
        // Like a card (`mention`), a scan says nothing of a room a deletion
        // waiting for the search index withholds: not even where its
        // mentions are, nor when they were sent. It waits a moment for the
        // deletion, its own page's included, to be applied.
        let Some(session) = self.mention_shown(&params.room_id).await else {
            return Err(withheld_scan());
        };
        let room = self.room(&params.room_id)?;
        // One look at a room's history at a time, whoever asks: a menu opened
        // again, the other tab of it, another window.
        // A page at a time, and the next only after a pause as long as the
        // last took, of at least `SCAN_PAUSE`: a slow homeserver is asked
        // less often by itself. A page that failed ends the scan: the next is
        // the user's, who does not wait for it.
        let lock = scan_lock(&self.user_id, room.room_id());
        let mut next = lock.lock().await;
        if let Some(at) = *next {
            sleep(at.saturating_duration_since(Instant::now())).await;
        }
        let mut resends = crate::error::RESENDS.iter();
        let messages = loop {
            let mut options = MessagesOptions::backward();
            options.from = params.from.clone();
            options.limit = params.limit.clamp(1, PAGE_LIMIT).into();
            options.request_config = Some(page_config(&self.client));
            let asked = Instant::now();
            let messages = room.messages(options).await;
            let now = Instant::now();
            let took = match &messages {
                Ok(_) => now.saturating_duration_since(asked),
                Err(_) => Duration::ZERO,
            };
            *next = Some(now + took.max(SCAN_PAUSE));
            match messages {
                // The connection dropped before the homeserver's answer: one
                // of the many pages of a scan does not end it.
                Err(error) if crate::error::dropped_sdk(&error) => match resends.next() {
                    Some(pause) => {
                        let ran = now.saturating_duration_since(asked);
                        sleep(crate::error::resend_pause(*pause, ran)).await;
                    }
                    None => break Err(error),
                },
                messages => break messages,
            }
        }
        .context("loading the room's history")?;
        drop(next);
        let names = self.mention_names(&room, params.names).await;
        // The whole page may be the first to say what was redacted, past
        // `until` too.
        let all: Vec<Value> = messages
            .chunk
            .iter()
            .filter_map(|event| raw_value(event.raw()))
            .collect();
        self.search_saw_all(room.room_id().as_str(), &all).await;

        // The events of the page short of `until`, newest first.
        let mut page: Vec<(Value, TimelineEvent)> = Vec::new();
        let mut reached = false;
        let mut undecryptable = 0;
        let newest = messages
            .chunk
            .first()
            .and_then(|event| event.event_id())
            .map(ToString::to_string);
        for event in messages.chunk {
            if params.until.is_some()
                && event.event_id().map(|id| id.as_str()) == params.until.as_deref()
            {
                reached = true;
                break;
            }
            if let Some(raw) = raw_value(event.raw()) {
                if raw["type"] == ENCRYPTED {
                    undecryptable += 1;
                }
                page.push((raw, event));
            }
        }
        // The room's first event: there is nothing before it, whatever the
        // homeserver says.
        let at_start = page.iter().any(|(raw, _)| raw["type"] == "m.room.create");
        let scanned = clamp_u32(page.len());
        let oldest_ts = page
            .iter()
            .filter_map(|(raw, _)| raw["origin_server_ts"].as_u64())
            .min();
        let end = next_page(params.from.as_deref(), messages.end, reached || at_start)?;

        let (found, changed) = self.look_through(&room, page, &names).await;
        if self.mention_shown(&params.room_id).await != Some(session) {
            return Err(withheld_scan());
        }

        Ok(Mentions {
            found,
            scanned,
            undecryptable,
            newest,
            oldest_ts,
            end,
            reached,
            changed,
            names,
        })
    }

    /// Where a message is, if it mentions the user as it reads now.
    async fn found_now(
        &self,
        room: &Room,
        event_id: String,
        names: &[String],
    ) -> Option<FoundMention> {
        let id = OwnedEventId::try_from(event_id.as_str()).ok()?;
        let (_, raw, shown, _) = self.with_latest_edit(room, &id, false).await.ok()?;
        self.still_mentions(&raw, shown.as_ref(), names)
            .await
            .then(|| FoundMention {
                ts: raw["origin_server_ts"].as_u64().unwrap_or_default(),
                event_id,
            })
    }

    /// Whether a message of others mentions the user as it reads now, from
    /// a sender who is not ignored.
    async fn still_mentions(&self, raw: &Value, shown: Option<&Value>, names: &[String]) -> bool {
        let Some(sender) = raw["sender"].as_str() else {
            return false;
        };
        let Some(content) = raw
            .get("content")
            .filter(|c| c.as_object().is_some_and(|c| !c.is_empty()))
        else {
            return false;
        };
        if sender == self.user_id.as_str()
            || self.rules().is_mention_blocked(sender)
            || !matching::notifying_type(raw["type"].as_str().unwrap_or_default())
        {
            return false;
        }
        if let Ok(sender) = UserId::parse(sender)
            && self.client.is_user_ignored(&sender).await
        {
            return false;
        }
        mentions_me(shown.unwrap_or(content), &self.user_id, names)
    }

    /// What a run of a room's events, newest first, holds for Recent
    /// Mentions: where the messages of others that mention the user are, as
    /// they read now, and which events its deletions and edits name, which
    /// may read differently than when they were found.
    async fn look_through(
        &self,
        room: &Room,
        page: Vec<(Value, TimelineEvent)>,
        names: &[String],
    ) -> (Vec<FoundMention>, Vec<String>) {
        // A page fetched here may be the first to say what was redacted.
        self.search_saw_all(room.room_id().as_str(), page.iter().map(|(raw, _)| raw))
            .await;
        // Edits the page holds, by the event they edit, and what is left of
        // the events its deletions name: copies of edits for `latest_content`.
        let mut edits: HashMap<&str, Vec<&TimelineEvent>> = HashMap::new();
        for (raw, event) in &page {
            if let Some(content) = raw.get("content")
                && let Some(("m.replace", target)) = relation(content)
            {
                edits.entry(target).or_default().push(event);
            }
        }
        let stubs: Vec<Value> = page
            .iter()
            .filter_map(|(raw, _)| redacted_by(raw))
            .map(redacted_stub)
            .collect();
        let copies_of = |target: &str, encrypted: bool| -> Vec<Value> {
            let mut copies: Vec<Value> = edits
                .get(target)
                .into_iter()
                .flatten()
                .filter_map(|edit| edit_copy(encrypted, edit))
                .collect();
            copies.extend(stubs.iter().cloned());
            copies
        };
        let in_page: HashSet<&str> = page
            .iter()
            .filter_map(|(raw, _)| raw["event_id"].as_str())
            .collect();
        // Whatever a deletion names may be a mention found before, or an
        // edit of one; so may a message older than the page that it edits.
        let mut changed: Vec<String> = page
            .iter()
            .filter_map(|(raw, _)| redacted_by(raw))
            .map(str::to_owned)
            .collect();
        let outside: Vec<String> = edits
            .keys()
            .filter(|target| !in_page.contains(**target))
            .map(|target| (*target).to_owned())
            .collect();
        changed.extend(outside.iter().cloned());

        let rules = self.rules();
        let mut found: Vec<FoundMention> = Vec::new();
        for (raw, event) in &page {
            let Some(event_id) = event.event_id() else {
                continue;
            };
            let Some(sender) = raw["sender"].as_str() else {
                continue;
            };
            let event_type = raw["type"].as_str().unwrap_or_default();
            if sender == self.user_id.as_str()
                || rules.is_mention_blocked(sender)
                || !matching::notifying_type(event_type)
            {
                continue;
            }
            // Removed: nothing is left to mention anyone.
            let Some(content) = raw
                .get("content")
                .filter(|c| c.as_object().is_some_and(|c| !c.is_empty()))
            else {
                continue;
            };
            if matches!(
                relation(content),
                Some(("m.replace" | "m.annotation" | "m.reference", _))
            ) {
                continue;
            }
            let mut copies = copies_of(event_id.as_str(), came_encrypted(event));
            copies.extend(self.bundled_edit(room, event).await);
            let edit = latest_content(raw, &copies);
            if mentions_me(edit.as_ref().unwrap_or(content), &self.user_id, names) {
                found.push(FoundMention {
                    event_id: event_id.to_string(),
                    ts: raw["origin_server_ts"].as_u64().unwrap_or_default(),
                });
            }
        }

        // A message older than the page that one of its edits makes mention
        // the user: where it is has to be loaded. A few at a time, and so
        // many at most for one page; one left out is read again where it
        // was found before, being among `changed`.
        let candidates: Vec<String> = outside
            .into_iter()
            .filter(|target| {
                // Loaded, the message itself says which of them count.
                let copies = copies_of(target, false);
                copies.iter().any(|edit| {
                    !redacted(edit)
                        && !stubs
                            .iter()
                            .any(|stub| stub["event_id"] == edit["event_id"])
                        && edit["sender"].as_str().is_some_and(|sender| {
                            !rules.is_mention_blocked(sender)
                                && new_content(edit, sender, target)
                                    .is_some_and(|new| mentions_me(new, &self.user_id, names))
                        })
                })
            })
            .take(OUTSIDE_LOADS)
            .collect();
        let loaded: Vec<FoundMention> = stream::iter(candidates)
            .map(|target| self.found_now(room, target, names))
            .buffered(LOADS_AT_ONCE)
            .filter_map(future::ready)
            .collect()
            .await;
        found.extend(loaded);
        found.sort_by(|a, b| b.ts.cmp(&a.ts).then_with(|| b.event_id.cmp(&a.event_id)));
        found.dedup_by(|a, b| a.event_id == b.event_id);
        (found, changed)
    }

    /// The mentions among the events of a room this device already holds,
    /// newest first: shown at once when the menu opens, also offline, before
    /// the homeserver is asked. They say nothing of how far the history was
    /// looked through.
    pub(super) async fn mentions_loaded(&self, params: MentionsParams) -> Result<Mentions> {
        let Some(session) = self.mention_shown(&params.room_id).await else {
            return Err(withheld_scan());
        };
        let room = self.room(&params.room_id)?;
        let names = self.mention_names(&room, params.names).await;
        let events = match crate::util::room_event_cache(&room).await {
            Some((cache, _handles)) => cache
                .subscribe()
                .await
                .map(|(events, _)| events)
                .unwrap_or_default(),
            None => Vec::new(),
        };
        let page: Vec<(Value, TimelineEvent)> = events
            .into_iter()
            .rev()
            .take(params.limit.clamp(1, LOADED_LIMIT) as usize)
            .filter_map(|event| Some((raw_value(event.raw())?, event)))
            .collect();
        let (found, _) = self.look_through(&room, page, &names).await;
        if self.mention_shown(&params.room_id).await != Some(session) {
            return Err(withheld_scan());
        }
        Ok(Mentions {
            found,
            scanned: 0,
            undecryptable: 0,
            newest: None,
            oldest_ts: None,
            end: None,
            reached: false,
            changed: Vec::new(),
            names,
        })
    }

    /// The events of a room that read differently from the moment it is
    /// asked: those deleted and those edited, as sync brings the deletions
    /// and edits, with a count that goes up with each.
    pub(super) async fn event_changes_stream(
        &self,
        params: RoomParams,
        emitter: &Emitter,
    ) -> Result<()> {
        /// How many of the latest changes are kept.
        const KEPT: usize = 256;
        let room = self.room(&params.room_id)?;
        // From this backend's own number, as missed up to there: whoever
        // followed an earlier backend's changes reads everything again.
        let first = self.timelines.numbers.first();
        let mut changes = EventChanges {
            seq: first,
            recent: Vec::new(),
            missed: first,
        };
        let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
            emitter.snap(&changes);
            return future::pending().await;
        };
        let (_, mut updates) = cache
            .subscribe()
            .await
            .map_err(|e| BackendError::internal(format!("following the room's events: {e}")))?;
        emitter.snap(&changes);
        loop {
            let named: Vec<String> = match updates.recv().await {
                Ok(RoomEventCacheUpdate::UpdateTimelineEvents(update)) => update
                    .diffs
                    .iter()
                    .flat_map(diff_events)
                    .filter_map(|event| raw_value(event.raw()))
                    .filter_map(|raw| {
                        redacted_by(&raw).map(str::to_owned).or_else(|| {
                            match raw.get("content").and_then(relation) {
                                Some(("m.replace", target)) => Some(target.to_owned()),
                                _ => None,
                            }
                        })
                    })
                    .collect(),
                Ok(_) => continue,
                // Some were missed: whoever follows reads everything again.
                Err(RecvError::Lagged(_)) => {
                    changes.seq += 1;
                    changes.recent.clear();
                    changes.missed = changes.seq;
                    emitter.snap(&changes);
                    continue;
                }
                Err(RecvError::Closed) => return Ok(()),
            };
            if named.is_empty() {
                continue;
            }
            for event_id in named {
                changes.seq += 1;
                changes.recent.push(EventChange {
                    seq: changes.seq,
                    event_id,
                });
            }
            if changes.recent.len() > KEPT {
                let drop = changes.recent.len() - KEPT;
                changes.recent.drain(..drop);
            }
            emitter.snap(&changes);
        }
    }

    /// The names the names tab matches in a room besides the user ID.
    pub(super) async fn names_to_mention(&self, params: RoomParams) -> Result<Vec<String>> {
        let room = self.room(&params.room_id)?;
        Ok(self.mention_names(&room, true).await)
    }

    /// One message `room.mentions` found, as it reads now.
    /// A card is read only for a room the account is in and that no
    /// redaction waiting for the search index withholds, and is answered
    /// with the stamp it was read under: if what may be shown changed while
    /// it was read, it is answered empty (`Active::mention_stamp`).
    pub(super) async fn mention(&self, params: MentionParams) -> Result<Mention> {
        let (shown_here, stamp) = self.mention_stamp(&params.room_id);
        let withheld = |stamp| Mention {
            item: None,
            stamp,
            withheld: true,
        };
        if !shown_here {
            return Ok(withheld(stamp));
        }
        let room = self.room(&params.room_id)?;
        let id = super::timeline::event_id(&params.event_id)?;
        // Where the index applied an invalidation, it may not know what was
        // redacted there one by one: the card is read from the homeserver,
        // not from this device's copies. While it cannot say, and while an
        // edit could not be checked, the card is not shown.
        // A busy index is asked again for a moment, never past
        // `INDEX_PATIENCE` in all: the card's read does not hang, and what
        // was read from the homeserver is not read again for it.
        let deadline = Some(matrix_sdk::ruma::time::Instant::now() + super::search::INDEX_PATIENCE);
        let Some(fresh) = self
            .search_repaired(room.room_id().as_str(), deadline)
            .await
        else {
            return Ok(withheld(stamp));
        };
        let (event, raw, shown, checked) = self
            .with_latest_edit_by(&room, &id, fresh, deadline)
            .await?;
        if !checked {
            return Ok(withheld(stamp));
        }
        // The search index may know it redacted before the SDK's copy does:
        // then it is no mention; and while the index cannot say, it is not
        // shown.
        match self
            .search_known_redacted_by(room.room_id().as_str(), vec![id.to_string()], deadline)
            .await
        {
            None => return Ok(withheld(stamp)),
            Some(redacted) if !redacted.is_empty() => {
                return Ok(Mention {
                    item: None,
                    stamp,
                    withheld: false,
                });
            }
            Some(_) => {}
        }
        let names = self.mention_names(&room, params.names).await;
        if !self.still_mentions(&raw, shown.as_ref(), &names).await {
            return Ok(Mention {
                item: None,
                stamp,
                withheld: false,
            });
        }
        let edited = shown.is_some();
        let item = self.loose_item(&room, event, shown, edited).await;
        if !self.mention_still(&params.room_id, &stamp) {
            return Ok(withheld(stamp));
        }
        Ok(Mention {
            item,
            stamp,
            withheld: false,
        })
    }
}

/// The answer to a scan of a room that may not be shown now; the menu
/// scans again when what may be shown changes.
fn withheld_scan() -> BackendError {
    BackendError::new(
        ErrorCode::Storage,
        "a deletion in this room is still being applied; try again in a moment",
    )
}

/// Where the next page goes on from. The homeserver's `end` is it, unless
/// the page got to where it was to stop or to the room's start. No `end` is
/// the start of the history; an empty page with one is not. The same place
/// again is no progress: a failure, not the end.
fn next_page(from: Option<&str>, end: Option<String>, stop: bool) -> Result<Option<String>> {
    if stop {
        return Ok(None);
    }
    match end {
        Some(end) if from == Some(end.as_str()) => Err(BackendError::internal(
            "the homeserver gave the same place in the history again",
        )),
        end => Ok(end),
    }
}

/// An account and a room.
type ScanKey = (OwnedUserId, OwnedRoomId);

/// The least pause between two pages of a Recent Mentions scan of a room.
#[cfg(not(test))]
const SCAN_PAUSE: Duration = Duration::from_millis(250);
#[cfg(test)]
const SCAN_PAUSE: Duration = Duration::from_millis(5);

/// When the next look at a room's history may be asked for, held by the
/// look under way.
type ScanLock = Arc<tokio::sync::Mutex<Option<Instant>>>;

/// The lock that keeps looks at one room's history by one account apart,
/// and paced (`SCAN_PAUSE`).
fn scan_lock(user_id: &UserId, room_id: &RoomId) -> ScanLock {
    static LOCKS: LazyLock<StdMutex<HashMap<ScanKey, ScanLock>>> = LazyLock::new(Default::default);
    let mut locks = LOCKS.lock().unwrap();
    // Those nobody holds or waits for and whose pause is over say nothing.
    locks.retain(|_, lock| {
        Arc::strong_count(lock) > 1
            || lock
                .try_lock()
                .is_ok_and(|next| next.is_some_and(|next| next > Instant::now()))
    });
    locks
        .entry((user_id.to_owned(), room_id.to_owned()))
        .or_default()
        .clone()
}

#[cfg(test)]
pub(super) mod tests {
    use matrix_sdk::ruma::user_id;
    use serde_json::json;

    use super::*;

    /// An event as the SDK gives one it decrypted, `with_edit`: and the edit
    /// bundled with it.
    pub(in crate::account) fn decrypted(event: &Value, with_edit: bool) -> TimelineEvent {
        let info = json!({
            "sender": event["sender"], "sender_device": null, "forwarder": null,
            "algorithm_info": { "MegolmV1AesSha2": {
                "curve25519_key": "key", "sender_claimed_keys": {}, "session_id": "session",
            } },
            "verification_state": "Verified",
        });
        let bundled = with_edit.then(|| json!({ "RelationsReplace": { "Decrypted": info } }));
        serde_json::from_value(json!({
            "kind": { "Decrypted": {
                "event": event, "encryption_info": info, "unsigned_encryption_info": bundled,
            } },
            "timestamp": 1,
        }))
        .unwrap()
    }

    /// An encrypted message reads as its newest encrypted edit, held or
    /// bundled, and one that is not encrypted as its newest of either kind.
    /// The copy of an edit that does not count still tells of its deletion.
    #[test]
    fn an_encrypted_message_reads_as_its_encrypted_edits() {
        let plain = |event: &Value| {
            TimelineEvent::from_plaintext(Raw::new(event).unwrap().cast_unchecked())
        };
        let original = json!({
            "event_id": "$msg", "sender": "@bob:example.org", "origin_server_ts": 1,
            "type": "m.room.message", "room_id": "!room:example.org",
            "content": { "msgtype": "m.text", "body": "first" },
        });
        let edit = |id: &str, ts: u64, body: &str| {
            json!({
                "event_id": id, "sender": "@bob:example.org", "origin_server_ts": ts,
                "type": "m.room.message", "room_id": "!room:example.org",
                "content": {
                    "msgtype": "m.text", "body": body,
                    "m.new_content": { "msgtype": "m.text", "body": body },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$msg" },
                },
            })
        };
        let (older, newer) = (edit("$edit1", 2, "older"), edit("$edit2", 3, "newer"));
        let reads = |message: &TimelineEvent, edits: &[TimelineEvent]| {
            let raw = event_copy(message).unwrap();
            let copies: Vec<Value> = edits
                .iter()
                .filter_map(|edit| edit_copy(came_encrypted(message), edit))
                .chain(raw.pointer(BUNDLED_EDIT).cloned())
                .collect();
            let shown = latest_content(&raw, &copies).unwrap_or_else(|| raw["content"].clone());
            shown["body"].as_str().unwrap().to_owned()
        };
        let sealed = decrypted(&original, false);
        assert_eq!(reads(&sealed, &[plain(&newer)]), "first");
        assert_eq!(
            reads(&sealed, &[decrypted(&older, false), plain(&newer)]),
            "older"
        );
        assert_eq!(reads(&sealed, &[decrypted(&newer, false)]), "newer");
        assert_eq!(
            reads(
                &plain(&original),
                &[decrypted(&older, false), plain(&newer)]
            ),
            "newer"
        );
        // Deleted, an edit has lost how it came.
        let mut deleted = newer.clone();
        deleted["content"] = json!({});
        assert_eq!(
            reads(&sealed, &[decrypted(&newer, false), plain(&deleted)]),
            "first"
        );
        let mut bundled = original.clone();
        bundled["unsigned"]["m.relations"]["m.replace"] = newer.clone();
        assert_eq!(reads(&decrypted(&bundled, false), &[]), "first");
        assert_eq!(reads(&decrypted(&bundled, true), &[]), "newer");
        assert_eq!(reads(&plain(&bundled), &[]), "newer");
        let copy = edit_copy(true, &plain(&newer)).unwrap();
        assert_eq!(copy["event_id"], "$edit2");
    }

    /// Only an edit by the rules of the spec counts: with any other, the
    /// message reads as before it.
    #[test]
    fn a_message_reads_as_its_newest_valid_edit() {
        let original = json!({
            "event_id": "$msg", "sender": "@bob:example.org", "origin_server_ts": 1,
            "type": "m.room.message", "content": { "msgtype": "m.text", "body": "first" },
        });
        let edit = |id: &str, ts: u64, new_content: Value| {
            json!({
                "event_id": id, "sender": "@bob:example.org", "origin_server_ts": ts,
                "type": "m.room.message",
                "content": {
                    "msgtype": "m.text", "body": "* words", "m.new_content": new_content,
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$msg" },
                },
            })
        };
        let proper = json!({ "msgtype": "m.text", "body": "second" });
        for odd in [
            Value::Null,
            json!([]),
            json!("words"),
            json!(7),
            json!(true),
        ] {
            let odd = edit("$edit2", 3, odd);
            assert_eq!(replacement_of(&odd), None);
            assert_eq!(latest_content(&original, std::slice::from_ref(&odd)), None);
            assert_eq!(
                latest_content(&original, &[edit("$edit1", 2, proper.clone()), odd]),
                Some(proper.clone())
            );
        }
        // Of another type, a state event, or the edit of an edit or a state
        // event.
        let valid = edit("$edit1", 2, proper.clone());
        assert_eq!(replacement(&original, &valid), Some(&proper));
        let with = |event: &Value, field: &str, value: Value| {
            let mut event = event.clone();
            event[field] = value;
            event
        };
        for other in [
            with(&valid, "type", json!("m.sticker")),
            with(&valid, "state_key", json!("")),
            with(&valid, "sender", json!("@eve:example.org")),
        ] {
            assert_eq!(replacement(&original, &other), None);
        }
        assert_eq!(
            replacement(&with(&original, "state_key", json!("")), &valid),
            None
        );
        let mut edited = original.clone();
        edited["content"]["m.relates_to"] = json!({ "rel_type": "m.replace", "event_id": "$x" });
        assert_eq!(replacement(&edited, &valid), None);
    }

    #[test]
    fn a_message_reads_as_its_newest_edit_that_is_not_redacted() {
        let original = json!({
            "event_id": "$msg", "sender": "@bob:example.org", "origin_server_ts": 1,
            "type": "m.room.message", "content": { "msgtype": "m.text", "body": "first" },
        });
        let edit = |id: &str, ts: u64, sender: &str, body: &str| {
            json!({
                "event_id": id, "sender": sender, "origin_server_ts": ts,
                "type": "m.room.message",
                "content": {
                    "msgtype": "m.text", "body": format!("* {body}"),
                    "m.new_content": { "msgtype": "m.text", "body": body },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$msg" },
                },
            })
        };
        let body = |content: Option<Value>| content.map(|c| c["body"].clone());
        let cached = edit("$edit1", 2, "@bob:example.org", "second");
        let bundled = edit("$edit2", 3, "@bob:example.org", "third");
        // A cached edit older than the one the homeserver bundled.
        assert_eq!(
            body(latest_content(
                &original,
                &[cached.clone(), bundled.clone()]
            )),
            Some(json!("third"))
        );
        // The bundled edit, redacted on its own since: the cache's copy says
        // so, whatever the bundle still holds.
        let bundled_gone = json!({
            "event_id": "$edit2", "sender": "@bob:example.org", "origin_server_ts": 3,
            "type": "m.room.message", "content": {},
            "unsigned": { "redacted_because": { "type": "m.room.redaction" } },
        });
        assert_eq!(
            body(latest_content(
                &original,
                &[cached.clone(), bundled.clone(), bundled_gone]
            )),
            Some(json!("second"))
        );
        // A deletion in a page names it: with no other edit, the original.
        assert_eq!(
            latest_content(&original, &[bundled.clone(), redacted_stub("$edit2")]),
            None
        );
        // Someone else's edit is no edit of it.
        let forged = edit("$edit3", 9, "@eve:example.org", "forged");
        assert_eq!(
            body(latest_content(&original, &[cached.clone(), forged])),
            Some(json!("second"))
        );
        // A redacted message reads as nothing, whatever its edits say.
        let gone = json!({
            "event_id": "$msg", "sender": "@bob:example.org", "origin_server_ts": 1,
            "type": "m.room.message", "content": {},
            "unsigned": { "redacted_because": { "type": "m.room.redaction" } },
        });
        assert_eq!(latest_content(&gone, &[cached, bundled]), None);
    }

    #[test]
    fn a_mention_is_by_id_or_by_a_name_on_request() {
        let me = user_id!("@ann:example.org");
        let pill = json!({
            "msgtype": "m.text",
            "body": "Ann: look",
            "format": "org.matrix.custom.html",
            "formatted_body": "<a href=\"https://matrix.to/#/@ann:example.org\">Ann</a>: look",
        });
        assert!(mentions_me(&pill, me, &[]));
        // `m.mentions` decides where an event has it.
        let listed = json!({ "body": "hello", "m.mentions": { "user_ids": ["@ann:example.org"] } });
        assert!(mentions_me(&listed, me, &[]));
        let unlisted = json!({ "body": "ann, hello", "m.mentions": {} });
        assert!(!mentions_me(&unlisted, me, &[]));

        let names = vec!["Annie Doe".to_owned(), "ann".to_owned()];
        assert!(mentions_me(&unlisted, me, &names));
        assert!(mentions_me(&json!({ "body": "ask annie doe" }), me, &names));
        // Whole words only.
        assert!(!mentions_me(
            &json!({ "body": "annual report" }),
            me,
            &names
        ));
        // Not in the quote of the message replied to.
        let quoted = json!({ "body": "> <@bob:example.org> ann said so\n\nright" });
        assert!(!mentions_me(&quoted, me, &names));
    }

    #[test]
    fn a_redaction_names_what_it_removes() {
        let new = json!({ "type": "m.room.redaction", "content": { "redacts": "$a" } });
        assert_eq!(redacted_by(&new), Some("$a"));
        let old = json!({ "type": "m.room.redaction", "redacts": "$b", "content": {} });
        assert_eq!(redacted_by(&old), Some("$b"));
        let message = json!({ "type": "m.room.message", "content": { "redacts": "$c" } });
        assert_eq!(redacted_by(&message), None);
    }

    #[test]
    fn only_an_edit_by_the_sender_of_its_target_counts() {
        let edit = json!({
            "sender": "@bob:example.org",
            "content": {
                "body": "* hi Ann",
                "m.new_content": { "body": "hi Ann" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": "$target" },
            },
        });
        assert_eq!(
            new_content(&edit, "@bob:example.org", "$target"),
            Some(&json!({ "body": "hi Ann" }))
        );
        assert_eq!(new_content(&edit, "@eve:example.org", "$target"), None);
        assert_eq!(new_content(&edit, "@bob:example.org", "$other"), None);
    }

    #[test]
    fn a_page_goes_on_only_where_the_homeserver_does() {
        use super::next_page;
        // More behind it, even with nothing in it.
        assert_eq!(
            next_page(Some("t1"), Some("t2".to_owned()), false).unwrap(),
            Some("t2".to_owned())
        );
        // The start of the history.
        assert_eq!(next_page(Some("t1"), None, false).unwrap(), None);
        // Got to where it was to stop.
        assert_eq!(next_page(None, Some("t2".to_owned()), true).unwrap(), None);
        // The same place again is no progress.
        assert!(next_page(Some("t2"), Some("t2".to_owned()), false).is_err());
    }
}
