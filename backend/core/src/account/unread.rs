//! Unread counts as the room list shows them: the SDK's counts, with the
//! rules of this device on top.
//!
//! The SDK counts what is unread in a room's own timeline, by its push rules.
//! On top of that, the backend
//!
//! - adds the unread replies of the room's threads, which the SDK keeps out
//!   of the room's counts;
//! - counts the room's own timeline itself when the account's receipt for
//!   the room names a thread reply, which the SDK cannot count from;
//! - after a gap in the sync, while the SDK counts too few, fetches the
//!   history back to the read receipt, every time a gap unloads it again;
//!   meanwhile the count never goes below the last one counted with the
//!   history in, nor below the homeserver's counts where it gives them
//!   (Synapse's sliding sync does not), and it only climbs;
//! - takes the homeserver's count as a floor tied to where the room was when
//!   it came (Tuwunel and Continuwuity can count messages they deliver only
//!   with the next sync), until events after that point arrive;
//! - counts each event by the rules the UI hands it
//!   (`notifications.setRules`, see `matching`): an ordinary message by its
//!   room's level, a message that names the user by the level of what names
//!   them; muted rooms show nothing, in a direct chat every message that
//!   notifies is a ping, and a room set to ignore its messages is unread in
//!   its own row only. An event this device cannot decrypt counts as the
//!   homeserver's push rules say.
//!
//! The settings themselves stay where the user makes them, on this device;
//! this module is the one place that turns them into counts, for every tab
//! and for the account's totals.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{
    notifications::{KeywordMatch, MessageLevel, RoomUnreadRule, UnreadRules},
    rooms::{ServerUnread, Unread},
};
use futures_util::{Stream, StreamExt, stream};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    event_cache::RoomEventCache,
    executor::spawn,
    latest_events::LatestEventValue,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, RoomId, UserId,
        events::{
            receipt::{ReceiptThread, ReceiptType},
            relation::RelationType,
        },
    },
    sleep::sleep,
    sync::RoomUpdates,
};
use serde::Deserialize;
use tokio::sync::{
    Semaphore,
    broadcast::{self, error::RecvError},
};

use super::{
    Active, Inner,
    matching::{self, Matcher, Me, Traits},
};
use crate::{
    error::{Context, Result},
    util::{BoxStream, boxed, clamp_u32},
};

/// How far back in the events held in memory thread replies are looked for.
const SCAN_LIMIT: usize = 2000;

/// The rules with the rooms looked up by ID and the keywords ready to match.
#[derive(Debug, Default)]
pub(crate) struct Rules {
    pub rules: UnreadRules,
    rooms: HashMap<String, RoomUnreadRule>,
    /// Each keyword normalized, with the way the user wrote it.
    pub keywords: Vec<(String, String)>,
    /// Changes whenever the keywords or how they match change.
    generation: u64,
}

impl Rules {
    pub fn new(rules: UnreadRules) -> Self {
        let rooms = rules
            .rooms
            .iter()
            .map(|rule| (rule.room_id.clone(), rule.clone()))
            .collect();
        let keywords = matching::prepare_keywords(&rules.keywords);
        let mut hasher = DefaultHasher::new();
        (&keywords, rules.keyword_match == KeywordMatch::Substring).hash(&mut hasher);
        Self {
            rules,
            rooms,
            keywords,
            generation: hasher.finish(),
        }
    }

    pub fn room(&self, room_id: &str) -> Option<&RoomUnreadRule> {
        self.rooms.get(room_id)
    }
}

/// What the room is, as far as the rules care.
#[derive(Clone, Copy, Debug)]
pub(crate) struct RoomKind {
    pub direct: bool,
    pub encrypted: bool,
}

/// Counts before the rules.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Counts {
    pub messages: u32,
    pub notifications: u32,
    pub mentions: u32,
}

impl Counts {
    fn plus(self, other: Counts) -> Counts {
        Counts {
            messages: self.messages.saturating_add(other.messages),
            notifications: self.notifications.saturating_add(other.notifications),
            mentions: self.mentions.saturating_add(other.mentions),
        }
    }

    fn at_least(self, other: Counts) -> Counts {
        Counts {
            messages: self.messages.max(other.messages),
            notifications: self.notifications.max(other.notifications),
            mentions: self.mentions.max(other.mentions),
        }
    }

    fn minus(self, other: Counts) -> Counts {
        Counts {
            messages: self.messages.saturating_sub(other.messages),
            notifications: self.notifications.saturating_sub(other.notifications),
            mentions: self.mentions.saturating_sub(other.mentions),
        }
    }

    /// Whether these counts are no lower than the others in any part.
    fn covers(self, other: Counts) -> bool {
        self.at_least(other) == self
    }
}

/// The level a room's messages are at: the room's own, or the default for
/// its kind.
pub(crate) fn level_of(rules: &Rules, room_id: &str, kind: RoomKind) -> MessageLevel {
    let defaults = &rules.rules.defaults;
    let rule = rules.rooms.get(room_id);
    rule.and_then(|rule| rule.level).unwrap_or(match kind {
        RoomKind {
            direct: true,
            encrypted: true,
        } => defaults.encrypted_dm,
        RoomKind {
            direct: true,
            encrypted: false,
        } => defaults.dm,
        RoomKind {
            direct: false,
            encrypted: true,
        } => defaults.encrypted_room,
        RoomKind {
            direct: false,
            encrypted: false,
        } => defaults.room,
    })
}

/// A room's counts after the rules.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Shown {
    pub notifications: u32,
    pub mentions: u32,
    pub muted: bool,
    /// The room is set to ignore its messages: what is unread in it shows in
    /// its own row only, unless something pings.
    pub local: bool,
}

/// Applies the rules of the room to its counts, in which each event already
/// counts by the rules of its own (`Tally`): `notifications` are the events
/// counted, `mentions` the special ones. A room the user marked as unread
/// counts as one message.
pub(crate) fn apply(
    rules: &Rules,
    room_id: &str,
    kind: RoomKind,
    counts: Counts,
    marked_unread: bool,
) -> Shown {
    let rule = rules.rooms.get(room_id);
    if rule.is_some_and(|rule| rule.muted) {
        return Shown {
            muted: true,
            ..Shown::default()
        };
    }
    let level = level_of(rules, room_id, kind);
    // A message whose kind of naming is turned off is in neither count: it
    // only leaves the room unread.
    let (notifying, mut mentions) = (counts.notifications, counts.mentions);
    // A message with a sound is a ping, and so is every message that
    // notifies in a direct chat: it is addressed to the user.
    let every_message_pings =
        level == MessageLevel::NotifyLoud || (kind.direct && level == MessageLevel::NotifySilent);
    if every_message_pings {
        mentions = mentions.max(notifying);
    }
    let counted = matches!(level, MessageLevel::NotifyLoud | MessageLevel::NotifySilent);
    let notifications = if counted {
        notifying.max(mentions).max(u32::from(marked_unread))
    } else {
        mentions
    };
    Shown {
        notifications,
        mentions,
        muted: false,
        local: level == MessageLevel::Ignore && mentions == 0,
    }
}

/// The fields of an event the thread counts need.
#[derive(Deserialize)]
struct Peek {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    sender: String,
    #[serde(default)]
    origin_server_ts: Option<u64>,
    #[serde(default)]
    content: PeekContent,
    #[serde(default)]
    unsigned: PeekUnsigned,
}

#[derive(Default, Deserialize)]
struct PeekContent {
    #[serde(rename = "m.relates_to", default)]
    relates_to: Option<PeekRelation>,
}

#[derive(Deserialize)]
struct PeekRelation {
    #[serde(default)]
    rel_type: Option<String>,
    #[serde(default)]
    event_id: Option<String>,
}

#[derive(Default, Deserialize)]
struct PeekUnsigned {
    #[serde(default)]
    redacted_because: Option<serde::de::IgnoredAny>,
}

fn peek(event: &TimelineEvent) -> Option<Peek> {
    event.raw().deserialize_as_unchecked::<Peek>().ok()
}

fn ts_of(event: &TimelineEvent) -> Option<u64> {
    peek(event).and_then(|p| p.origin_server_ts)
}

/// Whether an event is a message someone reads, as opposed to an edit, a
/// reaction or a change of state.
fn is_message(peek: &Peek) -> bool {
    let relation = peek
        .content
        .relates_to
        .as_ref()
        .and_then(|r| r.rel_type.as_deref());
    matches!(
        peek.kind.as_str(),
        "m.room.message"
            | "m.room.encrypted"
            | "m.sticker"
            | "m.poll.start"
            | "org.matrix.msc3381.poll.start"
            | "m.poll.end"
            | "org.matrix.msc3381.poll.end"
    ) && relation != Some("m.replace")
        && peek.unsigned.redacted_because.is_none()
}

fn thread_root(peek: &Peek) -> Option<OwnedEventId> {
    let relation = peek.content.relates_to.as_ref()?;
    if relation.rel_type.as_deref() != Some("m.thread") {
        return None;
    }
    OwnedEventId::try_from(relation.event_id.as_deref()?).ok()
}

/// Counts events by the rules: what each adds to a room's counts.
pub(crate) struct Tally<'a> {
    pub rules: &'a Rules,
    pub kind: RoomKind,
    pub me: Me<'a>,
    pub room_id: &'a RoomId,
    matcher: &'a Matcher,
    /// What the traits of an event depend on besides the event.
    key: u64,
}

/// An edit to count once the text before it is found.
struct Edit {
    id: OwnedEventId,
    target: OwnedEventId,
    sender: String,
    ts: u64,
    event_type: String,
    content: serde_json::Value,
}

/// What one event adds to the counts.
enum Tallied {
    Counts(Counts),
    /// An edit, which counts by what it adds to the text before it.
    Edit(Edit),
}

impl<'a> Tally<'a> {
    pub fn new(
        rules: &'a Rules,
        kind: RoomKind,
        me: Me<'a>,
        room_id: &'a RoomId,
        matcher: &'a Matcher,
    ) -> Self {
        let mut hasher = DefaultHasher::new();
        (rules.generation, me.display_name).hash(&mut hasher);
        Self {
            rules,
            kind,
            me,
            room_id,
            matcher,
            key: hasher.finish(),
        }
    }

    fn counts(&self, traits: Option<&Traits>, message: bool) -> Counts {
        let effect = traits
            .map(|traits| matching::effect(self.rules, self.room_id, self.kind, traits))
            .unwrap_or_default();
        Counts {
            messages: u32::from(message),
            notifications: u32::from(effect.counted),
            mentions: u32::from(effect.special),
        }
    }

    /// What an event someone else sent adds to the counts.
    fn event(&self, event: &TimelineEvent, peek: &Peek) -> Tallied {
        let message = is_message(peek);
        if peek.kind == "m.room.encrypted" {
            // Sealed: only the homeserver's push rules know what it is.
            let actions = event.push_actions().unwrap_or_default();
            return Tallied::Counts(Counts {
                messages: u32::from(message),
                notifications: u32::from(actions.iter().any(|a| a.should_notify())),
                mentions: u32::from(actions.iter().any(|a| a.is_highlight())),
            });
        }
        if peek.unsigned.redacted_because.is_some() || !matching::notifying_type(&peek.kind) {
            return Tallied::Counts(Counts {
                messages: u32::from(message),
                ..Counts::default()
            });
        }
        let Some(event_id) = event.event_id() else {
            return Tallied::Counts(Counts::default());
        };
        let relation = peek.content.relates_to.as_ref();
        if relation.and_then(|r| r.rel_type.as_deref()) == Some("m.replace") {
            let target = relation
                .and_then(|r| r.event_id.as_deref())
                .and_then(|id| OwnedEventId::try_from(id).ok());
            let content = full_content(event);
            return match (target, peek.origin_server_ts, content) {
                (Some(target), Some(ts), Some(content)) => Tallied::Edit(Edit {
                    id: event_id.to_owned(),
                    target,
                    sender: peek.sender.clone(),
                    ts,
                    event_type: peek.kind.clone(),
                    content,
                }),
                _ => Tallied::Counts(Counts::default()),
            };
        }
        let traits = self.matcher.traits(event_id, self.key, || {
            let content = full_content(event)?;
            matching::traits(&peek.kind, &content, None, &self.me, self.rules)
        });
        Tallied::Counts(self.counts(traits.as_ref(), message))
    }

    /// What edits add to the counts: an edit counts by what it adds that
    /// names the user, against the text before it.
    async fn edits(&self, cache: &RoomEventCache, edits: Vec<Edit>) -> Counts {
        let mut counts = Counts::default();
        for edit in edits {
            let traits = match self.matcher.known(&edit.id, self.key) {
                Some(traits) => traits,
                None => {
                    let previous = revision_before(
                        cache,
                        &edit.target,
                        &edit.id,
                        &edit.sender,
                        edit.ts,
                        msgtype_of_replacement(&edit.content),
                        true,
                    )
                    .await;
                    let traits = previous.as_ref().and_then(|previous| {
                        matching::traits(
                            &edit.event_type,
                            &edit.content,
                            Some(previous),
                            &self.me,
                            self.rules,
                        )
                    });
                    // Only the edit of a known message is worth keeping:
                    // the message may come in later.
                    if previous.is_some() {
                        self.matcher.keep(&edit.id, self.key, traits.clone());
                    }
                    traits
                }
            };
            counts = counts.plus(self.counts(traits.as_ref(), false));
        }
        counts
    }
}

/// The content of an event, decrypted.
fn full_content(event: &TimelineEvent) -> Option<serde_json::Value> {
    #[derive(Deserialize)]
    struct Content {
        #[serde(default)]
        content: serde_json::Value,
    }
    event
        .raw()
        .deserialize_as_unchecked::<Content>()
        .ok()
        .map(|c| c.content)
}

/// The message an event with this content edits, if it is an edit.
pub(crate) fn edited(content: &serde_json::Value) -> Option<OwnedEventId> {
    let relation = content.get("m.relates_to")?;
    if relation.get("rel_type")?.as_str()? != "m.replace" {
        return None;
    }
    OwnedEventId::try_from(relation.get("event_id")?.as_str()?).ok()
}

/// The content of the message as it read before an edit, from the room's
/// event cache, unless a later edit of the sender's replaced it already;
/// see `revision_before`. For a notification about the edit.
pub(crate) async fn revision_before_edit(
    room: &Room,
    target: &EventId,
    edit_id: &str,
    sender: &str,
    edit: &TimelineEvent,
) -> Option<serde_json::Value> {
    let ts = ts_of(edit)?;
    let edit_id = OwnedEventId::try_from(edit_id).ok()?;
    let msgtype = full_content(edit)
        .and_then(|content| msgtype_of_replacement(&content).map(ToOwned::to_owned));
    let (cache, _handles) = crate::util::room_event_cache(room).await?;
    revision_before(
        &cache,
        target,
        &edit_id,
        sender,
        ts,
        msgtype.as_deref(),
        false,
    )
    .await
}

/// The `msgtype` an edit gives the message.
fn msgtype_of_replacement(content: &serde_json::Value) -> Option<&str> {
    content.get("m.new_content")?.get("msgtype")?.as_str()
}

/// The content of the message as it read before the edit: the latest
/// earlier edit by the same sender, or the message itself. `None` when the
/// message is not known, was removed, is someone else's, or the edit gives
/// it another `msgtype`; and, unless `superseded` is allowed, when a later
/// edit of the sender's replaces this one: what it adds is no news then.
async fn revision_before(
    cache: &RoomEventCache,
    target: &EventId,
    edit_id: &EventId,
    sender: &str,
    edit_ts: u64,
    msgtype: Option<&str>,
    superseded: bool,
) -> Option<serde_json::Value> {
    let (original, related) = cache
        .find_event_with_relations(target, Some(vec![RelationType::Replacement]))
        .await
        .ok()??;
    let original_peek = peek(&original)?;
    if original_peek.sender != sender || original_peek.unsigned.redacted_because.is_some() {
        return None;
    }
    let original_content = full_content(&original)?;
    if original_content.get("msgtype").and_then(|t| t.as_str()) != msgtype {
        return None;
    }
    let edits: Vec<_> = related
        .iter()
        .filter(|event| event.event_id() != Some(edit_id))
        .filter_map(|event| Some((peek(event)?, event)))
        .filter(|(peek, _)| peek.sender == sender && peek.unsigned.redacted_because.is_none())
        .collect();
    let later = |ts: Option<u64>| ts.is_some_and(|ts| ts >= edit_ts);
    if !superseded && edits.iter().any(|(peek, _)| later(peek.origin_server_ts)) {
        return None;
    }
    let earlier = edits
        .iter()
        .filter(|(peek, _)| peek.origin_server_ts.is_some_and(|ts| ts < edit_ts))
        .max_by_key(|(peek, _)| peek.origin_server_ts)
        .map(|(_, event)| *event);
    match earlier {
        Some(event) => full_content(event)?.get("m.new_content").cloned(),
        None => Some(original_content),
    }
}

/// Where marking a room as read puts its marks, from the room's events newest
/// first: the read receipt on the newest event, thread replies included (a
/// receipt for the room as a whole marks everything before it read, its
/// threads too, as other clients mark a room read), and the fully-read marker
/// on the newest event of the room's own timeline, which a thread reply is not
/// part of.
pub(crate) fn read_marks<'a>(
    newest_first: impl IntoIterator<Item = &'a TimelineEvent>,
) -> ReadMarks {
    let mut marks = ReadMarks::default();
    for event in newest_first {
        let Some(event_id) = event.event_id() else {
            continue;
        };
        marks.receipt.get_or_insert_with(|| event_id.to_owned());
        if peek(event).is_some_and(|peek| thread_root(&peek).is_none()) {
            marks.fully_read = Some(event_id.to_owned());
            break;
        }
    }
    marks
}

/// Where marking a room as read puts its read receipt and its fully-read
/// marker.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct ReadMarks {
    pub receipt: Option<OwnedEventId>,
    pub fully_read: Option<OwnedEventId>,
}

/// What marking a room as read is to do.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum MarkRead {
    /// Nothing is unread: no marks are sent.
    Nothing,
    /// Send these marks.
    Marks(ReadMarks),
    /// The room is unread, but none of its events can carry a receipt.
    NoTarget,
}

/// A room's events, as marking it read finds its marks among them.
pub(crate) trait ReadSource {
    /// The marks the events held now give.
    async fn held(&self) -> ReadMarks;
    /// Brings older events in (a request to the homeserver, unless they are
    /// stored); false once there are none.
    async fn page_back(&self) -> bool;
}

/// How many pages of history marking a room as read fetches at most, and
/// how many events each asks for. Pages can come back empty and still lead
/// further (a homeserver leaves out what it filters, as the events of
/// ignored users), so this bounds the pages, not the events.
const READ_PAGES: usize = 5;
const READ_PAGE: u16 = 20;

/// Finds where marking a room as read puts its marks: on what is held, the
/// newest the sync and the event cache have; only when that is not enough,
/// on what paging back brings in. Paged events go before the held ones, so a
/// mark never lands on an event older than what the sync delivered. A room
/// with nothing unread makes no request at all.
pub(crate) async fn mark_read(unread: bool, source: &impl ReadSource) -> MarkRead {
    if !unread {
        return MarkRead::Nothing;
    }
    let mut marks = source.held().await;
    for _ in 0..READ_PAGES {
        // The receipt alone could do, but a room that holds only thread
        // replies also wants its own timeline's marker.
        if marks.receipt.is_some() && marks.fully_read.is_some() {
            break;
        }
        if !source.page_back().await {
            marks = source.held().await;
            break;
        }
        marks = source.held().await;
    }
    if marks.receipt.is_none() {
        return MarkRead::NoTarget;
    }
    MarkRead::Marks(marks)
}

/// A room's events as the event cache holds them.
pub(crate) struct HeldEvents<'a> {
    pub room: &'a Room,
    pub cache: &'a RoomEventCache,
}

impl ReadSource for HeldEvents<'_> {
    async fn held(&self) -> ReadMarks {
        let mut newest_first = Vec::new();
        let _ = self
            .cache
            .rfind_map_event_in_memory_by(|event| {
                newest_first.push(event.clone());
                // Older events don't change the marks.
                peek(event)
                    .filter(|peek| thread_root(peek).is_none() && event.event_id().is_some())
                    .map(|_| ())
            })
            .await;
        let mut marks = read_marks(&newest_first);
        // A message this device sent, before the event cache has the
        // homeserver's copy of it.
        if let LatestEventValue::LocalHasBeenSent { event_id, .. } = self.room.latest_event()
            && !holds(self.cache, &event_id).await
        {
            marks.receipt = Some(event_id);
        }
        marks
    }

    async fn page_back(&self) -> bool {
        match self.cache.pagination().run_backwards_once(READ_PAGE).await {
            Ok(outcome) => !outcome.reached_start,
            Err(error) => {
                tracing::debug!(%error, "could not fetch history to mark the room as read");
                false
            }
        }
    }
}

/// Up to where the account has read, as the time of the last event read: the
/// later of its public and private receipts of one kind. Times stand in for
/// positions because the event a receipt names is not always held in memory.
async fn read_up_to(
    room: &Room,
    cache: &RoomEventCache,
    thread: &ReceiptThread,
    user: &UserId,
) -> Option<u64> {
    let mut up_to = None;
    for receipt_type in [ReceiptType::Read, ReceiptType::ReadPrivate] {
        let Ok(Some((event_id, receipt))) =
            room.load_user_receipt(receipt_type, thread, user).await
        else {
            continue;
        };
        let event_ts = match cache.find_event(&event_id).await {
            Ok(Some(event)) => ts_of(&event),
            _ => None,
        };
        up_to = up_to.max(event_ts.or(receipt.ts.map(|ts| ts.0.into())));
    }
    up_to
}

/// A reply in a thread, as the scan found it.
struct Reply {
    ts: u64,
    own: bool,
    /// What it adds to the counts when it is unread.
    counts: Counts,
}

/// Counts the thread replies the account has not read, among the events held
/// in memory; `None` when none is held. A reply is read when it is no later
/// than the room's unthreaded receipt, the thread's own receipt, or the
/// account's own latest reply in the thread.
async fn thread_counts(room: &Room, cache: &RoomEventCache, tally: &Tally<'_>) -> Option<Counts> {
    let user = room.own_user_id();

    // The replies held in memory come first: most rooms have none, and then
    // no receipt needs to be read from the store.
    let mut threads: BTreeMap<OwnedEventId, Vec<Reply>> = BTreeMap::new();
    let mut scanned = 0;
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            scanned += 1;
            if scanned > SCAN_LIMIT {
                return Some(());
            }
            let peek = peek(event)?;
            let ts = peek.origin_server_ts?;
            let root = thread_root(&peek)?;
            let own = peek.sender == user.as_str();
            let counts = match tally.event(event, &peek) {
                Tallied::Counts(counts) if !own => counts,
                _ => Counts::default(),
            };
            threads
                .entry(root)
                .or_default()
                .push(Reply { ts, own, counts });
            None
        })
        .await;

    let mut counts = Counts::default();
    if threads.is_empty() {
        return None;
    }
    // A receipt for the room as a whole covers the thread replies before it.
    let room_read = read_up_to(room, cache, &ReceiptThread::Unthreaded, user).await;
    for (root, replies) in threads {
        let own_latest = replies.iter().filter(|r| r.own).map(|r| r.ts).max();
        let thread_read = read_up_to(room, cache, &ReceiptThread::Thread(root.clone()), user).await;
        let read = own_latest.max(thread_read).max(room_read);
        for reply in &replies {
            if !reply.own && read.is_none_or(|read| reply.ts > read) {
                counts = counts.plus(reply.counts);
            }
        }
    }
    Some(counts)
}

/// The receipt for the room as a whole that is furthest on, among those
/// whose event is held in memory: the account's stored receipts and the one
/// the SDK counts from. `Some(time)` when it names a thread reply.
///
/// An unthreaded receipt on a thread reply marks everything before it read,
/// threads and the room's own timeline alike. Marking a room as read here
/// and in other clients (Element) puts one there, and so does Continuwuity,
/// which keeps one receipt per user and drops its thread. The SDK counts the
/// room's own timeline only from a receipt on an event of that timeline, and
/// otherwise counts every message it holds.
async fn receipt_on_thread_reply(room: &Room, cache: &RoomEventCache) -> Option<u64> {
    let user = room.own_user_id();
    let mut wanted: HashSet<OwnedEventId> = HashSet::new();
    for receipt_type in [ReceiptType::Read, ReceiptType::ReadPrivate] {
        for thread in [ReceiptThread::Unthreaded, ReceiptThread::Main] {
            if let Ok(Some((event_id, _))) = room
                .load_user_receipt(receipt_type.clone(), &thread, user)
                .await
            {
                wanted.insert(event_id);
            }
        }
    }
    if let Some(active) = room.read_receipts().latest_active {
        wanted.insert(active.event_id);
    }
    if wanted.is_empty() {
        return None;
    }
    // (time, is a thread reply) of each receipt found.
    let mut found: Vec<(u64, bool)> = Vec::new();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            let event_id = event.event_id()?;
            if wanted.remove(event_id)
                && let Some(peek) = peek(event)
                && let Some(ts) = peek.origin_server_ts
            {
                found.push((ts, thread_root(&peek).is_some()));
            }
            wanted.is_empty().then_some(())
        })
        .await;
    // The furthest on wins; on a tie, the SDK's own count stands.
    let (ts, reply) = found.into_iter().max_by_key(|&(ts, reply)| (ts, !reply))?;
    reply.then_some(ts)
}

/// Counts the room's own timeline after the given time, among the events
/// held in memory, as the SDK counts from a receipt: back to the account's
/// own latest message at most, which is read by having been written.
async fn main_counts_after(
    room: &Room,
    cache: &RoomEventCache,
    read: u64,
    tally: &Tally<'_>,
) -> Counts {
    let user = room.own_user_id().as_str();
    let mut counts = Counts::default();
    let mut edits = Vec::new();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            let peek = peek(event)?;
            if thread_root(&peek).is_some() {
                return None;
            }
            let ts = peek.origin_server_ts?;
            if ts <= read || peek.sender == user {
                return Some(());
            }
            match tally.event(event, &peek) {
                Tallied::Counts(more) => counts = counts.plus(more),
                Tallied::Edit(edit) => edits.push(edit),
            }
            None
        })
        .await;
    counts.plus(tally.edits(cache, edits).await)
}

/// What is unread in a room, each event counted by the rules
/// (`Tally`), before the rules of the room as a whole (`apply`): the room's
/// own timeline after the read receipt the SDK counts from, and the unread
/// thread replies. While the room is behind, the homeserver's counts and the
/// highest count shown since the room was last caught up are floors.
/// `chase`: fetch the history back to the read receipt when the room is
/// behind (not for a muted room, whose count nobody sees).
pub(crate) async fn counts(
    room: &Room,
    chases: &Chases,
    rules: &Rules,
    kind: RoomKind,
    chase: bool,
) -> Counts {
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return sdk_counts(room);
    };
    let name = chases.matcher.name(room).await;
    let me = Me {
        user_id: room.own_user_id(),
        display_name: name.as_deref(),
    };
    let tally = Tally::new(rules, kind, me, room.room_id(), &chases.matcher);
    // Most rooms hold no thread reply, and then no receipt can name one.
    let threads = thread_counts(room, &cache, &tally).await;
    if threads.is_some()
        && let Some(read) = receipt_on_thread_reply(room, &cache).await
    {
        return main_counts_after(room, &cache, read, &tally)
            .await
            .plus(threads.unwrap_or_default());
    }
    // The SDK counts from the event its read receipt names, among the events
    // it holds in memory. After a gap in the sync (the device was off, asleep
    // or offline, or a busy room got more than a sync brings back), the SDK
    // keeps only the newest events in memory, so that event is not among
    // them, and from the next event on it counts only what came since the
    // gap: too few. The history back to the receipt is fetched; until it is
    // there, the room is behind.
    let mut snapshot = snapshot(room, &cache, &tally).await;
    let edits = std::mem::take(&mut snapshot.edits);
    let counts = snapshot
        .counts
        .plus(tally.edits(&cache, edits).await)
        .plus(threads.unwrap_or_default());
    let room_id = room.room_id();
    let Some(receipt) = snapshot.receipt else {
        // No receipt at all: everything held counts, and more may come.
        return counts.at_least(chases.server_floor(room, None));
    };
    if snapshot.held {
        let encrypted = room.encryption_state().is_encrypted();
        let shown = chases.held(
            room_id,
            &receipt,
            counts,
            snapshot.newest.as_deref(),
            encrypted,
        );
        return chases.floor(room_id, &receipt, shown, true);
    }
    if chase {
        chases.start(room_id, &receipt, cache.clone());
    }
    let counts = counts.at_least(chases.server_floor(room, Some(&receipt)));
    chases.floor(room_id, &receipt, counts, false)
}

/// The SDK's counts of the room's own timeline.
fn sdk_counts(room: &Room) -> Counts {
    Counts {
        messages: clamp_u32(room.num_unread_messages()),
        notifications: clamp_u32(room.num_unread_notifications()),
        mentions: clamp_u32(room.num_unread_mentions()),
    }
}

/// A room's counts and events as the event cache held them at one moment.
struct Snapshot {
    /// The counts of the room's own timeline after the receipt, or of
    /// everything held when the receipt is not.
    counts: Counts,
    /// Edits among those events, to be counted against the text before them.
    edits: Vec<Edit>,
    /// The read receipt the SDK counts from.
    receipt: Option<OwnedEventId>,
    /// The newest event held.
    newest: Option<OwnedEventId>,
    /// The receipt's event is held in memory, and with it the history from
    /// there to the newest event: when a sync skips events, the SDK puts a
    /// gap after what it held and unloads everything before the gap, and
    /// paging back fills the gap before it loads older events again. A
    /// message of the account's own reads what came before it, as a receipt
    /// does.
    held: bool,
}

/// Counts the room's own timeline after the read receipt, and finds whether
/// the receipt's event is held, all at once. The SDK chooses its receipt
/// while it changes the events it holds, under the lock that a look at
/// those events takes too: read under that lock, the receipt belongs to the
/// events looked at. Read apart, a gap that unloads the history, or a page
/// that brings the receipt in, could fall between them.
async fn snapshot(room: &Room, cache: &RoomEventCache, tally: &Tally<'_>) -> Snapshot {
    let user = room.own_user_id().as_str();
    let mut snapshot = Snapshot {
        counts: Counts::default(),
        edits: Vec::new(),
        receipt: None,
        newest: None,
        held: false,
    };
    let mut first = true;
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            if first {
                first = false;
                snapshot.receipt = room.read_receipts().latest_active.map(|r| r.event_id);
                snapshot.newest = event.event_id().map(ToOwned::to_owned);
            }
            if snapshot.receipt.is_some() && event.event_id() == snapshot.receipt.as_deref() {
                snapshot.held = true;
                return Some(());
            }
            let peek = peek(event)?;
            // Thread replies are counted with their threads.
            if thread_root(&peek).is_some() {
                return None;
            }
            if peek.sender == user {
                snapshot.held = snapshot.receipt.is_some();
                return Some(());
            }
            match tally.event(event, &peek) {
                Tallied::Counts(more) => snapshot.counts = snapshot.counts.plus(more),
                Tallied::Edit(edit) => snapshot.edits.push(edit),
            }
            None
        })
        .await;
    if first {
        // Nothing held at all.
        snapshot.receipt = room.read_receipts().latest_active.map(|r| r.event_id);
    }
    snapshot
}

/// The homeserver's counts. Synapse's sliding sync does not give any: they
/// are always zero there.
fn server_counts(room: &Room) -> Counts {
    let server = room.unread_notification_counts();
    let notifications = clamp_u32(server.notification_count);
    Counts {
        messages: notifications,
        notifications,
        mentions: clamp_u32(server.highlight_count),
    }
}

/// The unread state of a room as the protocol carries it.
pub(crate) async fn unread(room: &Room, rules: &Rules, chases: &Chases, kind: RoomKind) -> Unread {
    let server = room.unread_notification_counts();
    let muted = rules
        .rooms
        .get(room.room_id().as_str())
        .is_some_and(|rule| rule.muted);
    let counts = counts(room, chases, rules, kind, !muted).await;
    let marked_unread = room.is_marked_unread();
    let shown = apply(rules, room.room_id().as_str(), kind, counts, marked_unread);
    Unread {
        messages: counts.messages,
        notifications: shown.notifications,
        mentions: shown.mentions,
        muted: shown.muted,
        local: shown.local,
        server: ServerUnread {
            notifications: clamp_u32(server.notification_count),
            highlights: clamp_u32(server.highlight_count),
        },
        marked_unread,
    }
}

/// Whether the event is among those the event cache holds in memory.
///
/// Held means the history from it to the newest event is complete: when a
/// sync skips events, the SDK puts a gap after what it held and unloads
/// everything before the gap, and paging back fills the gap before it loads
/// older events again.
async fn holds(cache: &RoomEventCache, event_id: &EventId) -> bool {
    matches!(
        cache
            .rfind_map_event_in_memory_by(|event| (event.event_id() == Some(event_id)).then_some(()))
            .await,
        Ok(Some(()))
    )
}

/// How many events of history are fetched at most to reach a read receipt.
const CHASE_EVENTS: usize = 2000;
/// How many events one page asks for. Homeservers may send fewer.
const CHASE_PAGE: u16 = 100;
/// How many pages are asked for at most to reach a read receipt. Pages can
/// hold no events at all: the SDK loads what it stored in pieces, one per
/// sync, and a piece can be empty once the events in it came again with a
/// later page; so the limit that matters is the one on events.
const CHASE_PAGES: usize = 200;
/// How many times a room is paged back to the same receipt at most in a
/// run. Every gap in the sync unloads the history again, so a room that
/// stays unread can need it more than once; this only stops a room that
/// keeps losing it from paging back for ever.
const CHASES_PER_RECEIPT: u32 = 30;
/// How many rooms are paged back to their receipts at once.
const CHASES_AT_ONCE: usize = 4;
/// How long a room waits after paging back failed before it is tried
/// again.
const RETRY_AFTER: Duration = Duration::from_secs(10);
/// After how many more syncs with rooms in them the homeserver's count stops
/// being a floor in a room it said nothing more about. A homeserver that
/// counted messages it had not delivered yet delivers them with the next
/// sync; a count still higher than the room's after that is not about
/// messages to come (a message the homeserver counted was redacted, or its
/// rules differ from the SDK's).
const SENT_FOR_SYNCS: u64 = 2;

/// The homeserver's counts of a room as a sync brought them, with where the
/// room was then.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Sent {
    counts: Counts,
    /// The newest event the syncs had delivered when the counts came.
    /// Homeservers can count events they deliver only with a later sync:
    /// the counts include what comes after this event, not only what came
    /// before it.
    at: Option<OwnedEventId>,
    /// The read receipt the room had when they came. Counts from before the
    /// receipt moved are not about it.
    receipt: Option<OwnedEventId>,
    /// The sync they came with.
    sync: u64,
}

impl Sent {
    /// Takes in what a sync said about a room: the counts it gave, the newest
    /// event it delivered, if any, and the room's receipt after it. Counts
    /// that came again with no new event are the same counts, as old as the
    /// first time and about the same receipt.
    fn update(
        sent: Option<&Sent>,
        counts: Counts,
        newest: Option<OwnedEventId>,
        receipt: Option<OwnedEventId>,
        sync: u64,
    ) -> Sent {
        let at = newest.or_else(|| sent.and_then(|sent| sent.at.clone()));
        match sent {
            Some(sent) if sent.at == at && sent.counts == counts => sent.clone(),
            _ => Sent {
                counts,
                at,
                receipt,
                sync,
            },
        }
    }
}

/// The counts to show for a room whose history is held back to the receipt
/// (`own`), given what the homeserver last sent and what it was found to
/// count beyond the room before (`excess`); and the excess, if it is found
/// now.
///
/// The homeserver's counts stay a floor for as long as the newest event held
/// is the one that was newest when they came: they may include events that
/// come only with the next sync, and the room's own count catches up when
/// those arrive. They are no floor once later events are held, nor in an
/// encrypted room, where the homeserver counts events the rules leave out
/// and cannot see mentions, nor once the receipt has moved since they came
/// (a room marked as read). Counts still above the room's after
/// `SENT_FOR_SYNCS` more syncs are not about events to come: what they count
/// beyond the room becomes the excess, taken off later counts until the
/// receipt moves.
fn held_counts(
    own: Counts,
    receipt: &EventId,
    sent: Option<&Sent>,
    excess: Counts,
    newest: Option<&EventId>,
    sync: u64,
    encrypted: bool,
) -> (Counts, Option<Counts>) {
    let Some(sent) = sent.filter(|_| !encrypted) else {
        return (own, None);
    };
    if sent.at.is_none() || sent.at.as_deref() != newest || sent.receipt.as_deref() != Some(receipt)
    {
        return (own, None);
    }
    let floor = sent.counts.minus(excess);
    if own.covers(floor) {
        return (own, None);
    }
    if sync >= sent.sync + SENT_FOR_SYNCS {
        return (own, Some(excess.plus(floor.minus(own))));
    }
    (own.at_least(floor), None)
}

/// How paging a room back to a receipt went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Chase {
    Running {
        tries: u32,
    },
    /// It reached the receipt, or failed and may be tried again.
    Ended {
        tries: u32,
    },
    /// The receipt is further back than a chase fetches, or not in the
    /// room's history at all.
    GaveUp,
}

/// Fetches the history of rooms back to their read receipts, and keeps
/// their counts from going down while it comes in.
///
/// The SDK can do this by itself (automatic back-pagination), but it then
/// pages back every room without a receipt as well, and with it turned on
/// thread summaries were seen to go missing; so the backend fetches only
/// what the counts need.
pub(crate) struct Chases {
    /// Per room: the receipt it was last paged back to, and how that went.
    chased: Arc<Mutex<HashMap<OwnedRoomId, (OwnedEventId, Chase)>>>,
    /// Per room: its read receipt, and the counts last shown for it while
    /// the receipt was held, or the highest shown since.
    floors: Mutex<HashMap<OwnedRoomId, (OwnedEventId, Counts)>>,
    /// Per room: the homeserver's counts as the syncs of this run brought
    /// them.
    sent: Mutex<HashMap<OwnedRoomId, Sent>>,
    /// Per room: what the homeserver was found to count beyond the room, for
    /// the read receipt it was found with.
    excess: Mutex<HashMap<OwnedRoomId, (OwnedEventId, Counts)>>,
    /// How many syncs with rooms in them have been taken in.
    syncs: AtomicU64,
    /// Rooms a sync brought, once their counts from it are taken in; `None`
    /// when syncs were missed.
    synced: broadcast::Sender<Option<Vec<OwnedRoomId>>>,
    /// What events were found to be by the rules, and the account's names.
    pub matcher: Matcher,
    /// At most this many rooms are paged back at once: at the start of a
    /// large account, many rooms can be behind.
    running: Arc<Semaphore>,
    /// A room whose paging back has ended, to be counted again.
    ended: broadcast::Sender<OwnedRoomId>,
}

impl Default for Chases {
    fn default() -> Self {
        Self {
            chased: Arc::default(),
            floors: Mutex::default(),
            sent: Mutex::default(),
            excess: Mutex::default(),
            syncs: AtomicU64::default(),
            synced: broadcast::channel(64).0,
            matcher: Matcher::default(),
            running: Arc::new(Semaphore::new(CHASES_AT_ONCE)),
            ended: broadcast::channel(64).0,
        }
    }
}

impl Chases {
    /// Takes in a sync's counts: for each room, the homeserver's counts, the
    /// newest event the sync delivered and the room's receipt after it
    /// (`receipt_of`). Rooms whose counts from an earlier sync stop being a
    /// floor now are counted again too.
    fn take_in(
        &self,
        updates: &RoomUpdates,
        receipt_of: impl Fn(&RoomId) -> Option<OwnedEventId>,
    ) -> Vec<OwnedRoomId> {
        let sync = self.syncs.fetch_add(1, Ordering::Relaxed) + 1;
        let mut sent = self.sent.lock().unwrap();
        for (room_id, update) in &updates.joined {
            let counts = update.unread_notifications;
            let notifications = clamp_u32(counts.notification_count);
            let counts = Counts {
                messages: notifications,
                notifications,
                mentions: clamp_u32(counts.highlight_count),
            };
            let newest = update
                .timeline
                .events
                .iter()
                .rev()
                .find_map(|event| event.event_id().map(ToOwned::to_owned));
            let receipt = receipt_of(room_id);
            let updated = Sent::update(sent.get(room_id), counts, newest, receipt, sync);
            sent.insert(room_id.clone(), updated);
        }
        for room_id in updates.left.keys() {
            sent.remove(room_id);
        }
        let mut touched: Vec<OwnedRoomId> = updates.joined.keys().cloned().collect();
        touched.extend(
            sent.iter()
                .filter(|(room_id, s)| {
                    s.sync + SENT_FOR_SYNCS == sync
                        && s.counts != Counts::default()
                        && !updates.joined.contains_key(*room_id)
                })
                .map(|(room_id, _)| room_id.clone()),
        );
        touched
    }

    /// Forgets the homeserver's counts for a room this device has just marked
    /// as read: they were counted for the receipt before, and are no floor
    /// any more. The receipt the SDK goes by can stay where it was, as on a
    /// reply in a thread, which its receipts leave out.
    pub(crate) fn marked_read(&self, room_id: &RoomId) {
        self.sent.lock().unwrap().remove(room_id);
    }

    /// The homeserver's counts as a floor for a room that is behind: what
    /// the syncs of this run brought, less what it was found to count beyond
    /// the room; the stored counts before the first sync.
    fn server_floor(&self, room: &Room, receipt: Option<&EventId>) -> Counts {
        let sent = self.sent.lock().unwrap().get(room.room_id()).cloned();
        let Some(sent) = sent else {
            return server_counts(room);
        };
        sent.counts.minus(self.excess(room.room_id(), receipt))
    }

    /// What the homeserver was found to count beyond the room, for this
    /// receipt.
    fn excess(&self, room_id: &RoomId, receipt: Option<&EventId>) -> Counts {
        match (self.excess.lock().unwrap().get(room_id), receipt) {
            (Some((at, excess)), Some(receipt)) if at == receipt => *excess,
            _ => Counts::default(),
        }
    }

    /// The counts to show for a room whose history is held back to the
    /// receipt; see `held_counts`.
    fn held(
        &self,
        room_id: &RoomId,
        receipt: &EventId,
        own: Counts,
        newest: Option<&EventId>,
        encrypted: bool,
    ) -> Counts {
        let sent = self.sent.lock().unwrap().get(room_id).cloned();
        let excess = self.excess(room_id, Some(receipt));
        let sync = self.syncs.load(Ordering::Relaxed);
        let (shown, found) =
            held_counts(own, receipt, sent.as_ref(), excess, newest, sync, encrypted);
        if let Some(found) = found {
            self.excess
                .lock()
                .unwrap()
                .insert(room_id.to_owned(), (receipt.to_owned(), found));
        }
        shown
    }

    /// Whether the room may be paged back to the receipt now: it is not
    /// already, and the last time did not give up. Marks it as running.
    fn begin(&self, room_id: &RoomId, receipt: &EventId) -> bool {
        let mut chased = self.chased.lock().unwrap();
        let tries = match chased.get(room_id) {
            Some((at, chase)) if *at == *receipt => match *chase {
                Chase::Running { .. } | Chase::GaveUp => return false,
                Chase::Ended { tries } if tries >= CHASES_PER_RECEIPT => return false,
                Chase::Ended { tries } => tries + 1,
            },
            _ => 1,
        };
        chased.insert(
            room_id.to_owned(),
            (receipt.to_owned(), Chase::Running { tries }),
        );
        true
    }

    /// Records how paging back to the receipt went, unless the room has
    /// moved on to another receipt meanwhile.
    fn finish(
        chased: &Mutex<HashMap<OwnedRoomId, (OwnedEventId, Chase)>>,
        room_id: &RoomId,
        receipt: &EventId,
        gave_up: bool,
    ) {
        let mut chased = chased.lock().unwrap();
        if let Some((at, chase)) = chased.get_mut(room_id)
            && *at == *receipt
            && let Chase::Running { tries } = *chase
        {
            *chase = if gave_up {
                Chase::GaveUp
            } else {
                Chase::Ended { tries }
            };
        }
    }

    /// Pages the room back until the event its receipt names is held. It
    /// runs again whenever the room is behind and not being paged back: a
    /// later gap in the sync unloads the history again. The counts are
    /// worked out again as the pages come in, and once more when it ends.
    fn start(&self, room_id: &RoomId, receipt: &EventId, cache: RoomEventCache) {
        if !self.begin(room_id, receipt) {
            return;
        }
        let room_id = room_id.to_owned();
        let receipt = receipt.to_owned();
        let running = self.running.clone();
        let chased = self.chased.clone();
        let ended = self.ended.clone();
        drop(spawn(async move {
            // Without a permit (never: the semaphore is not closed), the
            // room may be tried again.
            let mut gave_up = false;
            let mut failed = false;
            if let Ok(_permit) = running.acquire_owned().await {
                gave_up = true;
                let mut fetched = 0;
                for _ in 0..CHASE_PAGES {
                    if holds(&cache, &receipt).await {
                        gave_up = false;
                        break;
                    }
                    if fetched >= CHASE_EVENTS {
                        break;
                    }
                    match cache.pagination().run_backwards_once(CHASE_PAGE).await {
                        Ok(outcome) if !outcome.reached_start => fetched += outcome.events.len(),
                        Ok(_) => break,
                        Err(error) => {
                            tracing::debug!(%error, "could not fetch history back to the read receipt");
                            // Offline, say: it may be tried again.
                            gave_up = false;
                            failed = true;
                            break;
                        }
                    }
                }
                if gave_up && holds(&cache, &receipt).await {
                    gave_up = false;
                }
            }
            if failed {
                // Not again at once: the next sync would start it straight
                // away, and the tries would be used up before the network is
                // back.
                sleep(RETRY_AFTER).await;
            }
            Self::finish(&chased, &room_id, &receipt, gave_up);
            let _ = ended.send(room_id);
        }));
    }

    /// The counts to show for a room with the given receipt. `held`: the
    /// receipt is held, so the counts are right, and they become the floor.
    /// Otherwise the room is behind, and its count is never lower than shown
    /// before for the same receipt: what the SDK counts after a gap is only
    /// what came since, and the pages fetched meanwhile come in newest first.
    /// A newer receipt (the room was read) starts afresh.
    fn floor(&self, room_id: &RoomId, receipt: &EventId, counts: Counts, held: bool) -> Counts {
        let mut floors = self.floors.lock().unwrap();
        if held {
            if counts == Counts::default() {
                floors.remove(room_id);
            } else {
                floors.insert(room_id.to_owned(), (receipt.to_owned(), counts));
            }
            return counts;
        }
        match floors.get_mut(room_id) {
            Some((at, highest)) if *at == *receipt => {
                *highest = highest.at_least(counts);
                *highest
            }
            _ => {
                floors.insert(room_id.to_owned(), (receipt.to_owned(), counts));
                counts
            }
        }
    }
}

/// Takes in the homeserver's counts that each sync brings, for as long as
/// the account runs. `updates` is subscribed to before the sync starts, so
/// that no sync is missed.
pub(super) async fn sync_task(active: Arc<Active>, mut updates: broadcast::Receiver<RoomUpdates>) {
    let chases = &active.chases;
    loop {
        match updates.recv().await {
            // Syncs of the encryption, which carry no rooms, do not count.
            Ok(updates) if updates.iter_all_room_ids().next().is_none() => {}
            Ok(updates) => {
                // The first sync of a run brings what happened while the app
                // was closed: the counts tell about that, and announcing every
                // event of it would not. Its rooms reach this before the room
                // list says the sync has been applied.
                let live = active.has_synced();
                forget_renamed(&active, &updates);
                let touched = chases.take_in(&updates, |room_id| {
                    let room = active.client.get_room(room_id)?;
                    room.read_receipts().latest_active.map(|r| r.event_id)
                });
                let _ = chases.synced.send(Some(touched));
                if live {
                    super::notifications::announce(&active, &updates).await;
                }
            }
            Err(RecvError::Lagged(missed)) => {
                // Counts that came with the missed syncs are not known: what
                // was taken in before is older than it looks, and goes. So do
                // the names, which may have changed.
                chases.syncs.fetch_add(missed, Ordering::Relaxed);
                chases.sent.lock().unwrap().clear();
                chases.matcher.forget_names();
                let _ = chases.synced.send(None);
            }
            Err(RecvError::Closed) => return,
        }
    }
}

/// Forgets the account's display name in the rooms where a sync brought a
/// member event of the account, so that the rules read the new one.
fn forget_renamed(active: &Active, updates: &RoomUpdates) {
    let own = active.user_id.as_str();
    for (room_id, update) in &updates.joined {
        let state = match &update.state {
            matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => {
                events.iter().map(|e| e.get_field::<String>("state_key"))
            }
        };
        let in_timeline = update
            .timeline
            .events
            .iter()
            .filter(|event| {
                event
                    .raw()
                    .get_field::<String>("type")
                    .ok()
                    .flatten()
                    .as_deref()
                    == Some("m.room.member")
            })
            .map(|event| event.raw().get_field::<String>("state_key"));
        let renamed = state
            .chain(in_timeline)
            .any(|key| key.ok().flatten().as_deref() == Some(own));
        if renamed {
            active.chases.matcher.forget_name(room_id);
        }
    }
}

/// Something that may have changed rooms or their counts.
pub(super) enum Touch {
    Room(OwnedRoomId),
    /// Updates were missed, or the rules changed: everything again.
    All,
}

fn rules_key(slot: &str) -> String {
    format!("unread-rules/{slot}")
}

impl Inner {
    /// The rules this device gave last time, or the defaults.
    pub(super) async fn load_unread_rules(&self) -> UnreadRules {
        match self.host.load(&rules_key(&self.slot)).await {
            Ok(Some(json)) => serde_json::from_str(&json).unwrap_or_default(),
            _ => UnreadRules::default(),
        }
    }

    pub(super) async fn set_unread_rules(&self, rules: UnreadRules) -> Result<()> {
        let active = self.active().await?;
        if active.unread_rules.borrow().rules == rules {
            return Ok(());
        }
        let json = serde_json::to_string(&rules).context("storing the unread rules")?;
        self.host
            .save(&rules_key(&self.slot), &json)
            .await
            .context("storing the unread rules")?;
        active
            .unread_rules
            .send_replace(Arc::new(Rules::new(rules)));
        Ok(())
    }

    pub(super) async fn forget_unread_rules(&self) {
        let _ = self.host.remove(&rules_key(&self.slot)).await;
    }
}

impl Active {
    pub(crate) fn rules(&self) -> Arc<Rules> {
        self.unread_rules.borrow().clone()
    }

    /// Everything that may change what a room shows in the list: its info,
    /// new events (thread replies change no room info), receipts, and the
    /// rules.
    pub(super) fn touches(&self) -> impl Stream<Item = Touch> + use<> {
        let notable = stream::unfold(
            self.client.room_info_notable_update_receiver(),
            |mut rx| async move {
                match rx.recv().await {
                    Ok(update) => Some((Touch::Room(update.room_id), rx)),
                    Err(RecvError::Lagged(_)) => Some((Touch::All, rx)),
                    Err(RecvError::Closed) => None,
                }
            },
        );
        let events = stream::unfold(
            self.client
                .event_cache()
                .map(|cache| cache.subscribe_to_room_generic_updates()),
            |rx| async move {
                let mut rx = rx?;
                match rx.recv().await {
                    Ok(update) => Some((Touch::Room(update.room_id), Some(rx))),
                    Err(RecvError::Lagged(_)) => Some((Touch::All, Some(rx))),
                    Err(RecvError::Closed) => None,
                }
            },
        );
        // Receipts, threaded ones included, arrive with the sync and change
        // nothing else the SDK reports. The rooms come once the homeserver's
        // counts in the sync are taken in.
        let synced = stream::unfold(self.chases.synced.subscribe(), |mut rx| async move {
            let touches = match rx.recv().await {
                Ok(Some(rooms)) => rooms.into_iter().map(Touch::Room).collect(),
                Ok(None) | Err(RecvError::Lagged(_)) => vec![Touch::All],
                Err(RecvError::Closed) => return None,
            };
            Some((stream::iter(touches), rx))
        })
        .flatten();
        // A room that has been paged back to its receipt.
        let caught_up = stream::unfold(self.chases.ended.subscribe(), |mut rx| async move {
            match rx.recv().await {
                Ok(room_id) => Some((Touch::Room(room_id), rx)),
                Err(RecvError::Lagged(_)) => Some((Touch::All, rx)),
                Err(RecvError::Closed) => None,
            }
        });
        let mut rules_rx = self.unread_rules.subscribe();
        rules_rx.mark_unchanged();
        let rules = stream::unfold(rules_rx, |mut rx| async move {
            rx.changed().await.ok()?;
            Some((Touch::All, rx))
        });
        let all: Vec<BoxStream<Touch>> = vec![
            boxed(notable),
            boxed(events),
            boxed(synced),
            boxed(caught_up),
            boxed(rules),
        ];
        stream::select_all(all)
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::notifications::LevelDefaults;

    use super::*;

    const GROUP: RoomKind = RoomKind {
        direct: false,
        encrypted: false,
    };
    const DM: RoomKind = RoomKind {
        direct: true,
        encrypted: true,
    };

    fn counts(notifications: u32, mentions: u32) -> Counts {
        Counts {
            messages: notifications,
            notifications,
            mentions,
        }
    }

    /// `(notifications, mentions, muted)` of a room no one marked as unread.
    fn applied(rules: &Rules, room_id: &str, kind: RoomKind, counts: Counts) -> (u32, u32, bool) {
        let shown = apply(rules, room_id, kind, counts, false);
        (shown.notifications, shown.mentions, shown.muted)
    }

    fn with_room(rule: RoomUnreadRule) -> Rules {
        Rules::new(UnreadRules {
            rooms: vec![rule],
            ..UnreadRules::default()
        })
    }

    fn room(level: Option<MessageLevel>, muted: bool) -> RoomUnreadRule {
        RoomUnreadRule {
            room_id: "!room:example.org".to_owned(),
            level,
            special: None,
            suppress_at_room: false,
            muted,
        }
    }

    fn event(json: serde_json::Value) -> TimelineEvent {
        TimelineEvent::from_plaintext(
            matrix_sdk::ruma::serde::Raw::new(&json)
                .unwrap()
                .cast_unchecked(),
        )
    }

    fn message(event_id: &str, thread: Option<&str>) -> TimelineEvent {
        let mut content = serde_json::json!({ "msgtype": "m.text", "body": "hi" });
        if let Some(root) = thread {
            content["m.relates_to"] =
                serde_json::json!({ "rel_type": "m.thread", "event_id": root });
        }
        event(serde_json::json!({
            "type": "m.room.message",
            "event_id": event_id,
            "sender": "@friend:example.org",
            "origin_server_ts": 1,
            "content": content,
        }))
    }

    fn marks(receipt: Option<&str>, fully_read: Option<&str>) -> ReadMarks {
        let id = |id: &str| OwnedEventId::try_from(id).unwrap();
        ReadMarks {
            receipt: receipt.map(id),
            fully_read: fully_read.map(id),
        }
    }

    #[test]
    fn marking_read_puts_the_receipt_on_the_newest_event_and_the_marker_on_the_room() {
        // Newest first: a thread reply after the room's own last message.
        let events = [
            message("$reply", Some("$root")),
            message("$last", None),
            message("$root", None),
        ];
        assert_eq!(read_marks(&events), marks(Some("$reply"), Some("$last")));
        // Only thread replies: the marker is to be looked for further back.
        let events = [message("$reply", Some("$root"))];
        assert_eq!(read_marks(&events), marks(Some("$reply"), None));
        // Nothing at all to mark.
        assert_eq!(read_marks(&[]), ReadMarks::default());
    }

    /// A room's events as a script: what is held, newest first, and the
    /// pages paging back brings in, each with whether more follow.
    #[derive(Default)]
    struct Scripted {
        held: std::cell::RefCell<Vec<TimelineEvent>>,
        pages: std::cell::RefCell<std::collections::VecDeque<(Vec<TimelineEvent>, bool)>>,
        requests: std::cell::Cell<usize>,
    }

    impl ReadSource for Scripted {
        async fn held(&self) -> ReadMarks {
            read_marks(self.held.borrow().iter())
        }

        async fn page_back(&self) -> bool {
            self.requests.set(self.requests.get() + 1);
            let Some((page, more)) = self.pages.borrow_mut().pop_front() else {
                return false;
            };
            // Paged events are older than everything held.
            self.held.borrow_mut().extend(page);
            more
        }
    }

    #[tokio::test]
    async fn a_read_room_is_marked_without_a_request() {
        let room = Scripted::default();
        room.pages
            .borrow_mut()
            .push_back((vec![message("$a", None)], true));
        assert_eq!(mark_read(false, &room).await, MarkRead::Nothing);
        assert_eq!(room.requests.get(), 0);
    }

    #[tokio::test]
    async fn the_held_events_are_marked_without_a_request() {
        let room = Scripted::default();
        room.held
            .borrow_mut()
            .extend([message("$new", None), message("$old", None)]);
        assert_eq!(
            mark_read(true, &room).await,
            MarkRead::Marks(marks(Some("$new"), Some("$new")))
        );
        assert_eq!(room.requests.get(), 0);
    }

    #[tokio::test]
    async fn an_empty_page_that_leads_further_is_paged_past() {
        // Nothing held yet, and the homeserver's newest page is empty (it
        // left out what it filters) but leads further.
        let room = Scripted::default();
        room.pages.borrow_mut().extend([
            (vec![], true),
            (vec![message("$b", None), message("$a", None)], true),
        ]);
        assert_eq!(
            mark_read(true, &room).await,
            MarkRead::Marks(marks(Some("$b"), Some("$b")))
        );
        assert_eq!(room.requests.get(), 2);
    }

    #[tokio::test]
    async fn a_held_event_newer_than_the_paged_ones_keeps_the_receipt() {
        // Held: the thread reply the sync delivered last. Paging back for
        // the room's own marker brings older events in.
        let room = Scripted::default();
        room.held
            .borrow_mut()
            .push(message("$reply", Some("$root")));
        room.pages
            .borrow_mut()
            .push_back((vec![message("$older", None), message("$root", None)], true));
        assert_eq!(
            mark_read(true, &room).await,
            MarkRead::Marks(marks(Some("$reply"), Some("$older")))
        );
        assert_eq!(room.requests.get(), 1);
    }

    #[tokio::test]
    async fn an_unread_room_without_events_is_not_reported_marked() {
        let room = Scripted::default();
        room.pages.borrow_mut().push_back((vec![], false));
        assert_eq!(mark_read(true, &room).await, MarkRead::NoTarget);
        // Empty pages that keep leading further stop after a few.
        let room = Scripted::default();
        room.pages
            .borrow_mut()
            .extend(std::iter::repeat_with(|| (vec![], true)).take(20));
        assert_eq!(mark_read(true, &room).await, MarkRead::NoTarget);
        assert_eq!(room.requests.get(), READ_PAGES);
    }

    #[test]
    fn a_group_room_counts_only_its_pings_by_default() {
        let rules = Rules::default();
        assert_eq!(
            applied(&rules, "!room:example.org", GROUP, counts(5, 1)),
            (1, 1, false)
        );
        assert_eq!(
            applied(&rules, "!room:example.org", GROUP, counts(5, 0)),
            (0, 0, false)
        );
    }

    #[test]
    fn every_message_in_a_direct_chat_is_a_ping() {
        let rules = Rules::default();
        assert_eq!(
            applied(&rules, "!dm:example.org", DM, counts(3, 0)),
            (3, 3, false)
        );
        // Silent still pings in a direct chat, but not in a group room.
        let silent = Rules::new(UnreadRules {
            defaults: LevelDefaults {
                encrypted_dm: MessageLevel::NotifySilent,
                room: MessageLevel::NotifySilent,
                ..UnreadRules::default().defaults
            },
            ..UnreadRules::default()
        });
        assert_eq!(
            applied(&silent, "!dm:example.org", DM, counts(3, 0)),
            (3, 3, false)
        );
        assert_eq!(
            applied(&silent, "!room:example.org", GROUP, counts(3, 0)),
            (3, 0, false)
        );
        // A direct chat that only shows as unread has no count and no ping.
        let quiet = with_room(room(Some(MessageLevel::ShowUnread), false));
        assert_eq!(
            applied(&quiet, "!room:example.org", DM, counts(3, 0)),
            (0, 0, false)
        );
    }

    #[test]
    fn a_muted_room_shows_nothing() {
        let rules = with_room(room(Some(MessageLevel::NotifyLoud), true));
        assert_eq!(
            applied(&rules, "!room:example.org", DM, counts(4, 2)),
            (0, 0, true)
        );
        // Other rooms are not affected.
        assert_eq!(
            applied(&rules, "!other:example.org", DM, counts(4, 2)),
            (4, 4, false)
        );
    }

    #[test]
    fn a_loud_room_counts_and_pings_every_message() {
        let rules = with_room(room(Some(MessageLevel::NotifyLoud), false));
        assert_eq!(
            applied(&rules, "!room:example.org", GROUP, counts(4, 1)),
            (4, 4, false)
        );
    }

    #[test]
    fn an_ignored_room_shows_its_unread_only_in_its_own_row() {
        let rules = with_room(room(Some(MessageLevel::Ignore), false));
        let shown = apply(&rules, "!room:example.org", GROUP, counts(3, 0), false);
        assert_eq!(
            (shown.notifications, shown.mentions, shown.local),
            (0, 0, true)
        );
        // A ping shows everywhere.
        let shown = apply(&rules, "!room:example.org", GROUP, counts(3, 1), false);
        assert_eq!(
            (shown.notifications, shown.mentions, shown.local),
            (1, 1, false)
        );
        // A room that only shows as unread is not local.
        let unread = with_room(room(Some(MessageLevel::ShowUnread), false));
        let shown = apply(&unread, "!room:example.org", GROUP, counts(3, 0), false);
        assert_eq!((shown.notifications, shown.local), (0, false));
    }

    #[test]
    fn a_room_marked_unread_counts_one_where_messages_are_counted() {
        let loud = with_room(room(Some(MessageLevel::NotifyLoud), false));
        let shown = apply(&loud, "!room:example.org", GROUP, Counts::default(), true);
        assert_eq!(shown.notifications, 1);
        let shown = apply(&loud, "!room:example.org", GROUP, counts(3, 0), true);
        assert_eq!(shown.notifications, 3);
        // Elsewhere it is only unread, without a count.
        let shown = apply(
            &Rules::default(),
            "!room:example.org",
            GROUP,
            Counts::default(),
            true,
        );
        assert_eq!(shown.notifications, 0);
        let muted = with_room(room(Some(MessageLevel::NotifyLoud), true));
        let shown = apply(&muted, "!room:example.org", GROUP, Counts::default(), true);
        assert_eq!((shown.notifications, shown.muted), (0, true));
    }

    #[test]
    fn a_room_behind_never_shows_less_than_before() {
        let chases = Chases::default();
        let room_id = matrix_sdk::ruma::room_id!("!room:example.org");
        let receipt = matrix_sdk::ruma::event_id!("$read:example.org");
        let other = matrix_sdk::ruma::event_id!("$later:example.org");
        // Behind from the start: the count only climbs while pages come in.
        assert_eq!(
            chases.floor(room_id, receipt, counts(14, 0), false),
            counts(14, 0)
        );
        assert_eq!(
            chases.floor(room_id, receipt, counts(3, 0), false),
            counts(14, 0)
        );
        assert_eq!(
            chases.floor(room_id, receipt, counts(20, 1), false),
            counts(20, 1)
        );
        // Caught up: the count is right, lower or not.
        assert_eq!(
            chases.floor(room_id, receipt, counts(19, 1), true),
            counts(19, 1)
        );
        // A later gap unloads the history again, and the SDK counts only
        // what came since: the count stays where it was until the history
        // is back.
        assert_eq!(
            chases.floor(room_id, receipt, counts(2, 0), false),
            counts(19, 1)
        );
        assert_eq!(
            chases.floor(room_id, receipt, counts(31, 1), false),
            counts(31, 1)
        );
        assert_eq!(
            chases.floor(room_id, receipt, counts(31, 1), true),
            counts(31, 1)
        );
        // A newer receipt (read elsewhere meanwhile) starts afresh.
        assert_eq!(
            chases.floor(room_id, other, counts(0, 0), false),
            counts(0, 0)
        );
        assert_eq!(
            chases.floor(room_id, other, counts(0, 0), true),
            counts(0, 0)
        );
        assert_eq!(
            chases.floor(room_id, other, counts(1, 0), false),
            counts(1, 0)
        );
    }

    #[test]
    fn the_homeservers_count_holds_until_later_events_arrive() {
        let at = matrix_sdk::ruma::event_id!("$at:example.org");
        let later = matrix_sdk::ruma::event_id!("$later:example.org");
        let read = matrix_sdk::ruma::event_id!("$read:example.org");
        // The sync delivered up to `$at` and counted one message more.
        let sent = Sent {
            counts: counts(122, 0),
            at: Some(at.to_owned()),
            receipt: Some(read.to_owned()),
            sync: 7,
        };
        let none = Counts::default();
        let held = |own, newest, sync, encrypted| {
            held_counts(own, read, Some(&sent), none, Some(newest), sync, encrypted)
        };
        assert_eq!(held(counts(121, 0), at, 7, false), (counts(122, 0), None));
        assert_eq!(held(counts(121, 0), at, 8, false), (counts(122, 0), None));
        // The message arrives with the next sync.
        assert_eq!(
            held(counts(122, 0), later, 8, false),
            (counts(122, 0), None)
        );
        // A count of the room's own above the homeserver's stands.
        assert_eq!(held(counts(125, 1), at, 7, false), (counts(125, 1), None));
        // In an encrypted room the homeserver's count is no floor.
        assert_eq!(held(counts(121, 0), at, 7, true), (counts(121, 0), None));
        // Nothing came after two more syncs: the homeserver counts one beyond
        // the room (a redacted message, say), and that is taken off.
        assert_eq!(
            held(counts(121, 0), at, 9, false),
            (counts(121, 0), Some(counts(1, 0)))
        );
        assert_eq!(
            held_counts(
                counts(121, 0),
                read,
                Some(&sent),
                counts(1, 0),
                Some(at),
                9,
                false
            ),
            (counts(121, 0), None)
        );
        // A count without a place in the room is no floor once it is held.
        let unplaced = Sent {
            at: None,
            ..sent.clone()
        };
        assert_eq!(
            held_counts(
                counts(121, 0),
                read,
                Some(&unplaced),
                none,
                Some(at),
                7,
                false
            ),
            (counts(121, 0), None)
        );
        // Nor are counts from before the room was marked as read.
        assert_eq!(
            held_counts(counts(0, 0), at, Some(&sent), none, Some(at), 7, false),
            (counts(0, 0), None)
        );
    }

    #[test]
    fn counts_sent_again_without_new_events_keep_their_age() {
        let at = matrix_sdk::ruma::event_id!("$at:example.org");
        let later = matrix_sdk::ruma::event_id!("$later:example.org");
        let read = || Some(matrix_sdk::ruma::event_id!("$read:example.org").to_owned());
        let moved_on = || Some(at.to_owned());
        let first = Sent::update(None, counts(3, 0), Some(at.to_owned()), read(), 1);
        assert_eq!(first.at.as_deref(), Some(at));
        // The same counts again with a typing notice, or with the receipt
        // moved: they were counted before it moved.
        let again = Sent::update(Some(&first), counts(3, 0), None, read(), 2);
        assert_eq!(again, first);
        let again = Sent::update(Some(&first), counts(3, 0), None, moved_on(), 2);
        assert_eq!(again, first);
        // New counts without new events are new.
        let raised = Sent::update(Some(&first), counts(4, 0), None, read(), 3);
        assert_eq!((raised.at.as_deref(), raised.sync), (Some(at), 3));
        // New events move the place, whatever the counts.
        let moved = Sent::update(
            Some(&raised),
            counts(4, 0),
            Some(later.to_owned()),
            read(),
            4,
        );
        assert_eq!((moved.at.as_deref(), moved.sync), (Some(later), 4));
    }

    #[test]
    fn a_room_is_paged_back_again_after_each_gap() {
        let chases = Chases::default();
        let room_id = matrix_sdk::ruma::room_id!("!room:example.org");
        let receipt = matrix_sdk::ruma::event_id!("$read:example.org");
        let other = matrix_sdk::ruma::event_id!("$later:example.org");
        assert!(chases.begin(room_id, receipt));
        // Not twice at once.
        assert!(!chases.begin(room_id, receipt));
        // Once it has reached the receipt, a later gap pages it back again.
        Chases::finish(&chases.chased, room_id, receipt, false);
        assert!(chases.begin(room_id, receipt));
        // Not after giving up on that receipt.
        Chases::finish(&chases.chased, room_id, receipt, true);
        assert!(!chases.begin(room_id, receipt));
        // A newer receipt is paged back to, and an older chase ending does
        // not count for it.
        assert!(chases.begin(room_id, other));
        Chases::finish(&chases.chased, room_id, receipt, true);
        assert!(!chases.begin(room_id, other));
        Chases::finish(&chases.chased, room_id, other, false);
        // At most so many times per receipt in a run.
        for _ in 1..CHASES_PER_RECEIPT {
            assert!(chases.begin(room_id, other));
            Chases::finish(&chases.chased, room_id, other, false);
        }
        assert!(!chases.begin(room_id, other));
    }

    #[test]
    fn rules_survive_a_round_trip_through_storage() {
        let rules = UnreadRules {
            rooms: vec![room(Some(MessageLevel::Ignore), true)],
            ..UnreadRules::default()
        };
        let json = serde_json::to_string(&rules).unwrap();
        assert_eq!(serde_json::from_str::<UnreadRules>(&json).unwrap(), rules);
    }
}
