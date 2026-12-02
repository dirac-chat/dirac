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
//!   it came and to the account's receipts (Tuwunel and Continuwuity can
//!   count messages they deliver only with the next sync), until events
//!   after that point arrive, a later sync shows they all have, or a receipt
//!   moves;
//! - counts each message as its latest edit reads, and an edit of a message
//!   read before by what it adds that the message still shows;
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
    sync::{Arc, Mutex},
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
            room::power_levels::RoomPowerLevels,
        },
    },
    sleep::sleep,
    sync::{JoinedRoomUpdate, RoomUpdates},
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
    state_key: Option<serde::de::IgnoredAny>,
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
    #[serde(rename = "m.relations", default)]
    relations: Option<PeekRelations>,
}

/// The relations the homeserver bundles with an event.
#[derive(Deserialize)]
struct PeekRelations {
    /// The latest replacement of the event, as a whole event.
    #[serde(rename = "m.replace", default)]
    replace: Option<serde_json::Value>,
}

fn peek(event: &TimelineEvent) -> Option<Peek> {
    event.raw().deserialize_as_unchecked::<Peek>().ok()
}

fn ts_of(event: &TimelineEvent) -> Option<u64> {
    peek(event).and_then(|p| p.origin_server_ts)
}

/// Whether an event is a message someone reads (or the creation of the
/// room), as opposed to an edit, a reaction or another change of state.
fn is_message(peek: &Peek) -> bool {
    let relation = peek
        .content
        .relates_to
        .as_ref()
        .and_then(|r| r.rel_type.as_deref());
    matches!(
        peek.kind.as_str(),
        "m.room.create"
            | "m.room.message"
            | "m.room.encrypted"
            | "m.sticker"
            | "m.poll.start"
            | "org.matrix.msc3381.poll.start"
            | "m.poll.end"
            | "org.matrix.msc3381.poll.end"
    ) && relation != Some("m.replace")
        && peek.unsigned.redacted_because.is_none()
}

/// Whether an event was a message before it was redacted. Tuwunel and
/// Continuwuity keep counting a redacted message until it is read.
fn redacted_message(peek: &Peek) -> bool {
    peek.unsigned.redacted_because.is_some()
        && matches!(
            peek.kind.as_str(),
            "m.room.message"
                | "m.room.encrypted"
                | "m.sticker"
                | "m.poll.start"
                | "org.matrix.msc3381.poll.start"
        )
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
    /// The room is muted: it shows nothing but whether it is unread, so
    /// nothing is matched.
    muted: bool,
    /// The room's power levels: who may notify the whole room.
    power: Option<Arc<RoomPowerLevels>>,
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
        muted: bool,
        power: Option<Arc<RoomPowerLevels>>,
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
            muted,
            power,
        }
    }

    fn counts(&self, traits: Option<&Traits>, message: bool) -> Counts {
        let effect = traits
            .map(|traits| matching::effect(self.rules, self.room_id, self.kind, traits))
            .unwrap_or_default();
        Counts {
            messages: u32::from(message || effect.unread),
            notifications: u32::from(effect.counted),
            mentions: u32::from(effect.special),
        }
    }

    /// What an event someone else sent adds to the counts. A message is
    /// counted as its latest revision (`revision`) reads, if it was edited.
    fn event(&self, event: &TimelineEvent, peek: &Peek, revision: Option<&Revision>) -> Tallied {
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
        if self.muted
            || peek.unsigned.redacted_because.is_some()
            || !matching::unread_type(&peek.kind)
        {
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
        // The traits of a message depend on which revision it shows.
        let key = match revision {
            Some(revision) => {
                let mut hasher = DefaultHasher::new();
                (self.key, &revision.id).hash(&mut hasher);
                hasher.finish()
            }
            None => self.key,
        };
        let traits = self.matcher.traits(event_id, key, || {
            let content = match revision {
                Some(revision) => revision.content.clone(),
                None => full_content(event)?,
            };
            matching::traits(&peek.kind, &content, None, &self.me, self.rules)
        });
        let traits =
            traits.map(|traits| matching::from_sender(traits, &peek.sender, self.power.as_deref()));
        Tallied::Counts(self.counts(traits.as_ref(), message))
    }

    /// What edits add to the counts: an edit counts by what it adds that
    /// names the user, against the revision before it, for as long as the
    /// latest revision still shows it. Edits of a message that is unread
    /// itself (in `counted`) add nothing: the message counts as its latest
    /// revision reads. The edits of one message count once between them,
    /// as the message they change, which goes into `counted`.
    async fn edits(
        &self,
        cache: &RoomEventCache,
        edits: Vec<Edit>,
        counted: &mut Vec<Counted>,
    ) -> Counts {
        let unread: HashSet<OwnedEventId> = counted.iter().map(|c| c.id.clone()).collect();
        let mut by_target: BTreeMap<OwnedEventId, Vec<Edit>> = BTreeMap::new();
        for edit in edits {
            if !unread.contains(&edit.target) {
                by_target.entry(edit.target.clone()).or_default().push(edit);
            }
        }
        let mut counts = Counts::default();
        for (target, edits) in by_target {
            let found = cache
                .find_event_with_relations(&target, Some(vec![RelationType::Replacement]))
                .await
                .ok()
                .flatten();
            // The message and its revisions are put in order once, however
            // many edits it has.
            let chain = found
                .as_ref()
                .and_then(|(original, related)| Chain::of(original, related));
            let mut unread = false;
            // The latest edit that counts decides whether it is a ping.
            let mut latest: Option<(&Edit, bool)> = None;
            for edit in &edits {
                let Some(traits) = self.edit_traits(chain.as_ref(), edit) else {
                    continue;
                };
                let effect = matching::effect(self.rules, self.room_id, self.kind, &traits);
                unread |= effect.unread;
                if effect.counted && latest.is_none_or(|(last, _)| edit.order() >= last.order()) {
                    latest = Some((edit, effect.special));
                }
            }
            let these = Counts {
                messages: u32::from(unread),
                notifications: u32::from(latest.is_some()),
                mentions: u32::from(latest.is_some_and(|(_, special)| special)),
            };
            counts = counts.plus(these);
            if let Some(edit) = edits.iter().max_by(|a, b| a.order().cmp(&b.order())) {
                counted.push(Counted {
                    id: target,
                    ts: edit.ts,
                    counts: these,
                    revision: Some(edit.id.clone()),
                    edit: Some((edit.sender.clone(), edit.content.clone())),
                });
            }
        }
        counts
    }

    /// What an edit adds that the message still shows.
    fn edit_traits(&self, chain: Option<&Chain>, edit: &Edit) -> Option<Traits> {
        let checked = match chain {
            Some(chain) => chain.check(edit, true),
            None => Checked::Unknown,
        };
        let (previous, after, current) = match checked {
            Checked::Invalid => return None,
            Checked::Unknown => (None, None, edit.content.get("m.new_content")?.clone()),
            Checked::Valid {
                previous,
                after,
                current,
            } => (previous, after, current),
        };
        // What an edit adds depends on the revision before it.
        let mut hasher = DefaultHasher::new();
        (self.key, &after, previous.is_some()).hash(&mut hasher);
        let traits = self.matcher.traits(&edit.id, hasher.finish(), || {
            matching::traits(
                &edit.event_type,
                &edit.content,
                previous.as_ref(),
                &self.me,
                self.rules,
            )
        })?;
        let traits = matching::from_sender(traits, &edit.sender, self.power.as_deref());
        Some(matching::retained(traits, &current, &self.me, self.rules))
    }
}

/// A later revision of a message, as a replacement gives it.
struct Revision {
    id: OwnedEventId,
    sender: String,
    ts: u64,
    kind: String,
    /// What the message reads in this revision: the edit's `m.new_content`.
    content: serde_json::Value,
}

impl Revision {
    /// The revision an event gives, with the message it edits; `None` when
    /// it is no replacement, or a removed one.
    fn of(event: &TimelineEvent, peek: &Peek) -> Option<(OwnedEventId, Revision)> {
        let relation = peek.content.relates_to.as_ref()?;
        if relation.rel_type.as_deref() != Some("m.replace")
            || peek.unsigned.redacted_because.is_some()
            || peek.state_key.is_some()
        {
            return None;
        }
        tracing::trace!(target: "dirac::cost", "revision read");
        let target = OwnedEventId::try_from(relation.event_id.as_deref()?).ok()?;
        let content = full_content(event)?
            .get("m.new_content")
            .filter(|c| c.is_object())?
            .clone();
        Some((
            target,
            Revision {
                id: event.event_id()?.to_owned(),
                sender: peek.sender.clone(),
                ts: peek.origin_server_ts?,
                kind: peek.kind.clone(),
                content,
            },
        ))
    }

    /// The latest replacement the homeserver bundled with a message, when it
    /// gave it as a whole event, as the SDK shows the message: it need not
    /// be among the events held.
    fn bundled(original: &Peek) -> Option<Revision> {
        let replace = original.unsigned.relations.as_ref()?.replace.as_ref()?;
        let raw = serde_json::value::to_raw_value(replace).ok()?;
        let event = TimelineEvent::from_plaintext(matrix_sdk::ruma::serde::Raw::from_json(raw));
        Revision::of(&event, &peek(&event)?).map(|(_, revision)| revision)
    }

    /// The order of the specification: the later by `origin_server_ts`, and
    /// of two at the same time, the one with the greater event ID.
    fn order(&self) -> (u64, &EventId) {
        (self.ts, &self.id)
    }
}

impl Edit {
    fn order(&self) -> (u64, &EventId) {
        (self.ts, &self.id)
    }
}

/// Whether an event is a replacement of another.
fn is_replacement(peek: &Peek) -> bool {
    peek.content
        .relates_to
        .as_ref()
        .and_then(|r| r.rel_type.as_deref())
        == Some("m.replace")
}

/// Whether a revision may replace a message, as the specification has it:
/// it comes from the message's sender, with the message's type; the message
/// is no state event, not removed, and no replacement itself.
fn replaces(original: &Peek, revision: &Revision) -> bool {
    revision.sender == original.sender
        && revision.kind == original.kind
        && original.state_key.is_none()
        && original.unsigned.redacted_because.is_none()
        && !is_replacement(original)
}

/// The revision a message reads as: the latest of those that may replace
/// it, in the order of the specification.
fn latest_revision<'r>(
    original: &Peek,
    revisions: impl IntoIterator<Item = &'r Revision>,
) -> Option<&'r Revision> {
    revisions
        .into_iter()
        .filter(|revision| replaces(original, revision))
        .max_by(|a, b| a.order().cmp(&b.order()))
}

/// An edit, checked against the message it edits.
pub(crate) enum Checked {
    /// The message is not held here: nothing tells whether the edit may
    /// replace it, nor what it read before.
    Unknown,
    /// The edit cannot count: it may not replace the message (the message
    /// was removed, is someone else's or of another type); or, where a later
    /// edit must not be outdone, a later revision replaced it already.
    Invalid,
    Valid {
        /// What the message read before the edit: the revision before it,
        /// or the message itself. `None` when that is not known (the message
        /// is no text message, or the edit gives it another `msgtype`).
        previous: Option<serde_json::Value>,
        /// The revision before the edit; `None` for the message itself.
        after: Option<OwnedEventId>,
        /// What it reads now: its latest revision.
        current: serde_json::Value,
    },
}

/// A message with the revisions that may replace it, in the order of the
/// specification: the held replacements, and the one the homeserver
/// bundled with it. The one rule for which edits count and which revision
/// shows, for notifications, counts and the list of what is unread alike.
struct Chain {
    original: Peek,
    /// The message's own content.
    content: Option<serde_json::Value>,
    revisions: Vec<Revision>,
}

impl Chain {
    fn of(original: &TimelineEvent, related: &[TimelineEvent]) -> Option<Chain> {
        let original_peek = peek(original)?;
        let mut revisions: Vec<Revision> = related
            .iter()
            .filter_map(|event| Revision::of(event, &peek(event)?).map(|(_, revision)| revision))
            .chain(Revision::bundled(&original_peek))
            .filter(|revision| replaces(&original_peek, revision))
            .collect();
        revisions.sort_by(|a, b| a.order().cmp(&b.order()));
        revisions.dedup_by(|a, b| a.id == b.id);
        Some(Chain {
            content: full_content(original),
            original: original_peek,
            revisions,
        })
    }

    /// The revision the message reads as.
    fn latest(&self) -> Option<&Revision> {
        self.revisions.last()
    }

    /// Checks an edit against the message and its other revisions.
    /// `superseded`: whether an edit that a later one replaced already still
    /// counts, as it does for the unread count (what it added stays while
    /// the message shows it), but not for a notification (it is no news).
    fn check(&self, edit: &Edit, superseded: bool) -> Checked {
        let Some(new_content) = edit.content.get("m.new_content").filter(|c| c.is_object()) else {
            return Checked::Invalid;
        };
        let this = Revision {
            id: edit.id.clone(),
            sender: edit.sender.clone(),
            ts: edit.ts,
            kind: edit.event_type.clone(),
            content: new_content.clone(),
        };
        if !replaces(&self.original, &this) {
            return Checked::Invalid;
        }
        let at = self
            .revisions
            .partition_point(|revision| revision.order() < this.order());
        let mut later = self.revisions[at..]
            .iter()
            .filter(|revision| revision.id != this.id);
        let latest_later = later.next_back();
        if !superseded && latest_later.is_some() {
            return Checked::Invalid;
        }
        let current = latest_later.map_or(new_content, |revision| &revision.content);
        let msgtype = |content: &serde_json::Value| {
            content
                .get("msgtype")
                .and_then(|t| t.as_str())
                .map(ToOwned::to_owned)
        };
        let earlier = self.revisions[..at].last();
        let previous = self
            .content
            .as_ref()
            .filter(|_| self.original.kind == "m.room.message")
            .filter(|original| msgtype(original) == msgtype(new_content))
            .and_then(|original| match earlier {
                Some(revision) => (msgtype(&revision.content) == msgtype(original))
                    .then(|| revision.content.clone()),
                None => Some(original.clone()),
            });
        Checked::Valid {
            previous,
            after: earlier.map(|revision| revision.id.clone()),
            current: current.clone(),
        }
    }
}

/// Checks an edit against the message it edits and that message's other
/// edits, as the event cache holds them (`found`); see `Chain::check`.
fn check_edit(
    found: Option<&(TimelineEvent, Vec<TimelineEvent>)>,
    edit: &Edit,
    superseded: bool,
) -> Checked {
    match found.and_then(|(original, related)| Chain::of(original, related)) {
        Some(chain) => chain.check(edit, superseded),
        None => Checked::Unknown,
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

/// Checks an edit that a sync brought, against the message it edits and its
/// other edits as the room's event cache holds them; see `check_edit`. For a
/// notification about the edit: an edit a later one replaced is no news.
pub(crate) async fn check_new_edit(
    room: &Room,
    target: &EventId,
    edit_id: &str,
    sender: &str,
    edit: &TimelineEvent,
) -> Checked {
    let (Some(peeked), Ok(id), Some(content)) = (
        peek(edit),
        OwnedEventId::try_from(edit_id),
        full_content(edit),
    ) else {
        return Checked::Invalid;
    };
    let Some(ts) = peeked.origin_server_ts else {
        return Checked::Invalid;
    };
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return Checked::Unknown;
    };
    let found = cache
        .find_event_with_relations(target, Some(vec![RelationType::Replacement]))
        .await
        .ok()
        .flatten();
    let edit = Edit {
        id,
        target: target.to_owned(),
        sender: sender.to_owned(),
        ts,
        event_type: peeked.kind,
        content,
    };
    check_edit(found.as_ref(), &edit, false)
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
    id: Option<OwnedEventId>,
    ts: u64,
    own: bool,
    /// It was a message before it was redacted.
    redacted: bool,
    /// The revision it was counted as.
    revision: Option<(u64, OwnedEventId)>,
    /// What it adds to the counts when it is unread.
    counts: Counts,
    /// What it adds to its thread's own count when it is unread: whether the
    /// push rules have it notify or highlight, whatever the room's level.
    pushed: Counts,
}

/// Counts the thread replies the account has not read, among those the
/// look at the room found, and gives the unread ones, with how many unread
/// replies were redacted and the counts of each thread. A reply is read when
/// it is no later than the room's unthreaded receipt, the thread's own
/// receipt, or the account's own latest reply in the thread.
async fn thread_counts(
    room: &Room,
    cache: &RoomEventCache,
    threads: BTreeMap<OwnedEventId, Vec<Reply>>,
    counted: &mut Vec<Counted>,
) -> (Counts, u32, BTreeMap<OwnedEventId, Counts>) {
    let mut counts = Counts::default();
    let mut redacted = 0;
    let mut each = BTreeMap::new();
    if threads.is_empty() {
        return (counts, redacted, each);
    }
    let user = room.own_user_id();
    // A receipt for the room as a whole covers the thread replies before it.
    let room_read = read_up_to(room, cache, &ReceiptThread::Unthreaded, user).await;
    for (root, replies) in threads {
        let own_latest = replies.iter().filter(|r| r.own).map(|r| r.ts).max();
        let thread_read = read_up_to(room, cache, &ReceiptThread::Thread(root.clone()), user).await;
        let read = own_latest.max(thread_read).max(room_read);
        let mut thread = Counts::default();
        for reply in &replies {
            if !reply.own && read.is_none_or(|read| reply.ts > read) {
                counts = counts.plus(reply.counts);
                thread = thread.plus(reply.pushed);
                redacted += u32::from(reply.redacted);
                if let Some(id) = reply.id.clone() {
                    counted.push(Counted {
                        id,
                        ts: reply.ts,
                        counts: reply.counts,
                        revision: reply.revision.as_ref().map(|(_, id)| id.clone()),
                        edit: None,
                    });
                }
            }
        }
        if thread != Counts::default() {
            each.insert(root, thread);
        }
    }
    (counts, redacted, each)
}

/// The account's read receipts for a room as a whole, public and private,
/// with the one the SDK counts from: one value that changes whenever any of
/// them moves. Counts the homeserver sent, and what was found about them,
/// hold only for the receipts they came with.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Receipts(Vec<OwnedEventId>);

impl Receipts {
    fn new(mut ids: Vec<OwnedEventId>) -> Self {
        ids.sort();
        ids.dedup();
        Self(ids)
    }

    async fn of(room: &Room) -> Self {
        tracing::trace!(target: "dirac::cost", "receipts looked up");
        let user = room.own_user_id();
        let kinds = [ReceiptType::Read, ReceiptType::ReadPrivate]
            .into_iter()
            .flat_map(|kind| {
                [
                    (kind.clone(), ReceiptThread::Unthreaded),
                    (kind, ReceiptThread::Main),
                ]
            });
        // Looked up at once: each is a read of the store.
        let found = futures_util::future::join_all(kinds.map(|(kind, thread)| async move {
            room.load_user_receipt(kind, &thread, user).await
        }))
        .await;
        let mut ids: Vec<OwnedEventId> = found
            .into_iter()
            .filter_map(|found| found.ok().flatten().map(|(event_id, _)| event_id))
            .collect();
        if let Some(active) = room.read_receipts().latest_active {
            ids.push(active.event_id);
        }
        Self::new(ids)
    }
}

/// An event of the room's own timeline, as the look at the room found it.
struct Entry {
    ts: Option<u64>,
    id: Option<OwnedEventId>,
    tallied: Tallied,
    /// It was a message before it was redacted.
    redacted: bool,
    /// The revision it was counted as.
    revision: Option<(u64, OwnedEventId)>,
}

/// A room's events as the event cache held them at one moment, looked at
/// once from the newest back.
struct Snapshot {
    /// The room's own timeline after the read receipt the SDK counts from,
    /// back to the account's own latest message, or everything held when
    /// neither is: newest first.
    main: Vec<Entry>,
    /// The thread replies among the newest `SCAN_LIMIT` events, by thread.
    replies: BTreeMap<OwnedEventId, Vec<Reply>>,
    /// The receipts of `Receipts` whose events are held: (time, names a
    /// thread reply).
    found: Vec<(u64, bool)>,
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

impl Snapshot {
    /// The time of the receipt for the room as a whole that is furthest on,
    /// when it names a thread reply.
    ///
    /// An unthreaded receipt on a thread reply marks everything before it
    /// read, threads and the room's own timeline alike. Marking a room as
    /// read here and in other clients (Element) puts one there, and so does
    /// Continuwuity, which keeps one receipt per user and drops its thread.
    /// The SDK counts the room's own timeline only from a receipt on an
    /// event of that timeline, and otherwise counts every message it holds.
    /// The receipt's event is held, so the history after it is complete.
    fn read_on_thread_reply(&self) -> Option<u64> {
        // The furthest on wins; on a tie, the SDK's own count stands.
        let (ts, reply) = self
            .found
            .iter()
            .copied()
            .max_by_key(|&(ts, reply)| (ts, !reply))?;
        reply.then_some(ts)
    }

    /// The room's own timeline: all of what was looked at, or only what came
    /// after the given time, with how many of its messages were redacted.
    /// The messages counted go into `counted`.
    fn main(&mut self, after: Option<u64>, counted: &mut Vec<Counted>) -> (Counts, Vec<Edit>, u32) {
        let mut counts = Counts::default();
        let mut edits = Vec::new();
        let mut redacted = 0;
        for Entry {
            ts,
            id,
            tallied,
            redacted: was_message,
            revision,
        } in std::mem::take(&mut self.main)
        {
            if let Some(read) = after
                && ts.is_none_or(|ts| ts <= read)
            {
                continue;
            }
            redacted += u32::from(was_message);
            match tallied {
                Tallied::Counts(more) => {
                    counts = counts.plus(more);
                    if let Some(id) = id {
                        counted.push(Counted {
                            id,
                            ts: ts.unwrap_or_default(),
                            counts: more,
                            revision: revision.map(|(_, id)| id),
                            edit: None,
                        });
                    }
                }
                Tallied::Edit(edit) => edits.push(edit),
            }
        }
        (counts, edits, redacted)
    }
}

/// Looks at the events the room holds in memory once, from the newest back:
/// the room's own timeline after the read receipt, whether the receipt's
/// event is held, the thread replies, and which of the account's receipts
/// are held. The SDK chooses its receipt while it changes the events it
/// holds, under the lock that a look at those events takes too: read under
/// that lock, the receipt belongs to the events looked at. Read apart, a gap
/// that unloads the history, or a page that brings the receipt in, could
/// fall between them.
///
/// What is worked out after the look (the receipts of single threads, the
/// text an edit replaced) cannot change what it decided about the history:
/// it only counts events that it found, and anything that changes it (a
/// receipt, an edit, a page of history) has the room counted again.
async fn snapshot(
    room: &Room,
    cache: &RoomEventCache,
    tally: &Tally<'_>,
    receipts: &Receipts,
) -> Snapshot {
    let user = room.own_user_id().as_str();
    let mut snapshot = Snapshot {
        main: Vec::new(),
        replies: BTreeMap::new(),
        found: Vec::new(),
        receipt: None,
        newest: None,
        held: false,
    };
    let mut wanted: HashSet<&EventId> = receipts.0.iter().map(AsRef::as_ref).collect();
    // The edits seen so far, newer than what comes next, by the message they
    // edit.
    let mut revisions: HashMap<OwnedEventId, Vec<Revision>> = HashMap::new();
    let mut first = true;
    let mut main_done = false;
    let mut scanned = 0;
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            if first {
                first = false;
                snapshot.receipt = room.read_receipts().latest_active.map(|r| r.event_id);
                snapshot.newest = event.event_id().map(ToOwned::to_owned);
            }
            scanned += 1;
            if main_done && scanned > SCAN_LIMIT {
                return Some(());
            }
            let peeked = peek(event);
            if let Some(event_id) = event.event_id()
                && wanted.remove(event_id)
                && let Some(ts) = peeked.as_ref().and_then(|p| p.origin_server_ts)
            {
                let reply = peeked.as_ref().is_some_and(|p| thread_root(p).is_some());
                snapshot.found.push((ts, reply));
            }
            if !main_done
                && snapshot.receipt.is_some()
                && event.event_id() == snapshot.receipt.as_deref()
            {
                snapshot.held = true;
                main_done = true;
                return None;
            }
            let peek = peeked?;
            if let Some((target, revision)) = Revision::of(event, &peek) {
                revisions.entry(target).or_default().push(revision);
            }
            let bundled = Revision::bundled(&peek);
            let held = event.event_id().and_then(|id| revisions.get(id));
            let revision = latest_revision(&peek, held.into_iter().flatten().chain(&bundled));
            let used = revision.map(|r| (r.ts, r.id.clone()));
            if let Some(root) = thread_root(&peek) {
                if scanned <= SCAN_LIMIT
                    && let Some(ts) = peek.origin_server_ts
                {
                    let own = peek.sender == user;
                    let counts = match tally.event(event, &peek, revision) {
                        Tallied::Counts(counts) if !own => counts,
                        _ => Counts::default(),
                    };
                    let pushed = if own || peek.unsigned.redacted_because.is_some() {
                        Counts::default()
                    } else {
                        let actions = event.push_actions().unwrap_or_default();
                        Counts {
                            messages: 1,
                            notifications: u32::from(actions.iter().any(|a| a.should_notify())),
                            mentions: u32::from(actions.iter().any(|a| a.is_highlight())),
                        }
                    };
                    snapshot.replies.entry(root).or_default().push(Reply {
                        id: event.event_id().map(ToOwned::to_owned),
                        ts,
                        own,
                        redacted: redacted_message(&peek),
                        revision: used,
                        counts,
                        pushed,
                    });
                }
                return None;
            }
            if main_done {
                return None;
            }
            if peek.sender == user {
                snapshot.held = snapshot.receipt.is_some();
                main_done = true;
                return None;
            }
            snapshot.main.push(Entry {
                ts: peek.origin_server_ts,
                id: event.event_id().map(ToOwned::to_owned),
                tallied: tally.event(event, &peek, revision),
                redacted: redacted_message(&peek),
                revision: used,
            });
            None
        })
        .await;
    if first {
        // Nothing held at all.
        snapshot.receipt = room.read_receipts().latest_active.map(|r| r.event_id);
    }
    // A replacement held before the message it replaces (delivered out of
    // order) was not seen yet when the message was: such a message is
    // counted again as its latest revision reads.
    let later = |id: &Option<OwnedEventId>, used: &Option<(u64, OwnedEventId)>| {
        let held = id.as_ref().and_then(|id| revisions.get(id))?;
        held.iter()
            .any(|r| {
                used.as_ref()
                    .is_none_or(|(ts, id)| (r.ts, &r.id) > (*ts, id))
            })
            .then(|| id.clone())
            .flatten()
    };
    let mut again: Vec<OwnedEventId> = snapshot
        .main
        .iter()
        .filter(|entry| matches!(entry.tallied, Tallied::Counts(_)))
        .filter_map(|entry| later(&entry.id, &entry.revision))
        .collect();
    again.extend(
        snapshot
            .replies
            .values()
            .flatten()
            .filter(|reply| !reply.own)
            .filter_map(|reply| later(&reply.id, &reply.revision)),
    );
    for id in again {
        let Ok(Some(event)) = cache.find_event(&id).await else {
            continue;
        };
        let Some(peek) = peek(&event) else {
            continue;
        };
        let bundled = Revision::bundled(&peek);
        let held = revisions.get(&id).into_iter().flatten();
        let revision = latest_revision(&peek, held.chain(&bundled));
        let Tallied::Counts(counts) = tally.event(&event, &peek, revision) else {
            continue;
        };
        let used = revision.map(|r| (r.ts, r.id.clone()));
        if let Some(entry) = snapshot
            .main
            .iter_mut()
            .find(|entry| entry.id.as_ref() == Some(&id))
        {
            entry.tallied = Tallied::Counts(counts);
            entry.revision = used.clone();
        }
        if let Some(reply) = snapshot
            .replies
            .values_mut()
            .flatten()
            .find(|reply| reply.id.as_ref() == Some(&id))
        {
            reply.counts = counts;
            reply.revision = used;
        }
    }
    snapshot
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
    counts_into(room, chases, rules, kind, chase, &mut Vec::new()).await
}

/// What is unread in each thread of a room, by the event the thread starts
/// at: the unread replies the push rules have notify or highlight, as the
/// homeserver counts a thread, whatever level the room is set to. A muted
/// room counts nothing. Threads with nothing unread are left out; the
/// replies looked at are those `counts` looks at for the room.
pub(crate) async fn thread_unread(
    room: &Room,
    chases: &Chases,
    rules: &Rules,
    kind: RoomKind,
) -> BTreeMap<OwnedEventId, Counts> {
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return BTreeMap::new();
    };
    let name = chases.matcher.name(room).await;
    let me = Me {
        user_id: room.own_user_id(),
        display_name: name.as_deref(),
    };
    let room_id = room.room_id();
    let muted = rules.room(room_id.as_str()).is_some_and(|rule| rule.muted);
    if muted {
        return BTreeMap::new();
    }
    let power = chases.matcher.power(room).await;
    let tally = Tally::new(rules, kind, me, room_id, &chases.matcher, muted, power);
    let receipts = Receipts::of(room).await;
    let snapshot = snapshot(room, &cache, &tally, &receipts).await;
    let (_, _, each) = thread_counts(room, &cache, snapshot.replies, &mut Vec::new()).await;
    each
}

/// A message found unread, with what it adds to the counts.
pub(crate) struct Counted {
    /// The message; for edits of a message read before, the message they
    /// edit.
    pub id: OwnedEventId,
    pub ts: u64,
    pub counts: Counts,
    /// The revision it reads as, if it was edited.
    pub revision: Option<OwnedEventId>,
    /// For edits of a message read before, the sender and the content of
    /// the latest.
    pub edit: Option<(String, serde_json::Value)>,
}

/// `counts`, with the messages found unread among the events held in
/// `counted`.
pub(crate) async fn counts_into(
    room: &Room,
    chases: &Chases,
    rules: &Rules,
    kind: RoomKind,
    chase: bool,
    counted: &mut Vec<Counted>,
) -> Counts {
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return sdk_counts(room);
    };
    let name = chases.matcher.name(room).await;
    let me = Me {
        user_id: room.own_user_id(),
        display_name: name.as_deref(),
    };
    let room_id = room.room_id();
    let muted = rules.room(room_id.as_str()).is_some_and(|rule| rule.muted);
    let power = chases.matcher.power(room).await;
    let tally = Tally::new(rules, kind, me, room_id, &chases.matcher, muted, power);
    let receipts = Receipts::of(room).await;
    let mut snapshot = snapshot(room, &cache, &tally, &receipts).await;
    let replies = std::mem::take(&mut snapshot.replies);
    let (threads, redacted_replies, _) = thread_counts(room, &cache, replies, counted).await;
    let encrypted = room.encryption_state().is_encrypted();
    let newest = snapshot.newest.clone();
    if let Some(read) = snapshot.read_on_thread_reply() {
        // The receipt's event is held, and the history after it with it.
        let (main, edits, redacted) = snapshot.main(Some(read), counted);
        let edits = tally.edits(&cache, edits, counted).await;
        let own = main.plus(edits).plus(threads);
        let held = Own {
            counts: own,
            redacted: redacted + redacted_replies,
        };
        return chases.held(room_id, &receipts, held, newest.as_deref(), encrypted);
    }
    let (main, edits, redacted) = snapshot.main(None, counted);
    let own = main
        .plus(tally.edits(&cache, edits, counted).await)
        .plus(threads);
    // The SDK counts from the event its read receipt names, among the events
    // it holds in memory. After a gap in the sync (the device was off, asleep
    // or offline, or a busy room got more than a sync brings back), the SDK
    // keeps only the newest events in memory, so that event is not among
    // them, and from the next event on it counts only what came since the
    // gap: too few. The history back to the receipt is fetched; until it is
    // there, the room is behind.
    let Some(receipt) = snapshot.receipt else {
        // No receipt at all: everything held counts, and more may come.
        return own.at_least(chases.server_floor(room, &receipts, encrypted));
    };
    if snapshot.held {
        let held = Own {
            counts: own,
            redacted: redacted + redacted_replies,
        };
        return chases.held(room_id, &receipts, held, newest.as_deref(), encrypted);
    }
    if chase {
        chases.start(room_id, &receipt, cache.clone());
    }
    let own = own.at_least(chases.server_floor(room, &receipts, encrypted));
    chases.floor(room_id, &receipts, own, false)
}

/// What a message as it reads now (`content`: its latest revision) adds to
/// the counts of its room, by the rules of each event.
pub(crate) async fn message_counts(
    room: &Room,
    chases: &Chases,
    rules: &Rules,
    kind: RoomKind,
    event_type: &str,
    sender: &str,
    content: &serde_json::Value,
) -> Counts {
    let name = chases.matcher.name(room).await;
    let me = Me {
        user_id: room.own_user_id(),
        display_name: name.as_deref(),
    };
    let room_id = room.room_id();
    let muted = rules.room(room_id.as_str()).is_some_and(|rule| rule.muted);
    let power = chases.matcher.power(room).await;
    let tally = Tally::new(rules, kind, me, room_id, &chases.matcher, muted, power);
    if muted || !matching::unread_type(event_type) {
        return Counts::default();
    }
    let traits = matching::traits(event_type, content, None, &tally.me, rules)
        .map(|traits| matching::from_sender(traits, sender, tally.power.as_deref()));
    tally.counts(traits.as_ref(), true)
}

/// A message as it reads now, for a list of what is unread: the event with
/// the content of its latest edit by its sender, if it has one. `None` when
/// it cannot be read here (it was not decrypted).
pub(crate) async fn as_it_reads(
    cache: &RoomEventCache,
    counted: &Counted,
) -> Option<(String, serde_json::Value)> {
    let found = cache
        .find_event_with_relations(&counted.id, Some(vec![RelationType::Replacement]))
        .await
        .ok()
        .flatten();
    let Some((event, related)) = found else {
        // An edit of a message no longer held: the edit stands for it.
        let (sender, content) = counted.edit.as_ref()?;
        let event = serde_json::json!({
            "type": "m.room.message",
            "event_id": counted.id,
            "sender": sender,
            "origin_server_ts": counted.ts,
            "content": content.get("m.new_content")?,
        });
        return Some((sender.clone(), event));
    };
    let chain = Chain::of(&event, &related)?;
    if chain.original.kind == "m.room.encrypted" {
        return None;
    }
    let mut json: serde_json::Value = event.raw().deserialize_as_unchecked().ok()?;
    if let Some(revision) = chain.latest() {
        json["content"] = revision.content.clone();
    }
    Some((chain.original.sender, json))
}

/// The messages of `counted`, all of one room, as `as_it_reads` gives them,
/// in the same order. They are looked for among the events the room holds
/// in memory in one pass, with the revisions they were counted as; only the
/// ones not found there are looked up one by one.
pub(crate) async fn as_they_read(
    cache: &RoomEventCache,
    counted: &[&Counted],
) -> Vec<Option<(String, serde_json::Value)>> {
    let mut wanted: HashSet<&EventId> = counted
        .iter()
        .flat_map(|c| std::iter::once(c.id.as_ref()).chain(c.revision.as_deref()))
        .collect();
    let mut held: HashMap<OwnedEventId, TimelineEvent> = HashMap::new();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            if let Some(id) = event.event_id()
                && wanted.remove(id)
            {
                held.insert(id.to_owned(), event.clone());
            }
            wanted.is_empty().then_some(())
        })
        .await;
    let mut read = Vec::with_capacity(counted.len());
    for counted in counted {
        let revision = counted.revision.as_ref().map(|id| held.get(id));
        let found = match (held.get(&counted.id), revision) {
            (Some(event), None) => Some(reads_as(event, None)),
            (Some(event), Some(Some(revision))) => Some(reads_as(event, Some(revision))),
            _ => None,
        };
        read.push(match found {
            Some(found) => found,
            None => as_it_reads(cache, counted).await,
        });
    }
    read
}

/// A message held in memory as it reads with `revision`, as `as_it_reads`
/// gives it.
fn reads_as(
    event: &TimelineEvent,
    revision: Option<&TimelineEvent>,
) -> Option<(String, serde_json::Value)> {
    let original = peek(event)?;
    if original.kind == "m.room.encrypted" {
        return None;
    }
    let mut json: serde_json::Value = event.raw().deserialize_as_unchecked().ok()?;
    if let Some(revision) = revision {
        let (_, revision) = Revision::of(revision, &peek(revision)?)?;
        json["content"] = revision.content;
    }
    Some((original.sender, json))
}

/// The SDK's counts of the room's own timeline.
fn sdk_counts(room: &Room) -> Counts {
    Counts {
        messages: clamp_u32(room.num_unread_messages()),
        notifications: clamp_u32(room.num_unread_notifications()),
        mentions: clamp_u32(room.num_unread_mentions()),
    }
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
    let mut counted = Vec::new();
    let counts = counts_into(room, chases, rules, kind, !muted, &mut counted).await;
    let marked_unread = room.is_marked_unread();
    let shown = apply(rules, room.room_id().as_str(), kind, counts, marked_unread);
    chases
        .shown
        .lock()
        .unwrap()
        .insert(room.room_id().to_owned(), shown.notifications);
    // Which messages count, and how they read: what the list of them shows.
    let mut hasher = DefaultHasher::new();
    for counted in &counted {
        (
            &counted.id,
            &counted.revision,
            counted.counts.notifications,
            counted.counts.mentions,
        )
            .hash(&mut hasher);
    }
    Unread {
        listed: hasher.finish() as u32,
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
/// The homeserver's counts of a room as the last sync that delivered events
/// of the room brought them, with where the room was then.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Sent {
    counts: Counts,
    /// The newest event the syncs had delivered when the counts came.
    /// Homeservers can count events they deliver only with a later sync:
    /// the counts include what comes after this event, not only what came
    /// before it.
    at: Option<OwnedEventId>,
    /// The account's receipts when they came. Counts from before a receipt
    /// moved are not about it.
    receipts: Receipts,
    /// A later sync brought the room without new events, so every event the
    /// counts are about has arrived: a homeserver delivers a room's events
    /// in order, and the next sync about the room starts where the counts
    /// were taken. Counts still above the room's are not about events to
    /// come then (rules that differ from the SDK's, say).
    settled: bool,
}

/// What one sync said about a room.
struct SentNow {
    /// The counts the sync gave.
    counts: Counts,
    /// The newest event it delivered, if it delivered any.
    newest: Option<OwnedEventId>,
    /// The account's receipts after it; `None` when they were not looked up,
    /// as for counts of zero, which are no floor.
    receipts: Option<Receipts>,
    /// The counts the room took in last: those of the latest sync that
    /// brought the room itself, not only a typing notice or account data,
    /// which come with counts of zero.
    stored: Counts,
}

impl Sent {
    /// Takes in what a sync said about a room. Counts come only with events:
    /// a sync that brings the room for its receipts, a typing notice or its
    /// account data says nothing new about them (and for the last two the
    /// SDK reports counts of zero). It still tells that the events the
    /// counts were about have arrived, unless the room was not in it at
    /// all. A moved receipt takes the counts the room has now.
    /// Counts of zero are no floor: a room the homeserver counts nothing in
    /// is not followed, and its receipts are not looked up.
    fn update(sent: Option<&Sent>, now: SentNow) -> Option<Sent> {
        let updated = match now.newest {
            Some(newest) => Sent {
                counts: now.counts,
                at: Some(newest),
                receipts: now.receipts.unwrap_or_default(),
                settled: false,
            },
            None => {
                let sent = sent?;
                match now.receipts {
                    Some(receipts) if receipts != sent.receipts => Sent {
                        counts: now.stored,
                        at: sent.at.clone(),
                        receipts,
                        settled: true,
                    },
                    _ => Sent {
                        settled: sent.settled || now.counts == now.stored,
                        ..sent.clone()
                    },
                }
            }
        };
        (updated.counts != Counts::default()).then_some(updated)
    }
}

/// What a room whose history is held back to the receipt counts itself.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct Own {
    counts: Counts,
    /// How many of the events after the receipt were messages before they
    /// were redacted. Tuwunel and Continuwuity keep counting them.
    redacted: u32,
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
/// and cannot see mentions, nor once a receipt has moved since they came (a
/// room read here or elsewhere). A redacted message the room holds unread
/// accounts for one counted beyond the room. Counts still above the room's
/// once they have settled are not about events to come: what they count
/// beyond the room becomes the excess, taken off later counts until a
/// receipt moves.
fn held_counts(
    own: Own,
    receipts: &Receipts,
    sent: Option<&Sent>,
    excess: Counts,
    newest: Option<&EventId>,
    encrypted: bool,
) -> (Counts, Option<Counts>) {
    let Own {
        counts: own,
        redacted,
    } = own;
    let Some(sent) = sent.filter(|_| !encrypted) else {
        return (own, None);
    };
    if sent.at.is_none() || sent.at.as_deref() != newest || sent.receipts != *receipts {
        return (own, None);
    }
    let floor = sent.counts.minus(excess);
    let beyond = floor.minus(own);
    let floor = floor.minus(Counts {
        messages: beyond.messages.min(redacted),
        notifications: beyond.notifications.min(redacted),
        mentions: beyond.mentions.min(redacted),
    });
    if own.covers(floor) {
        return (own, None);
    }
    if sent.settled {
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
    /// Per room: its receipts, and the counts last shown for them while the
    /// receipt was held, or the highest shown since.
    floors: Mutex<HashMap<OwnedRoomId, (Receipts, Counts)>>,
    /// Per room: the homeserver's counts as the syncs of this run brought
    /// them.
    sent: Mutex<HashMap<OwnedRoomId, Sent>>,
    /// Per room: what the homeserver was found to count beyond the room, for
    /// the receipts it was found with.
    excess: Mutex<HashMap<OwnedRoomId, (Receipts, Counts)>>,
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
    /// Per room: how many messages its count showed when it was last
    /// counted, so that a list of them looks only where there are some.
    pub shown: Mutex<HashMap<OwnedRoomId, u32>>,
}

impl Default for Chases {
    fn default() -> Self {
        Self {
            chased: Arc::default(),
            floors: Mutex::default(),
            sent: Mutex::default(),
            excess: Mutex::default(),
            synced: broadcast::channel(64).0,
            matcher: Matcher::default(),
            running: Arc::new(Semaphore::new(CHASES_AT_ONCE)),
            ended: broadcast::channel(64).0,
            shown: Mutex::default(),
        }
    }
}

impl Chases {
    /// Which rooms of a sync need their receipts looked up to take in what
    /// it said about them: those it brought counts for with events, and
    /// those whose counts it may settle or replace.
    fn want_receipts(&self, updates: &RoomUpdates) -> Vec<OwnedRoomId> {
        let sent = self.sent.lock().unwrap();
        updates
            .joined
            .iter()
            .filter(|(room_id, update)| {
                let counted = update.unread_notifications.notification_count > 0
                    || update.unread_notifications.highlight_count > 0;
                (counted && !update.timeline.events.is_empty()) || sent.contains_key(*room_id)
            })
            .map(|(room_id, _)| room_id.clone())
            .collect()
    }

    /// Takes in a sync's counts: for each room, the homeserver's counts, the
    /// newest event the sync delivered, the room's receipts after it (as
    /// `want_receipts` asked for), and the counts the room took in
    /// (`stored`). Gives the rooms to count again.
    fn take_in(
        &self,
        updates: &RoomUpdates,
        own: &UserId,
        mut receipts: HashMap<OwnedRoomId, Receipts>,
        stored: impl Fn(&RoomId) -> Counts,
    ) -> Vec<OwnedRoomId> {
        let mut sent = self.sent.lock().unwrap();
        let mut touched = Vec::new();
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
            let now = SentNow {
                counts,
                newest,
                receipts: receipts.remove(room_id),
                stored: stored(room_id),
            };
            let before = sent.get(room_id).cloned();
            let updated = Sent::update(before.as_ref(), now);
            if updated != before || may_change_counts(update, own) {
                touched.push(room_id.clone());
            }
            match updated {
                Some(updated) => sent.insert(room_id.clone(), updated),
                None => sent.remove(room_id),
            };
        }
        for room_id in updates.left.keys() {
            sent.remove(room_id);
        }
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
    /// the syncs of this run brought for the receipts the room has now, less
    /// what it was found to count beyond the room; the stored counts before
    /// a sync brought events of the room. None in an encrypted room, where
    /// the homeserver counts events the rules leave out and cannot see
    /// mentions.
    fn server_floor(&self, room: &Room, receipts: &Receipts, encrypted: bool) -> Counts {
        if encrypted {
            return Counts::default();
        }
        let excess = self.excess(room.room_id(), receipts);
        match self.sent.lock().unwrap().get(room.room_id()) {
            Some(sent) if sent.receipts == *receipts => sent.counts.minus(excess),
            Some(_) => Counts::default(),
            None => server_counts(room).minus(excess),
        }
    }

    /// What the homeserver was found to count beyond the room, for these
    /// receipts.
    fn excess(&self, room_id: &RoomId, receipts: &Receipts) -> Counts {
        match self.excess.lock().unwrap().get(room_id) {
            Some((at, excess)) if at == receipts => *excess,
            _ => Counts::default(),
        }
    }

    /// The counts to show for a room whose history is held back to the
    /// receipt; see `held_counts`. They become the floor.
    ///
    /// The SDK puts a sync's events into the event cache before it sends the
    /// sync's rooms on, so the room can be counted with events whose counts
    /// have not been taken in yet: its newest event is not the one the counts
    /// came with. The counts from before are no floor for those events, and
    /// the ones for them are on their way; until they are taken in, the
    /// count does not go down for the same receipts, and nothing is learned
    /// from it.
    fn held(
        &self,
        room_id: &RoomId,
        receipts: &Receipts,
        own: Own,
        newest: Option<&EventId>,
        encrypted: bool,
    ) -> Counts {
        let sent = self.sent.lock().unwrap().get(room_id).cloned();
        if let Some(sent) = &sent
            && newest.is_some()
            && sent.at.as_deref() != newest
        {
            let before = match self.floors.lock().unwrap().get(room_id) {
                Some((at, shown)) if at == receipts => *shown,
                _ => Counts::default(),
            };
            return own.counts.at_least(before);
        }
        let excess = self.excess(room_id, receipts);
        let (shown, found) = held_counts(own, receipts, sent.as_ref(), excess, newest, encrypted);
        if let Some(found) = found {
            self.excess
                .lock()
                .unwrap()
                .insert(room_id.to_owned(), (receipts.clone(), found));
        }
        self.floor(room_id, receipts, shown, true)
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

    /// The counts to show for a room with the given receipts. `held`: the
    /// receipt is held, so the counts are right, and they become the floor.
    /// Otherwise the room is behind, and its count is never lower than shown
    /// before for the same receipts: what the SDK counts after a gap is only
    /// what came since, and the pages fetched meanwhile come in newest first.
    /// A moved receipt (the room was read) starts afresh.
    fn floor(&self, room_id: &RoomId, receipts: &Receipts, counts: Counts, held: bool) -> Counts {
        let mut floors = self.floors.lock().unwrap();
        if held {
            if counts == Counts::default() {
                floors.remove(room_id);
            } else {
                floors.insert(room_id.to_owned(), (receipts.clone(), counts));
            }
            return counts;
        }
        match floors.get_mut(room_id) {
            Some((at, highest)) if at == receipts => {
                *highest = highest.at_least(counts);
                *highest
            }
            _ => {
                floors.insert(room_id.to_owned(), (receipts.clone(), counts));
                counts
            }
        }
    }
}

/// Takes in the homeserver's counts that each sync brings, for as long as
/// the account runs. `updates` is subscribed to before the sync starts, so
/// that no sync is missed.
/// Whether what a sync brought for a room, besides the homeserver's counts,
/// may change what the room counts: events, state, account data, or a
/// receipt of the account. A typing notice or another user's receipt
/// changes nothing, and a large account gets those all the time.
fn may_change_counts(update: &JoinedRoomUpdate, own: &UserId) -> bool {
    let state = match &update.state {
        matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => {
            events.is_empty()
        }
    };
    !update.timeline.events.is_empty()
        || !state
        || !update.account_data.is_empty()
        || update.ephemeral.iter().any(|event| {
            event.get_field::<String>("type").ok().flatten().as_deref() == Some("m.receipt")
                && event.json().get().contains(own.as_str())
        })
}

pub(super) async fn sync_task(active: Arc<Active>, mut updates: broadcast::Receiver<RoomUpdates>) {
    let chases = &active.chases;
    loop {
        match updates.recv().await {
            // Syncs of the encryption, which carry no rooms, do not count.
            Ok(updates) if updates.iter_all_room_ids().next().is_none() => {}
            Ok(updates) => {
                forget_renamed(&active, &updates);
                let wanted = chases.want_receipts(&updates);
                let receipts: HashMap<OwnedRoomId, Receipts> =
                    futures_util::future::join_all(wanted.into_iter().filter_map(|room_id| {
                        let room = active.client.get_room(&room_id)?;
                        Some(async move { (room_id, Receipts::of(&room).await) })
                    }))
                    .await
                    .into_iter()
                    .collect();
                let touched = chases.take_in(&updates, &active.user_id, receipts, |room_id| {
                    active
                        .client
                        .get_room(room_id)
                        .map(|room| server_counts(&room))
                        .unwrap_or_default()
                });
                let _ = chases.synced.send(Some(touched));
            }
            Err(RecvError::Lagged(_)) => {
                // What the missed syncs said is not known: the counts taken
                // in before are no floor any more, and the events they came
                // with are no longer the newest. The names may have changed.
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
pub(super) fn forget_renamed(active: &Active, updates: &RoomUpdates) {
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
        // New power levels change who may notify the whole room.
        let state_types = match &update.state {
            matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => {
                events.iter().map(|e| e.get_field::<String>("type"))
            }
        };
        let powered = state_types
            .chain(
                update
                    .timeline
                    .events
                    .iter()
                    .map(|event| event.raw().get_field::<String>("type")),
            )
            .any(|kind| {
                matches!(
                    kind.ok().flatten().as_deref(),
                    Some("m.room.power_levels" | "m.room.create")
                )
            });
        if powered {
            active.chases.matcher.forget_power(room_id);
        }
    }
}

/// Something that may have changed rooms or their counts.
pub(super) enum Touch {
    Room(OwnedRoomId),
    /// Updates were missed, or the rules changed: everything again.
    All,
}

pub(super) fn rules_key(slot: &str) -> String {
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
        // A display name the rules read.
        let mut renamed_rx = self.chases.matcher.renamed();
        renamed_rx.mark_unchanged();
        let renamed = stream::unfold(renamed_rx, |mut rx| async move {
            rx.changed().await.ok()?;
            Some((Touch::All, rx))
        });
        let all: Vec<BoxStream<Touch>> = vec![
            boxed(notable),
            boxed(events),
            boxed(synced),
            boxed(caught_up),
            boxed(rules),
            boxed(renamed),
        ];
        stream::select_all(all)
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::notifications::{LevelDefaults, MatchKind};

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

    fn receipts(event_id: &str) -> Receipts {
        Receipts::new(vec![OwnedEventId::try_from(event_id).unwrap()])
    }

    fn id(event_id: &str) -> OwnedEventId {
        OwnedEventId::try_from(event_id).unwrap()
    }

    /// What a sync said about a room: `newest` when it delivered events.
    fn now(counts: Counts, newest: Option<&str>, receipts: &Receipts, stored: Counts) -> SentNow {
        SentNow {
            counts,
            newest: newest.map(id),
            receipts: Some(receipts.clone()),
            stored,
        }
    }

    /// `held_counts` for a room that holds no redacted messages.
    fn held_counts(
        own: Counts,
        receipts: &Receipts,
        sent: Option<&Sent>,
        excess: Counts,
        newest: Option<&EventId>,
        encrypted: bool,
    ) -> (Counts, Option<Counts>) {
        let own = Own {
            counts: own,
            redacted: 0,
        };
        super::held_counts(own, receipts, sent, excess, newest, encrypted)
    }

    #[test]
    fn a_room_behind_never_shows_less_than_before() {
        let chases = Chases::default();
        let room_id = matrix_sdk::ruma::room_id!("!room:example.org");
        let receipt = &receipts("$read:example.org");
        let other = &receipts("$later:example.org");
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
    fn the_homeservers_count_holds_until_the_events_it_counts_arrive() {
        let read = &receipts("$read:example.org");
        let none = Counts::default();
        // The sync delivered up to `$at` and counted one message more.
        let sent = Sent::update(
            None,
            now(
                counts(122, 0),
                Some("$at:example.org"),
                read,
                counts(122, 0),
            ),
        )
        .unwrap();
        let at = id("$at:example.org");
        let held = |sent: &Sent, own, newest: &EventId| {
            held_counts(own, read, Some(sent), none, Some(newest), false)
        };
        assert_eq!(held(&sent, counts(121, 0), &at), (counts(122, 0), None));
        // A typing notice or account data of the room comes with counts of
        // zero and no events: it says nothing about them.
        let typing = Sent::update(Some(&sent), now(none, None, read, counts(122, 0))).unwrap();
        assert_eq!(typing, sent);
        // Syncs about other rooms leave it alone, however many: nothing
        // here ages.
        assert_eq!(held(&typing, counts(121, 0), &at), (counts(122, 0), None));
        // The message arrives with the next sync of the room.
        let arrived = Sent::update(
            Some(&typing),
            now(
                counts(122, 0),
                Some("$later:example.org"),
                read,
                counts(122, 0),
            ),
        )
        .unwrap();
        let later = id("$later:example.org");
        assert_eq!(
            held(&arrived, counts(122, 0), &later),
            (counts(122, 0), None)
        );
        // Until the room's own count has the new events, the old place is no
        // floor.
        assert_eq!(held(&sent, counts(121, 0), &later), (counts(121, 0), None));
        // A count of the room's own above the homeserver's stands.
        assert_eq!(held(&sent, counts(125, 1), &at), (counts(125, 1), None));
        // In an encrypted room the homeserver's count is no floor.
        assert_eq!(
            held_counts(counts(121, 0), read, Some(&sent), none, Some(&at), true),
            (counts(121, 0), None)
        );
        // Nor once a receipt has moved: the room was read.
        assert_eq!(
            held_counts(
                counts(0, 0),
                &receipts("$at:example.org"),
                Some(&sent),
                none,
                Some(&at),
                false
            ),
            (counts(0, 0), None)
        );
    }

    #[test]
    fn a_reaction_before_the_counted_message_keeps_the_count() {
        let read = &receipts("$receipt:example.org");
        let none = Counts::default();
        let pings = Counts {
            messages: 2,
            notifications: 2,
            mentions: 2,
        };
        let one = Counts {
            messages: 1,
            notifications: 1,
            mentions: 1,
        };
        // The homeserver counted two pings and delivered one.
        let sent = Sent::update(None, now(pings, Some("$first:example.org"), read, pings)).unwrap();
        let first = id("$first:example.org");
        assert_eq!(
            held_counts(one, read, Some(&sent), none, Some(&first), false).0,
            pings
        );
        // A reaction comes before the second ping, the homeserver's count
        // still two: the count stays.
        let reacted = Sent::update(
            Some(&sent),
            now(pings, Some("$reaction:example.org"), read, pings),
        )
        .unwrap();
        let reaction = id("$reaction:example.org");
        assert_eq!(
            held_counts(one, read, Some(&reacted), none, Some(&reaction), false).0,
            pings
        );
        // Then the second ping arrives.
        let arrived = Sent::update(
            Some(&reacted),
            now(pings, Some("$second:example.org"), read, pings),
        )
        .unwrap();
        let second = id("$second:example.org");
        assert_eq!(
            held_counts(pings, read, Some(&arrived), none, Some(&second), false).0,
            pings
        );
        // Had the homeserver counted one with the reaction, one it is: the
        // homeserver no longer counts the other.
        let lowered = Sent::update(
            Some(&sent),
            now(one, Some("$reaction:example.org"), read, one),
        )
        .unwrap();
        assert_eq!(
            held_counts(one, read, Some(&lowered), none, Some(&reaction), false).0,
            one
        );
    }

    #[test]
    fn a_count_settles_when_the_room_comes_without_new_events() {
        let read = &receipts("$read:example.org");
        let none = Counts::default();
        let sent = Sent::update(
            None,
            now(
                counts(122, 0),
                Some("$at:example.org"),
                read,
                counts(122, 0),
            ),
        )
        .unwrap();
        let at = id("$at:example.org");
        // The room comes again with its receipts and the same counts: every
        // event the count is about has arrived, and one counted is not in
        // the room (redacted, say). That one is taken off from now on.
        let settled =
            Sent::update(Some(&sent), now(counts(122, 0), None, read, counts(122, 0))).unwrap();
        assert!(settled.settled);
        assert_eq!(
            held_counts(counts(121, 0), read, Some(&settled), none, Some(&at), false),
            (counts(121, 0), Some(counts(1, 0)))
        );
        assert_eq!(
            held_counts(
                counts(121, 0),
                read,
                Some(&settled),
                counts(1, 0),
                Some(&at),
                false
            ),
            (counts(121, 0), None)
        );
        // A later count still has it, and it stays taken off.
        let later = Sent::update(
            Some(&settled),
            now(
                counts(124, 0),
                Some("$later:example.org"),
                read,
                counts(124, 0),
            ),
        )
        .unwrap();
        assert!(!later.settled);
        assert_eq!(
            held_counts(
                counts(122, 0),
                read,
                Some(&later),
                counts(1, 0),
                Some(&id("$later:example.org")),
                false
            ),
            (counts(123, 0), None)
        );
    }

    #[test]
    fn typing_and_others_receipts_count_nothing_again() {
        let me = matrix_sdk::ruma::user_id!("@me:example.org");
        let ephemeral = |json: serde_json::Value| JoinedRoomUpdate {
            ephemeral: vec![
                matrix_sdk::ruma::serde::Raw::new(&json)
                    .unwrap()
                    .cast_unchecked(),
            ],
            ..Default::default()
        };
        let typing = ephemeral(serde_json::json!({
            "type": "m.typing",
            "content": { "user_ids": ["@me:example.org"] },
        }));
        assert!(!may_change_counts(&typing, me));
        let receipt = |user: &str| {
            ephemeral(serde_json::json!({
                "type": "m.receipt",
                "content": { "$read:example.org": { "m.read": { user: { "ts": 1 } } } },
            }))
        };
        assert!(!may_change_counts(&receipt("@other:example.org"), me));
        assert!(may_change_counts(&receipt("@me:example.org"), me));
        assert!(!may_change_counts(&JoinedRoomUpdate::default(), me));
    }

    #[test]
    fn events_ahead_of_their_sync_do_not_lower_the_count() {
        let chases = Chases::default();
        let room_id = matrix_sdk::ruma::room_id!("!room:example.org");
        let read = &receipts("$read:example.org");
        let own = |counts| Own {
            counts,
            redacted: 0,
        };
        let first = id("$first:example.org");
        let reaction = id("$reaction:example.org");
        let take_in = |count, newest: &str| {
            let mut sent = chases.sent.lock().unwrap();
            let now = now(
                counts(count, count),
                Some(newest),
                read,
                counts(count, count),
            );
            let updated = Sent::update(sent.get(room_id), now).unwrap();
            sent.insert(room_id.to_owned(), updated);
        };
        // The homeserver counted two and delivered one.
        take_in(2, "$first:example.org");
        assert_eq!(
            chases.held(room_id, read, own(counts(1, 1)), Some(&first), false),
            counts(2, 2)
        );
        // The event cache has the reaction of the next sync before the sync's
        // rooms come: the count stays until its counts are taken in.
        assert_eq!(
            chases.held(room_id, read, own(counts(1, 1)), Some(&reaction), false),
            counts(2, 2)
        );
        // They still say two: two it is.
        take_in(2, "$reaction:example.org");
        assert_eq!(
            chases.held(room_id, read, own(counts(1, 1)), Some(&reaction), false),
            counts(2, 2)
        );
        // A count that goes up shows at once.
        let second = id("$second:example.org");
        assert_eq!(
            chases.held(room_id, read, own(counts(3, 3)), Some(&second), false),
            counts(3, 3)
        );
        // Once they say one, one it is: the homeserver counts no more.
        take_in(1, "$second:example.org");
        assert_eq!(
            chases.held(room_id, read, own(counts(1, 1)), Some(&second), false),
            counts(1, 1)
        );
        // A receipt that moved meanwhile lowers it at once.
        let later = id("$later:example.org");
        assert_eq!(
            chases.held(
                room_id,
                &receipts("$second:example.org"),
                own(counts(0, 0)),
                Some(&later),
                false
            ),
            counts(0, 0)
        );
    }

    #[test]
    fn a_redacted_unread_message_accounts_for_one_counted() {
        let read = &receipts("$read:example.org");
        let none = Counts::default();
        let at = id("$redaction:example.org");
        let sent = Sent::update(
            None,
            now(
                counts(3, 1),
                Some("$redaction:example.org"),
                read,
                counts(3, 1),
            ),
        )
        .unwrap();
        let own = |counts, redacted| Own { counts, redacted };
        // Tuwunel and Continuwuity keep counting a redacted message: the room
        // holds it unread, so the count drops at once, without the floor
        // being given up or anything learned.
        assert_eq!(
            super::held_counts(
                own(counts(2, 0), 1),
                read,
                Some(&sent),
                none,
                Some(&at),
                false
            ),
            (counts(2, 0), None)
        );
        // A redaction of something else (a reaction, a message read before)
        // accounts for nothing: the count may be about an event to come.
        assert_eq!(
            super::held_counts(
                own(counts(1, 0), 0),
                read,
                Some(&sent),
                none,
                Some(&at),
                false
            ),
            (counts(3, 1), None)
        );
        // One redacted message accounts for one, not for more.
        assert_eq!(
            super::held_counts(
                own(counts(1, 0), 1),
                read,
                Some(&sent),
                none,
                Some(&at),
                false
            ),
            (counts(2, 0), None)
        );
    }

    #[test]
    fn a_moved_receipt_takes_the_rooms_counts() {
        let read = &receipts("$read:example.org");
        let moved = &receipts("$at:example.org");
        let sent = Sent::update(
            None,
            now(counts(5, 1), Some("$at:example.org"), read, counts(5, 1)),
        )
        .unwrap();
        // Read on another device: the receipt moves with no new events, and
        // the counts the room took in are those after it.
        // Nothing is counted then, and the room is followed no more.
        assert_eq!(
            Sent::update(Some(&sent), now(none(), None, moved, none())),
            None
        );
        let partly = Sent::update(Some(&sent), now(none(), None, moved, counts(2, 0))).unwrap();
        assert_eq!(partly.receipts, *moved);
        assert_eq!(partly.counts, counts(2, 0));
        assert_eq!(
            held_counts(
                counts(2, 0),
                moved,
                Some(&partly),
                none(),
                Some(&id("$at:example.org")),
                false
            ),
            (counts(2, 0), None)
        );
        // A sync that brings events and counts of zero ends it too.
        assert_eq!(
            Sent::update(
                Some(&sent),
                now(none(), Some("$next:example.org"), read, none())
            ),
            None
        );
        // Without counts taken in before, a sync without events adds none.
        assert_eq!(Sent::update(None, now(none(), None, read, none())), None);
    }

    fn none() -> Counts {
        Counts::default()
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

    fn text_event(id: &str, sender: &str, ts: u64, content: serde_json::Value) -> TimelineEvent {
        event(serde_json::json!({
            "type": "m.room.message",
            "event_id": id,
            "sender": sender,
            "origin_server_ts": ts,
            "content": content,
        }))
    }

    fn edit_content(target: &str, body: &str, mentions: Option<&str>) -> serde_json::Value {
        let mut new_content = serde_json::json!({ "msgtype": "m.text", "body": body });
        let mut content = serde_json::json!({
            "msgtype": "m.text",
            "body": format!("* {body}"),
            "m.relates_to": { "rel_type": "m.replace", "event_id": target },
        });
        if let Some(user) = mentions {
            new_content["m.mentions"] = serde_json::json!({ "user_ids": [user] });
            content["m.mentions"] = serde_json::json!({ "user_ids": [user] });
        }
        content["m.new_content"] = new_content;
        content
    }

    fn edit(id: &str, sender: &str, ts: u64, content: serde_json::Value) -> Edit {
        Edit {
            id: OwnedEventId::try_from(id).unwrap(),
            target: OwnedEventId::try_from("$original:example.org").unwrap(),
            sender: sender.to_owned(),
            ts,
            event_type: "m.room.message".to_owned(),
            content,
        }
    }

    #[test]
    fn an_edit_is_checked_against_the_message_it_edits() {
        let friend = "@friend:example.org";
        let original = text_event(
            "$original:example.org",
            friend,
            1,
            serde_json::json!({ "msgtype": "m.text", "body": "the motor" }),
        );
        let first = edit_content("$original:example.org", "the engine", None);
        let second = edit_content("$original:example.org", "the engine!", None);
        let related = vec![
            text_event("$first:example.org", friend, 2, first.clone()),
            text_event("$second:example.org", friend, 3, second.clone()),
        ];
        let found = (original.clone(), related);
        let first_edit = edit("$first:example.org", friend, 2, first.clone());
        // The message is not held: nothing to check against.
        assert!(matches!(
            check_edit(None, &first_edit, false),
            Checked::Unknown
        ));
        // A later edit replaced it: no news, though for the unread count it
        // stands, against the message before it and the latest revision now.
        assert!(matches!(
            check_edit(Some(&found), &first_edit, false),
            Checked::Invalid
        ));
        match check_edit(Some(&found), &first_edit, true) {
            Checked::Valid {
                previous, current, ..
            } => {
                assert_eq!(previous.unwrap()["body"], "the motor");
                assert_eq!(current["body"], "the engine!");
            }
            _ => panic!("a valid edit"),
        }
        let second_edit = edit("$second:example.org", friend, 3, second);
        match check_edit(Some(&found), &second_edit, false) {
            Checked::Valid {
                previous, current, ..
            } => {
                assert_eq!(previous.unwrap()["body"], "the engine");
                assert_eq!(current["body"], "the engine!");
            }
            _ => panic!("a valid edit"),
        }
        // Someone else's edit, or an edit of a removed message, is none.
        let forged = edit(
            "$forged:example.org",
            "@mallory:example.org",
            4,
            first.clone(),
        );
        assert!(matches!(
            check_edit(Some(&found), &forged, true),
            Checked::Invalid
        ));
        let mut removed = serde_json::to_value(original.raw()).unwrap();
        removed["unsigned"] = serde_json::json!({ "redacted_because": {} });
        let removed = (event(removed), Vec::new());
        assert!(matches!(
            check_edit(Some(&removed), &first_edit, true),
            Checked::Invalid
        ));
    }

    #[test]
    fn one_rule_tells_which_revision_a_message_reads_as() {
        let friend = "@friend:example.org";
        let original = text_event(
            "$original:example.org",
            friend,
            1,
            serde_json::json!({ "msgtype": "m.text", "body": "the motor" }),
        );
        let peeked = peek(&original).unwrap();
        let revision = |id: &str, ts, body: &str| {
            let event = text_event(
                id,
                friend,
                ts,
                edit_content("$original:example.org", body, None),
            );
            Revision::of(&event, &peek(&event).unwrap()).unwrap().1
        };
        // Two at the same time: the greater event ID wins, in whatever order
        // they are looked at.
        let a = revision("$a:example.org", 2, "the engine");
        let z = revision("$z:example.org", 2, "the turbine");
        let mut both = vec![a, z];
        assert_eq!(
            latest_revision(&peeked, &both).unwrap().id,
            "$z:example.org"
        );
        both.reverse();
        assert_eq!(
            latest_revision(&peeked, &both).unwrap().id,
            "$z:example.org"
        );
        // A replacement of another type replaces nothing: a message edit aimed
        // at a sticker, or the other way around.
        let sticker = event(serde_json::json!({
            "type": "m.sticker", "event_id": "$original:example.org", "sender": friend,
            "origin_server_ts": 1, "content": { "body": "a cat", "url": "mxc://example.org/cat" },
        }));
        let found = (sticker, Vec::new());
        let aimed = edit(
            "$edit:example.org",
            friend,
            2,
            edit_content("$original:example.org", "engine", None),
        );
        assert!(matches!(
            check_edit(Some(&found), &aimed, false),
            Checked::Invalid
        ));
        // The replacement the homeserver bundled counts as one held.
        let bundled = text_event(
            "$new:example.org",
            friend,
            2,
            edit_content("$original:example.org", "the engine", None),
        );
        let mut with_bundle = serde_json::to_value(original.raw()).unwrap();
        with_bundle["unsigned"] = serde_json::json!({
            "m.relations": { "m.replace": serde_json::to_value(bundled.raw()).unwrap() }
        });
        let with_bundle = event(with_bundle);
        let peeked = peek(&with_bundle).unwrap();
        let from_bundle = Revision::bundled(&peeked);
        assert_eq!(
            latest_revision(&peeked, &from_bundle).unwrap().content["body"],
            "the engine"
        );
        let chain = Chain::of(&with_bundle, &[]).unwrap();
        assert_eq!(chain.latest().unwrap().id, "$new:example.org");
        // A later held one outdoes it, and one at the same time with a
        // smaller ID does not.
        let held = text_event(
            "$b:example.org",
            friend,
            2,
            edit_content("$original:example.org", "the boat", None),
        );
        let chain = Chain::of(&with_bundle, std::slice::from_ref(&held)).unwrap();
        assert_eq!(chain.latest().unwrap().id, "$new:example.org");
        let held = text_event(
            "$b:example.org",
            friend,
            3,
            edit_content("$original:example.org", "the boat", None),
        );
        let chain = Chain::of(&with_bundle, &[held]).unwrap();
        assert_eq!(chain.latest().unwrap().id, "$b:example.org");
        // So the message counts as the bundled revision reads.
        let rules = Rules::new(UnreadRules {
            keywords: vec!["engine".to_owned()],
            ..UnreadRules::default()
        });
        let matcher = Matcher::default();
        let me = Me {
            user_id: matrix_sdk::ruma::user_id!("@ada:example.org"),
            display_name: None,
        };
        let room_id = matrix_sdk::ruma::room_id!("!room:example.org");
        let tally = Tally::new(&rules, GROUP, me, room_id, &matcher, false, None);
        let revision = latest_revision(&peeked, &from_bundle);
        assert!(matches!(
            tally.event(&with_bundle, &peeked, revision),
            Tallied::Counts(Counts {
                notifications: 1,
                ..
            })
        ));
    }

    #[test]
    fn what_an_edit_adds_counts_while_the_message_shows_it() {
        let rules = Rules::new(UnreadRules {
            keywords: vec!["engine".to_owned()],
            ..UnreadRules::default()
        });
        let me = Me {
            user_id: matrix_sdk::ruma::user_id!("@ada:example.org"),
            display_name: None,
        };
        let before = serde_json::json!({ "msgtype": "m.text", "body": "the motor" });
        let adds = edit_content("$original:example.org", "the engine", None);
        let traits = matching::traits("m.room.message", &adds, Some(&before), &me, &rules).unwrap();
        assert_eq!(traits.keywords, vec!["engine".to_owned()]);
        // A later edit that fixes a typo keeps it.
        let fixed = serde_json::json!({ "msgtype": "m.text", "body": "the engine!" });
        let kept = matching::retained(traits.clone(), &fixed, &me, &rules);
        assert_eq!(kept.kinds, vec![MatchKind::Keyword]);
        // One that takes it out again ends it.
        let gone = matching::retained(traits, &before, &me, &rules);
        assert!(gone.kinds.is_empty());
        // A mention the edit adds stays while the message mentions the user.
        let mentions = edit_content("$original:example.org", "you", Some("@ada:example.org"));
        let traits =
            matching::traits("m.room.message", &mentions, Some(&before), &me, &rules).unwrap();
        assert_eq!(traits.kinds, vec![MatchKind::UserMention]);
        let still = mentions["m.new_content"].clone();
        assert_eq!(
            matching::retained(traits.clone(), &still, &me, &rules).kinds,
            vec![MatchKind::UserMention]
        );
        assert!(
            matching::retained(traits, &before, &me, &rules)
                .kinds
                .is_empty()
        );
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
