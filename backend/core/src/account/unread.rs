//! How each event counts toward a room's unread state, by the rules of this
//! device; `ledger` counts rooms with it.
//!
//! - Each event counts by the rules the UI hands it
//!   (`notifications.setRules`, see `matching`): an ordinary message by its
//!   room's level, a message that names the user by the level of what names
//!   them; muted rooms show nothing, in a direct chat every message that
//!   notifies is a ping, and a room set to ignore its messages is unread in
//!   its own row only. An event this device cannot decrypt counts as the
//!   homeserver's push rules say.
//! - The replies of a room's threads count toward the room, each thread from
//!   its own receipt; the SDK keeps them out of the room's counts.
//! - Each message counts as its latest edit reads, and an edit of a message
//!   read before by what it adds that the message still shows.
//!
//! The rooms' own settings stay where the user makes them, on this device;
//! the levels and keywords are the account's (`settings`) where the UI says
//! so. This module is the one place that turns them into counts, for every
//! tab and for the account's totals.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    hash::{DefaultHasher, Hash, Hasher},
    sync::Arc,
};

use dirac_protocol::{
    notifications::{
        KeywordMatch, LevelDefaults, MessageLevel, RoomUnreadRule, SpecialLevels, UnreadRules,
    },
    settings::{AccountSettings, SettingKey, SettingsKept, SettingsOf},
};
use futures_util::{Stream, stream};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    event_cache::RoomEventCache,
    latest_events::LatestEventValue,
    ruma::{EventId, OwnedEventId, OwnedRoomId, RoomId, UserId, events::relation::RelationType},
    sync::{JoinedRoomUpdate, RoomUpdates},
};
use serde::{Deserialize, de::DeserializeOwned};
use tokio::sync::broadcast::error::RecvError;

use super::{
    Active, Inner,
    matching::{self, Matcher, Me, Traits},
    mentions::{bundled_edit_came_encrypted, came_encrypted},
};
use crate::{
    error::{Context, Result},
    util::{BoxStream, boxed, clamp_u32},
};

/// The rules with the rooms looked up by ID and the keywords ready to match,
/// composed with the account's blocked-mentions set.
#[derive(Debug, Default)]
pub(crate) struct Rules {
    /// The rules in force.
    pub rules: UnreadRules,
    /// As the UI gave them (`UnreadRules::from_settings`).
    given: UnreadRules,
    rooms: HashMap<String, RoomUnreadRule>,
    /// Each keyword normalized, with the way the user wrote it.
    pub keywords: Vec<(String, String)>,
    /// Changes whenever the keywords or how they match change.
    generation: u64,
    /// Account-synced users blocked from triggering mentions.
    blocked_mentions: Arc<BTreeSet<String>>,
    /// Stable FNV-1a hash of `blocked_mentions`.
    blocked_hash: u64,
    /// The rooms the account mutes on its homeserver, from this app or any
    /// other: muted here too, whatever this device's own rules say of them.
    muted_there: Arc<BTreeSet<String>>,
    /// Whether `blocked_mentions` is the account's list: false on a fresh
    /// sign-in until the account's data of its first sync is taken in.
    /// Counts meanwhile are as if nobody were blocked. Shared by the
    /// rules' clones: an unchanged list confirmed keeps the rules as they are.
    blocked_known: Arc<std::sync::atomic::AtomicBool>,
}

fn hash_blocked(blocked: &BTreeSet<String>) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for user_id in blocked {
        for byte in user_id.as_bytes() {
            hash = (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash = (hash ^ 0xffu64).wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// What the user chose for `key`; the default for a value that is not there,
/// or that this version does not know.
fn chosen<T: DeserializeOwned>(of: &SettingsOf, key: SettingKey, default: T) -> T {
    let value = of.values.get(key.name()).cloned();
    value
        .and_then(|value| serde_json::from_value(value).ok())
        .unwrap_or(default)
}

/// `given`, with the rooms the account mutes, and with the levels and
/// keywords of the account's settings where it goes by those and they are
/// known.
fn in_force(
    given: &UnreadRules,
    settings: &AccountSettings,
    muted_there: &BTreeSet<String>,
) -> UnreadRules {
    let mut rules = given.clone();
    for rule in &mut rules.rooms {
        rule.muted |= muted_there.contains(&rule.room_id);
    }
    let named: HashSet<&str> = given.rooms.iter().map(|rule| &*rule.room_id).collect();
    let others = muted_there
        .iter()
        .filter(|room_id| !named.contains(&***room_id));
    rules.rooms.extend(others.map(|room_id| RoomUnreadRule {
        room_id: room_id.clone(),
        level: None,
        special: None,
        suppress_at_room: false,
        muted: true,
    }));
    let defaults = UnreadRules::default();
    let known = |of: &SettingsOf| of.kept != SettingsKept::Unknown || !of.values.is_empty();
    let account = &settings.account;
    if given.from_settings && known(account) {
        let level = |key, default| chosen(account, key, default);
        rules.defaults = LevelDefaults {
            dm: level(SettingKey::LevelDm, defaults.defaults.dm),
            encrypted_dm: level(SettingKey::LevelEncryptedDm, defaults.defaults.encrypted_dm),
            room: level(SettingKey::LevelRoom, defaults.defaults.room),
            encrypted_room: level(
                SettingKey::LevelEncryptedRoom,
                defaults.defaults.encrypted_room,
            ),
        };
        let level = |key, default| chosen(account, key, default);
        rules.specials = SpecialLevels {
            user_mention: level(SettingKey::LevelUserMention, defaults.specials.user_mention),
            display_name: level(SettingKey::LevelDisplayName, defaults.specials.display_name),
            username: level(SettingKey::LevelUsername, defaults.specials.username),
            room_mention: level(SettingKey::LevelRoomMention, defaults.specials.room_mention),
            at_room: level(SettingKey::LevelAtRoom, defaults.specials.at_room),
            keyword: level(SettingKey::LevelKeyword, defaults.specials.keyword),
        };
    }
    let private = &settings.account_private;
    if given.keywords_from_settings && (known(private) || !settings.keywords.is_empty()) {
        rules.keywords = settings.keywords.clone();
        rules.keyword_match = chosen(private, SettingKey::KeywordMatch, defaults.keyword_match);
    }
    rules
}

impl Rules {
    #[cfg(test)]
    pub fn new(rules: UnreadRules) -> Self {
        Self::new_with_blocked(rules, Arc::default())
    }

    pub fn new_with_blocked(rules: UnreadRules, blocked_mentions: Arc<BTreeSet<String>>) -> Self {
        let rooms = rules
            .rooms
            .iter()
            .map(|rule| (rule.room_id.clone(), rule.clone()))
            .collect();
        let keywords = matching::prepare_keywords(&rules.keywords);
        let mut hasher = DefaultHasher::new();
        (&keywords, rules.keyword_match == KeywordMatch::Substring).hash(&mut hasher);
        let blocked_hash = hash_blocked(&blocked_mentions);
        Self {
            given: rules.clone(),
            rules,
            rooms,
            keywords,
            generation: hasher.finish(),
            blocked_mentions,
            blocked_hash,
            muted_there: Arc::default(),
            blocked_known: Arc::new(true.into()),
        }
    }

    /// The rules the UI gave, with what the account's settings say of them
    /// and the rooms the account mutes.
    pub fn with_settings(
        given: UnreadRules,
        settings: &AccountSettings,
        blocked_mentions: Arc<BTreeSet<String>>,
        muted_there: Arc<BTreeSet<String>>,
    ) -> Self {
        let rules = in_force(&given, settings, &muted_there);
        Self {
            given,
            muted_there,
            ..Self::new_with_blocked(rules, blocked_mentions)
        }
    }

    pub fn with_blocked_mentions(&self, blocked_mentions: Arc<BTreeSet<String>>) -> Self {
        let blocked_hash = hash_blocked(&blocked_mentions);
        Self {
            rules: self.rules.clone(),
            given: self.given.clone(),
            rooms: self.rooms.clone(),
            keywords: self.keywords.clone(),
            generation: self.generation,
            blocked_mentions,
            blocked_hash,
            muted_there: self.muted_there.clone(),
            blocked_known: Arc::new(true.into()),
        }
    }

    /// The same rules, with the list known to be the account's or not.
    pub fn with_blocked_known(mut self, known: bool) -> Self {
        self.blocked_known = Arc::new(known.into());
        self
    }

    /// The list is the account's, and the same as these rules have: they
    /// stay, and say so.
    pub fn confirm_blocked_known(&self) {
        self.blocked_known
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Whether the list of people blocked from mentioning is the account's
    /// yet (see `blocked_known`).
    pub fn blocked_known(&self) -> bool {
        self.blocked_known.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn room(&self, room_id: &str) -> Option<&RoomUnreadRule> {
        self.rooms.get(room_id)
    }

    /// The rooms the account mutes on its homeserver.
    pub fn muted_there(&self) -> &BTreeSet<String> {
        &self.muted_there
    }

    pub fn is_mention_blocked(&self, sender: &str) -> bool {
        self.blocked_mentions.contains(sender)
    }

    pub fn has_blocked_mentions(&self) -> bool {
        !self.blocked_mentions.is_empty()
    }

    pub fn blocked_mentions(&self) -> &Arc<BTreeSet<String>> {
        &self.blocked_mentions
    }

    pub fn blocked_hash(&self) -> u64 {
        self.blocked_hash
    }
}

/// What the room is, as far as the rules care.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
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
    pub(super) fn plus(self, other: Counts) -> Counts {
        Counts {
            messages: self.messages.saturating_add(other.messages),
            notifications: self.notifications.saturating_add(other.notifications),
            mentions: self.mentions.saturating_add(other.mentions),
        }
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
pub(super) struct Peek {
    #[serde(rename = "type", default)]
    pub kind: String,
    #[serde(default)]
    pub sender: String,
    #[serde(default)]
    pub origin_server_ts: Option<u64>,
    /// What a redaction removes, in room versions before 11.
    #[serde(default)]
    pub redacts: Option<String>,
    #[serde(default)]
    state_key: Option<serde::de::IgnoredAny>,
    #[serde(default)]
    pub content: PeekContent,
    #[serde(default)]
    pub unsigned: PeekUnsigned,
    /// Whether the event came encrypted, and whether the edit bundled with
    /// it did: its JSON alone does not tell.
    #[serde(skip)]
    came_encrypted: bool,
    #[serde(skip)]
    edit_came_encrypted: bool,
}

#[derive(Default, Deserialize)]
pub(super) struct PeekContent {
    #[serde(rename = "m.relates_to", default)]
    relates_to: Option<PeekRelation>,
    /// What a redaction removes, from room version 11 on.
    #[serde(default)]
    redacts: Option<String>,
    /// A member event's membership.
    #[serde(default)]
    membership: Option<String>,
}

#[derive(Deserialize)]
struct PeekRelation {
    #[serde(default)]
    rel_type: Option<String>,
    #[serde(default)]
    event_id: Option<String>,
}

#[derive(Default, Deserialize)]
pub(super) struct PeekUnsigned {
    #[serde(default)]
    pub redacted_because: Option<serde::de::IgnoredAny>,
    #[serde(rename = "m.relations", default)]
    relations: Option<PeekRelations>,
    /// A member event's content before it.
    #[serde(default)]
    prev_content: Option<PeekPrevContent>,
}

#[derive(Deserialize)]
struct PeekPrevContent {
    #[serde(default)]
    membership: Option<String>,
}

/// Whether the event is a join of its sender's (not a change of a member
/// who had joined already, such as a new display name).
pub(super) fn is_join(peek: &Peek) -> bool {
    peek.kind == "m.room.member"
        && peek.content.membership.as_deref() == Some("join")
        && peek
            .unsigned
            .prev_content
            .as_ref()
            .and_then(|prev| prev.membership.as_deref())
            != Some("join")
}

/// The relations the homeserver bundles with an event.
#[derive(Deserialize)]
struct PeekRelations {
    /// The latest replacement of the event, as a whole event.
    #[serde(rename = "m.replace", default)]
    replace: Option<serde_json::Value>,
}

pub(super) fn peek(event: &TimelineEvent) -> Option<Peek> {
    let mut peek = event.raw().deserialize_as_unchecked::<Peek>().ok()?;
    peek.came_encrypted = came_encrypted(event);
    peek.edit_came_encrypted = bundled_edit_came_encrypted(event);
    Some(peek)
}

pub(super) fn ts_of(event: &TimelineEvent) -> Option<u64> {
    peek(event).and_then(|p| p.origin_server_ts)
}

/// Whether an event is a message someone reads (or the creation of the
/// room), as opposed to an edit, a reaction or another change of state: as
/// v1.9.3 told them apart (`isNotificationEvent`). The relation of a sealed
/// event is in the clear: a sealed reaction is no message either.
pub(super) fn is_message(peek: &Peek) -> bool {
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
    ) && !matches!(relation, Some("m.replace" | "m.annotation" | "m.reference"))
        && peek.unsigned.redacted_because.is_none()
}

/// Whether an event is a message of the room's own timeline, as v1.9.3
/// looked for the newest one (`getLatestNotificationEventId`): no thread
/// reply, edit or reference.
pub(super) fn is_notice(peek: &Peek) -> bool {
    is_message(peek)
        && thread_root(peek).is_none()
        && peek
            .content
            .relates_to
            .as_ref()
            .and_then(|r| r.rel_type.as_deref())
            != Some("m.reference")
}

pub(super) fn thread_root(peek: &Peek) -> Option<OwnedEventId> {
    let relation = peek.content.relates_to.as_ref()?;
    if relation.rel_type.as_deref() != Some("m.thread") {
        return None;
    }
    OwnedEventId::try_from(relation.event_id.as_deref()?).ok()
}

/// The event a redaction removes, if the event is one.
pub(super) fn redaction_target(peek: &Peek) -> Option<OwnedEventId> {
    if peek.kind != "m.room.redaction" {
        return None;
    }
    let target = peek
        .content
        .redacts
        .as_deref()
        .or(peek.redacts.as_deref())?;
    OwnedEventId::try_from(target).ok()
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
}

/// What the edits of read messages added at the last count, by the message
/// they edit, with a key of the edits: the same edits add the same again.
pub(super) type EditMemo = HashMap<OwnedEventId, (u64, Counted)>;

/// An edit to count once the text before it is found.
pub(super) struct Edit {
    id: OwnedEventId,
    pub target: OwnedEventId,
    sender: String,
    ts: u64,
    event_type: String,
    content: serde_json::Value,
    /// Whether the edit came encrypted; `None` where its event is no longer
    /// at hand to tell (`Edit::kept`).
    came_encrypted: Option<bool>,
}

/// What one event adds to the counts.
pub(super) enum Tallied {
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
        }
    }

    pub(super) fn counts(&self, sender: &str, traits: Option<&Traits>, message: bool) -> Counts {
        let effect = traits
            .map(|traits| matching::effect(self.rules, self.room_id, self.kind, sender, traits))
            .unwrap_or_default();
        Counts {
            messages: u32::from(message || effect.unread),
            notifications: u32::from(effect.counted),
            mentions: u32::from(effect.special),
        }
    }

    /// What an event someone else sent adds to the counts. A message is
    /// counted as its latest revision (`revision`) reads, if it was edited.
    pub(super) fn event(
        &self,
        event: &TimelineEvent,
        peek: &Peek,
        revision: Option<&Revision>,
    ) -> Tallied {
        let message = is_message(peek);
        if peek.kind == "m.room.encrypted" {
            // Sealed: unread, but what it is is unknown. Only the
            // homeserver's counts (or its push rules, where it gives none)
            // tell, through the room's unknown counts, as in v1.9.3.
            return Tallied::Counts(Counts {
                messages: u32::from(message),
                ..Counts::default()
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
                    came_encrypted: Some(peek.came_encrypted),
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
        Tallied::Counts(self.counts(&peek.sender, traits.as_ref(), message))
    }

    /// What edits add to the counts: an edit counts by what it adds that
    /// names the user, against the revision before it, for as long as the
    /// latest revision still shows it. Edits of a message that is unread
    /// itself (in `unread`) add nothing: the message counts as its latest
    /// revision reads. The edits of one message count once between them,
    /// as the message they change, which goes into `counted`; a message
    /// none of whose edits may replace it (another sender's), or one neither
    /// held nor stored (whose sender is not known), goes nowhere, and what
    /// was counted for it stands. What was worked out for a message
    /// is kept in `memo` by its edits and the replacements of it held in
    /// memory, so one that arrives later (history fetched before the
    /// receipt) has it worked out again. `authors`: the senders of messages
    /// not held that an earlier count knew (from the message itself), by
    /// which their edits are judged while the message is not held.
    pub(super) async fn edits_of_read(
        &self,
        cache: &RoomEventCache,
        edits: Vec<Edit>,
        unread: &HashSet<OwnedEventId>,
        authors: &HashMap<OwnedEventId, String>,
        counted: &mut Vec<Counted>,
        memo: &mut EditMemo,
    ) -> Counts {
        let mut by_target: BTreeMap<OwnedEventId, Vec<Edit>> = BTreeMap::new();
        for edit in edits {
            if !unread.contains(&edit.target) {
                by_target.entry(edit.target.clone()).or_default().push(edit);
            }
        }
        let mut counts = Counts::default();
        let mut fresh = EditMemo::new();
        // The replacements of the messages held in memory, when something is
        // kept that they could make stale.
        let mut held: HashMap<OwnedEventId, Vec<(OwnedEventId, String)>> = HashMap::new();
        if by_target.keys().any(|target| memo.contains_key(target)) {
            let _ = cache
                .rfind_map_event_in_memory_by(|event| {
                    let peeked = peek(event)?;
                    let relation = peeked.content.relates_to.as_ref()?;
                    if relation.rel_type.as_deref() != Some("m.replace") {
                        return None;
                    }
                    let target = OwnedEventId::try_from(relation.event_id.as_deref()?).ok()?;
                    if by_target.contains_key(&target) {
                        let id = event.event_id()?.to_owned();
                        held.entry(target).or_default().push((id, peeked.kind));
                    }
                    None::<()>
                })
                .await;
        }
        for (target, edits) in by_target {
            // The same edits, and the same replacements held, as last time:
            // the chain is not read again.
            let mut hasher = DefaultHasher::new();
            self.rules.blocked_hash().hash(&mut hasher);
            for edit in &edits {
                (&edit.id, &edit.event_type).hash(&mut hasher);
            }
            if let Some(held) = held.get_mut(&target) {
                held.sort();
                held.hash(&mut hasher);
            }
            let key = hasher.finish();
            if let Some((at, done)) = memo.remove(&target)
                && at == key
            {
                counts = counts.plus(done.counts);
                counted.push(done.clone());
                fresh.insert(target, (at, done));
                continue;
            }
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
            let Some(chain) = chain else {
                // The message is neither held nor stored: each edit is
                // judged on its own content, as v1.9.3 judged it (a mention
                // of the user or of the room counts where both the edit's
                // own `m.mentions` and its replacement name them; a keyword
                // needs the text before, so it counts nothing). They are
                // judged again by the message's chain once it is there.
                // Where an earlier count knew the message's sender, only
                // that sender's edits may replace it, and the newest of
                // them is what the message reads as: it alone decides.
                let author = authors.get(&target);
                let newest = edits
                    .iter()
                    .filter(|edit| author.is_none_or(|author| edit.sender == *author))
                    .max_by(|a, b| a.order().cmp(&b.order()));
                let these = match author {
                    Some(author) => self.edits_alone(newest, Some(author.as_str())),
                    None => self.edits_alone(&edits, None),
                };
                counts = counts.plus(these);
                if let Some(edit) = newest {
                    counted.push(Counted {
                        id: target.clone(),
                        root: None,
                        ts: edit.ts,
                        counts: these,
                        revision: Some(edit.id.clone()),
                        edit: Some((
                            author.cloned().unwrap_or_else(|| edit.sender.clone()),
                            edit.content.clone(),
                        )),
                        unknown_author: author.is_none(),
                        encrypted: edit.event_type == "m.room.encrypted",
                        pushed: Counts::default(),
                    });
                }
                continue;
            };
            let mut unread = false;
            // The latest edit that counts decides whether it is a ping.
            let mut latest: Option<(&Edit, bool)> = None;
            let mut replacing = false;
            for edit in &edits {
                replacing |= !matches!(chain.check(edit, true), Checked::Invalid);
                let Some(traits) = self.edit_traits(&chain, edit) else {
                    continue;
                };
                let effect = matching::effect(
                    self.rules,
                    self.room_id,
                    self.kind,
                    &chain.original.sender,
                    &traits,
                );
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
            // Kept only while nothing of the chain waits to be decrypted,
            // which would change it without a new edit.
            let settled = found.as_ref().is_some_and(|(original, related)| {
                std::iter::once(original)
                    .chain(related)
                    .all(|event| peek(event).is_some_and(|p| p.kind != "m.room.encrypted"))
            });
            if !replacing {
                continue;
            }
            // What is kept goes by the newest edit that may replace the
            // message, never by one the chain rejects (another sender's),
            // also when both come in one batch; and its sender is the
            // message's own, never an edit's.
            let newest = edits
                .iter()
                .filter(|edit| !matches!(chain.check(edit, true), Checked::Invalid))
                .max_by(|a, b| a.order().cmp(&b.order()));
            if let Some(edit) = newest {
                let author = chain.original.sender.clone();
                let done = Counted {
                    id: target.clone(),
                    root: None,
                    ts: edit.ts,
                    counts: these,
                    revision: Some(edit.id.clone()),
                    edit: Some((author, edit.content.clone())),
                    unknown_author: false,
                    encrypted: edit.event_type == "m.room.encrypted",
                    // The homeserver counts no edit: its default rules
                    // suppress them (`.m.rule.suppress_edits`).
                    pushed: Counts::default(),
                };
                if settled {
                    fresh.insert(target, (key, done.clone()));
                }
                counted.push(done);
            }
        }
        *memo = fresh;
        counts
    }

    /// What edits of a message that is not held count, each on its own
    /// content (see `edits_of_read`): the latest that counts decides.
    fn edits_alone<'e>(
        &self,
        edits: impl IntoIterator<Item = &'e Edit>,
        known_author: Option<&str>,
    ) -> Counts {
        let mut unread = false;
        let mut latest: Option<(&Edit, bool)> = None;
        for edit in edits {
            let Some(replacement) = edit.content.get("m.new_content") else {
                continue;
            };
            let Some(traits) =
                matching::traits(&edit.event_type, &edit.content, None, &self.me, self.rules)
            else {
                continue;
            };
            let traits = matching::retained(traits, replacement, &self.me, self.rules);
            let sender = known_author.unwrap_or(&edit.sender);
            let effect = matching::effect(self.rules, self.room_id, self.kind, sender, &traits);
            unread |= effect.unread;
            if effect.counted && latest.is_none_or(|(last, _)| edit.order() >= last.order()) {
                latest = Some((edit, effect.special));
            }
        }
        Counts {
            messages: u32::from(unread),
            notifications: u32::from(latest.is_some()),
            mentions: u32::from(latest.is_some_and(|(_, special)| special)),
        }
    }

    /// What an edit adds that the message still shows.
    fn edit_traits(&self, chain: &Chain, edit: &Edit) -> Option<Traits> {
        let (previous, after, current) = match chain.check(edit, true) {
            Checked::Invalid | Checked::Unknown => return None,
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
        Some(matching::retained(traits, &current, &self.me, self.rules))
    }
}

/// A later revision of a message, as a replacement gives it.
pub(super) struct Revision {
    pub id: OwnedEventId,
    sender: String,
    pub ts: u64,
    kind: String,
    /// What the message reads in this revision: the edit's `m.new_content`.
    content: serde_json::Value,
    /// Whether the edit came encrypted.
    came_encrypted: bool,
}

impl Revision {
    /// The revision an event gives, with the message it edits; `None` when
    /// it is no replacement, or a removed one.
    pub(super) fn of(event: &TimelineEvent, peek: &Peek) -> Option<(OwnedEventId, Revision)> {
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
                came_encrypted: peek.came_encrypted,
            },
        ))
    }

    /// The latest replacement the homeserver bundled with a message, when it
    /// gave it as a whole event, as the SDK shows the message: it need not
    /// be among the events held.
    pub(super) fn bundled(original: &Peek) -> Option<Revision> {
        let replace = original.unsigned.relations.as_ref()?.replace.as_ref()?;
        let raw = serde_json::value::to_raw_value(replace).ok()?;
        let event = TimelineEvent::from_plaintext(matrix_sdk::ruma::serde::Raw::from_json(raw));
        let (_, mut revision) = Revision::of(&event, &peek(&event)?)?;
        revision.came_encrypted = original.edit_came_encrypted;
        Some(revision)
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

    /// The edit's own event.
    pub(super) fn id(&self) -> &EventId {
        &self.id
    }

    /// The edit an unread edit of a read message was kept as
    /// (`edits_of_read`), to be judged again once its event is no longer
    /// held: with the message, if it came in since, or on its own.
    pub(super) fn kept(counted: &Counted) -> Option<Edit> {
        let (sender, content) = counted.edit.clone()?;
        Some(Edit {
            id: counted.revision.clone()?,
            target: counted.id.clone(),
            sender,
            ts: counted.ts,
            event_type: if counted.encrypted {
                "m.room.encrypted".to_owned()
            } else {
                "m.room.message".to_owned()
            },
            content,
            came_encrypted: None,
        })
    }
}

/// Whether an event is a replacement of another.
pub(super) fn is_replacement(peek: &Peek) -> bool {
    peek.content
        .relates_to
        .as_ref()
        .and_then(|r| r.rel_type.as_deref())
        == Some("m.replace")
}

/// Whether a revision may replace a message, as the specification has it:
/// it comes from the message's sender, with the message's type; the message
/// is no state event, not removed, and no replacement itself; and an
/// encrypted message is replaced only by an encrypted revision.
fn replaces(original: &Peek, revision: &Revision) -> bool {
    revision.sender == original.sender
        && revision.kind == original.kind
        && original.state_key.is_none()
        && original.unsigned.redacted_because.is_none()
        && !is_replacement(original)
        && (revision.came_encrypted || !original.came_encrypted)
}

/// The revision a message reads as: the latest of those that may replace
/// it, in the order of the specification.
pub(super) fn latest_revision<'r>(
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
    /// The held edits that are not encrypted, by which one kept without its
    /// event is known for one (`Edit::kept`).
    unencrypted: Vec<OwnedEventId>,
}

impl Chain {
    fn of(original: &TimelineEvent, related: &[TimelineEvent]) -> Option<Chain> {
        let original_peek = peek(original)?;
        let related: Vec<Revision> = related
            .iter()
            .filter_map(|event| Revision::of(event, &peek(event)?).map(|(_, revision)| revision))
            .chain(Revision::bundled(&original_peek))
            .collect();
        let unencrypted = related
            .iter()
            .filter(|revision| !revision.came_encrypted)
            .map(|revision| revision.id.clone())
            .collect();
        let mut revisions: Vec<Revision> = related
            .into_iter()
            .filter(|revision| replaces(&original_peek, revision))
            .collect();
        revisions.sort_by(|a, b| a.order().cmp(&b.order()));
        revisions.dedup_by(|a, b| a.id == b.id);
        Some(Chain {
            content: full_content(original),
            original: original_peek,
            revisions,
            unencrypted,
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
            came_encrypted: edit
                .came_encrypted
                .unwrap_or_else(|| !self.unencrypted.contains(&edit.id)),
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
pub(super) fn full_content(event: &TimelineEvent) -> Option<serde_json::Value> {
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
/// `came_encrypted`: whether the edit did, which the copy a push fetched does
/// not tell.
pub(crate) async fn check_new_edit(
    room: &Room,
    target: &EventId,
    edit_id: &str,
    sender: &str,
    edit: &TimelineEvent,
    came_encrypted: bool,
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
        came_encrypted: Some(came_encrypted || peeked.came_encrypted),
    };
    check_edit(found.as_ref(), &edit, false)
}

/// The threads marking a room as read considers beside the room's own
/// timeline.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Threads<'a> {
    /// None of them.
    Leave,
    /// Those with something unread (`Counting::unread_threads`).
    Unread(&'a [OwnedEventId]),
    /// Every one held: the room's count is not this run's, and which of them
    /// have something unread is not known.
    Held,
}

impl Threads<'_> {
    fn has(self, root: &OwnedEventId) -> bool {
        match self {
            Threads::Leave => false,
            Threads::Unread(roots) => roots.contains(root),
            Threads::Held => true,
        }
    }
}

/// The event marking a room as read puts both its read receipt and its
/// fully-read marker on, as v1.9.3 chose it (`markAsRead`, with
/// `clearThreads` for `threads`), among the events this device holds: the
/// latest event of the room's own timeline, in its order (whatever it is: a
/// message, a change of state, the account's own message, which this device
/// may have sent and the event cache not have yet), and the latest event, in
/// its order, of each thread in `threads`, whoever sent it.
/// An event lives in the timeline `placement` puts it in: a reaction to a
/// thread reply, or an edit of one, is the thread's, not the room's own.
/// Of those, the target is the one with the latest time, the room's own on
/// a tie and the first thread met on a tie between threads, as v1.9.3
/// compared them. Nothing is fetched. What is held after `newest` was not
/// there when the user asked, and is left out.
///
/// The second value says whether an event of the room's own timeline was
/// among those held: where none was, the room's own latest event is older
/// than all of them and may be fetched. A target older than the account's
/// read receipt gives way to the receipt's event, so that marking read
/// never moves the receipt back (Continuwuity takes a receipt on an older
/// event, which would make the threads after it unread again).
pub(crate) async fn read_target_in(
    room: &Room,
    cache: &RoomEventCache,
    threads: Threads<'_>,
    newest: Option<&EventId>,
) -> (Option<OwnedEventId>, bool) {
    // Every event held, newest first, with what places it.
    let mut after = newest.is_some();
    let mut held: Vec<(OwnedEventId, u64)> = Vec::new();
    let mut known: HashMap<OwnedEventId, super::placement::Links> = HashMap::new();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            let event_id = event.event_id()?;
            after &= newest != Some(event_id);
            if after {
                return None;
            }
            held.push((event_id.to_owned(), ts_of(event).unwrap_or_default()));
            known.insert(
                event_id.to_owned(),
                super::placement::Links::of_event(event),
            );
            None::<()>
        })
        .await;
    let order: Vec<OwnedEventId> = held.iter().map(|(event_id, _)| event_id.clone()).collect();
    let placer = super::placement::Placer::new(&known);
    let mut main = None;
    // The newest event that cannot be placed (a relation of an event not
    // held): the target only where nothing else is (below).
    let mut unplaced = None;
    // The latest event of each thread considered, in the timeline's order.
    let mut tails: Vec<(OwnedEventId, OwnedEventId, u64)> = Vec::new();
    let mut consider = |event_id: OwnedEventId, ts: u64, lives: super::placement::Lives| match lives
    {
        super::placement::Lives::Main => {
            if main.is_none() {
                main = Some((event_id, ts));
            }
        }
        super::placement::Lives::Thread(root) => {
            if threads.has(&root) && tails.iter().all(|(other, ..)| *other != root) {
                tails.push((root, event_id, ts));
            }
        }
        super::placement::Lives::Nowhere => {
            if unplaced.is_none() {
                unplaced = Some((event_id, ts));
            }
        }
    };
    // Sent from here and newer than anything held: the end of its
    // timeline, as v1.9.3's sent local echo was.
    if newest.is_none()
        && let LatestEventValue::LocalHasBeenSent { event_id, value } = room.latest_event()
        && !known.contains_key(&event_id)
        && !holds(cache, &event_id).await
    {
        let (content, kind) = value.content.raw();
        let links = content
            .deserialize_as_unchecked::<serde_json::Value>()
            .map(|content| super::placement::Links::of_content(kind, &content))
            .ok();
        if let Some(links) = links {
            consider(event_id, value.timestamp.0.into(), placer.place(&links));
        }
    }
    for (event_id, ts) in held {
        let lives = placer.place(&known[&event_id]);
        consider(event_id, ts, lives);
    }
    // Across timelines by time, as v1.9.3 did: the latest event of each
    // timeline is found in its own order above.
    let found_main = main.is_some();
    // Where nothing of the room's own timeline is held, its newest event
    // that cannot be placed stands for it, as before relations were placed:
    // a room not known to be read is still read up to what it holds. The
    // caller looks further back for the room's own first.
    let mut latest = main.or(unplaced);
    for (_, event_id, ts) in tails {
        if latest.as_ref().is_none_or(|(_, newest_ts)| ts > *newest_ts) {
            latest = Some((event_id, ts));
        }
    }
    let target = latest.map(|(event_id, _)| event_id);
    // Where each held event is, newest first; an event sent from here and
    // not held yet is the newest.
    let at = |event_id: &EventId| order.iter().position(|id| id == event_id);
    let receipt = room.read_receipts().latest_active.map(|read| read.event_id);
    let target = match (target, receipt) {
        (Some(target), Some(receipt)) => match (at(&target), at(&receipt)) {
            (Some(target_at), Some(receipt_at)) if receipt_at < target_at => Some(receipt),
            _ => Some(target),
        },
        (target, _) => target,
    };
    (target, found_main)
}

/// Where Jump to Unread goes when a room opens: the fully-read marker as the
/// room's own timeline places it (`marker_in_main`), else, for a room with
/// no marker or one this device cannot place, the account's effective read
/// receipt for the room's own timeline (the SDK's read position), as v1.9.3
/// went by the receipt. Either way whatever the room's notification setting
/// is.
pub(crate) async fn jump_target(
    room: &Room,
    cache: &RoomEventCache,
    fully_read: Option<OwnedEventId>,
) -> Option<OwnedEventId> {
    let receipt = || room.read_receipts().latest_active.map(|read| read.event_id);
    match fully_read {
        Some(marker) => match marker_in_main(cache, marker).await {
            Placed::Main(event_id) => Some(event_id),
            Placed::Nothing => None,
            Placed::Unknown => receipt(),
        },
        None => receipt(),
    }
}

/// Where the fully-read marker is in the room's own timeline.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Placed {
    /// At this event of the room's own timeline.
    Main(OwnedEventId),
    /// On a thread reply with no event of the room's own timeline held
    /// before it: there is nothing in the room's own timeline to jump to.
    Nothing,
    /// On an event this device does not have: it places nothing.
    Unknown,
}

/// The fully-read marker as the room's own timeline places it: a marker on
/// a thread reply (v1.9.3's Mark as Read puts it on the newest unread one)
/// stands for the latest event of the room's own timeline before that
/// reply in the timeline's order, so that a room opened afterwards finds it
/// among its events.
pub(crate) async fn marker_in_main(cache: &RoomEventCache, marker: OwnedEventId) -> Placed {
    let Ok(Some(event)) = cache.find_event(&marker).await else {
        return Placed::Unknown;
    };
    if !peek(&event).is_some_and(|peeked| thread_root(&peeked).is_some()) {
        return Placed::Main(marker);
    }
    let mut past = false;
    let found = cache
        .rfind_map_event_in_memory_by(|event| {
            let event_id = event.event_id()?;
            if event_id == marker {
                past = true;
                return None;
            }
            if !past || peek(event).is_some_and(|peek| thread_root(&peek).is_some()) {
                return None;
            }
            Some(event_id.to_owned())
        })
        .await
        .ok()
        .flatten();
    found.map_or(Placed::Nothing, Placed::Main)
}

/// A message found unread, with what it adds to the counts.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Counted {
    /// The message; for edits of a message read before, the message they
    /// edit.
    pub id: OwnedEventId,
    /// The thread it is a reply in.
    pub root: Option<OwnedEventId>,
    pub ts: u64,
    pub counts: Counts,
    /// The revision it reads as, if it was edited.
    pub revision: Option<OwnedEventId>,
    /// For edits of a message read before, the sender and the content of
    /// the latest.
    pub edit: Option<(String, serde_json::Value)>,
    /// The message edited was not there to tell who wrote it: `edit`'s
    /// sender is the edit's, not known to be the message's.
    pub unknown_author: bool,
    /// Still waiting to be decrypted: the list of messages shows it again
    /// once it is, though it counts the same.
    pub encrypted: bool,
    /// What the homeserver's push rules make of it (`pushed`): the part of
    /// the homeserver's counts it accounts for.
    pub pushed: Counts,
}

/// What the homeserver's push rules make of an event, as the SDK worked it
/// out with the account's push rules: what the homeserver's counts take in
/// for it. A redacted event takes in nothing here.
pub(crate) fn pushed(event: &TimelineEvent, peek: &Peek) -> Counts {
    if peek.unsigned.redacted_because.is_some() {
        return Counts::default();
    }
    let actions = event.push_actions().unwrap_or_default();
    let notify = actions.iter().any(|a| a.should_notify());
    Counts {
        messages: u32::from(notify),
        notifications: u32::from(notify),
        mentions: u32::from(actions.iter().any(|a| a.is_highlight())),
    }
}

/// Whether messages that name the user show at all in the room by the
/// rules: the room's own level for them, or any of the account's.
pub(crate) fn specials_shown(rules: &Rules, room_id: &str) -> bool {
    use dirac_protocol::notifications::SpecialLevel::Disable;
    match rules.room(room_id).and_then(|rule| rule.special) {
        Some(level) => level != Disable,
        None => {
            let specials = &rules.rules.specials;
            [
                specials.user_mention,
                specials.display_name,
                specials.username,
                specials.room_mention,
                specials.at_room,
                specials.keyword,
            ]
            .into_iter()
            .any(|level| level != Disable)
        }
    }
}

/// What the homeserver counted that the events held do not account for:
/// v1.9.3's `unknownTotal` and `unknownHighlight`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub(crate) struct Unknown {
    pub total: u32,
    pub highlight: u32,
}

/// Adds what is unknown to a room's counts after its rules, as v1.9.3 did:
/// the room's regular level decides whether the unknown messages show in
/// its count and whether they ping (a sound, or a counted message in a
/// direct chat), the special levels whether the unknown highlights ping;
/// what pings shows in the count too. Nothing in a muted room.
pub(crate) fn with_unknown(
    shown: Shown,
    unknown: Unknown,
    level: MessageLevel,
    direct: bool,
    specials: bool,
) -> Shown {
    if shown.muted {
        return shown;
    }
    let badge = matches!(level, MessageLevel::NotifyLoud | MessageLevel::NotifySilent);
    let ping = level == MessageLevel::NotifyLoud || (direct && badge);
    let pinged =
        (if ping { unknown.total } else { 0 }).max(if specials { unknown.highlight } else { 0 });
    let counted = (if badge { unknown.total } else { 0 }).max(pinged);
    let mentions = shown.mentions.saturating_add(pinged);
    Shown {
        notifications: shown.notifications.saturating_add(counted),
        mentions,
        muted: false,
        local: level == MessageLevel::Ignore && mentions == 0,
    }
}

/// What a message as it reads now (`content`: its latest revision) adds to
/// the counts of its room, by the rules of each event.
pub(crate) async fn message_counts(
    room: &Room,
    matcher: &Matcher,
    rules: &Rules,
    kind: RoomKind,
    sender: &str,
    event_type: &str,
    content: &serde_json::Value,
) -> Counts {
    let name = matcher.name(room).await;
    let me = Me {
        user_id: room.own_user_id(),
        display_name: name.as_deref(),
    };
    let room_id = room.room_id();
    let muted = rules.room(room_id.as_str()).is_some_and(|rule| rule.muted);
    let tally = Tally::new(rules, kind, me, room_id, matcher, muted);
    if muted || !matching::unread_type(event_type) {
        return Counts::default();
    }
    let traits = matching::traits(event_type, content, None, &tally.me, rules);
    tally.counts(sender, traits.as_ref(), true)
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
        let new_content = match content.get("m.new_content") {
            Some(new_content) if new_content.is_object() => new_content.clone(),
            Some(_) => return None,
            // A record's, which keeps no text: the edit's own event says it,
            // where the device holds it readable.
            None => {
                let edit = cache
                    .find_event(counted.revision.as_ref()?)
                    .await
                    .ok()
                    .flatten()?;
                let peeked = peek(&edit)?;
                if peeked.kind == "m.room.encrypted" || peeked.unsigned.redacted_because.is_some() {
                    return None;
                }
                full_content(&edit)?
                    .get("m.new_content")
                    .filter(|c| c.is_object())?
                    .clone()
            }
        };
        let event = serde_json::json!({
            "type": "m.room.message",
            "event_id": counted.id,
            "sender": sender,
            "origin_server_ts": counted.ts,
            "content": new_content,
        });
        return Some((sender.clone(), event));
    };
    let chain = Chain::of(&event, &related)?;
    if chain.original.kind == "m.room.encrypted"
        || chain.original.unsigned.redacted_because.is_some()
    {
        return None;
    }
    let mut json: serde_json::Value = event.raw().deserialize_as_unchecked().ok()?;
    if let Some(revision) = chain.latest() {
        json["content"] = revision.content.clone();
    }
    Some((chain.original.sender, json))
}

/// An event of the homeserver's list (`page`, decrypted) as its message
/// reads now (`id`: the
/// message, which the event edits when `edit`): the message with its latest
/// revision, under its own ID. As it came when the message is not held;
/// `None` when the device holds it redacted: its text never shows.
pub(crate) async fn listed_reads(
    cache: &RoomEventCache,
    id: OwnedEventId,
    edit: bool,
    page: &TimelineEvent,
    ts: u64,
) -> Option<serde_json::Value> {
    let event: serde_json::Value = page.raw().deserialize_as_unchecked().ok()?;
    let counted = Counted {
        id,
        root: None,
        ts,
        counts: Counts::default(),
        revision: None,
        edit: edit.then(|| {
            (
                event["sender"].as_str().unwrap_or_default().to_owned(),
                event["content"].clone(),
            )
        }),
        unknown_author: false,
        encrypted: event["type"] == "m.room.encrypted",
        pushed: Counts::default(),
    };
    if listed_redacted(&event) || removed_here(cache, &counted.id).await {
        return None;
    }
    // The latest edit the homeserver knows of: the page's own event when it
    // is one, else the edit it bundles with the message.
    let page_revision = peek(page).and_then(|peeked| match edit {
        true => Revision::of(page, &peeked).map(|(_, revision)| revision),
        false => Revision::bundled(&peeked),
    });
    let found = cache
        .find_event_with_relations(&counted.id, Some(vec![RelationType::Replacement]))
        .await
        .ok()
        .flatten();
    let Some((original, related)) = found else {
        // Not held: as it came, an edit standing for its message.
        return as_it_reads(cache, &counted)
            .await
            .map(|(_, read)| read)
            .or(Some(event));
    };
    let Some(chain) = Chain::of(&original, &related) else {
        return Some(event);
    };
    if chain.original.unsigned.redacted_because.is_some() {
        return None;
    }
    if chain.original.kind == "m.room.encrypted" {
        // Not readable here: as the homeserver's page has it.
        return Some(event);
    }
    let latest = chain
        .revisions
        .iter()
        .chain(
            page_revision
                .iter()
                .filter(|revision| replaces(&chain.original, revision)),
        )
        .max_by(|a, b| a.order().cmp(&b.order()));
    let mut json: serde_json::Value = original.raw().deserialize_as_unchecked().ok()?;
    if let Some(revision) = latest {
        json["content"] = revision.content.clone();
    }
    Some(json)
}

/// Whether an event of the homeserver's list comes redacted: marked so, or
/// with nothing left of its content, as the redaction of a message leaves
/// it (the mark is optional).
pub(crate) fn listed_redacted(event: &serde_json::Value) -> bool {
    !event["unsigned"]["redacted_because"].is_null()
        || (event["state_key"].is_null()
            && event["content"]
                .as_object()
                .is_none_or(serde_json::Map::is_empty))
}

/// Whether the device holds the message redacted: a redaction of it among
/// the events held, or its own event kept redacted.
pub(crate) async fn removed_here(cache: &RoomEventCache, id: &EventId) -> bool {
    let held = cache
        .rfind_map_event_in_memory_by(|event| {
            let peeked = peek(event)?;
            (redaction_target(&peeked).as_deref() == Some(id)).then_some(())
        })
        .await;
    if matches!(held, Ok(Some(()))) {
        return true;
    }
    matches!(
        cache.find_event(id).await,
        Ok(Some(found)) if peek(&found).is_some_and(|peeked| peeked.unsigned.redacted_because.is_some())
    )
}

/// The latest edit the device holds of a message, as it reads with it:
/// found with the message, or, the message not held, among the edits of it
/// by `author` (who wrote it, for an edit of a message not held). `None`
/// when nothing tells.
pub(crate) async fn latest_edit_id(
    cache: &RoomEventCache,
    id: &EventId,
    author: Option<&str>,
) -> Option<Option<OwnedEventId>> {
    if let Some(found) = latest_revision_id(cache, id).await {
        return Some(found);
    }
    let author = author?;
    let related = cache
        .find_event_relations(id, Some(vec![RelationType::Replacement]))
        .await
        .ok()?;
    let latest = related
        .iter()
        .filter_map(|event| Revision::of(event, &peek(event)?).map(|(_, revision)| revision))
        .filter(|revision| revision.sender == author)
        .max_by(|a, b| a.order().cmp(&b.order()));
    Some(latest.map(|revision| revision.id))
}

/// The latest edit of a message the device holds, as `as_it_reads` reads
/// it: `None` when the message itself is not found.
pub(crate) async fn latest_revision_id(
    cache: &RoomEventCache,
    id: &EventId,
) -> Option<Option<OwnedEventId>> {
    let (event, related) = cache
        .find_event_with_relations(id, Some(vec![RelationType::Replacement]))
        .await
        .ok()
        .flatten()?;
    let chain = Chain::of(&event, &related)?;
    Some(chain.latest().map(|revision| revision.id.clone()))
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
    if original.kind == "m.room.encrypted" || original.unsigned.redacted_because.is_some() {
        return None;
    }
    let mut json: serde_json::Value = event.raw().deserialize_as_unchecked().ok()?;
    if let Some(revision) = revision {
        let (_, revision) = Revision::of(revision, &peek(revision)?)?;
        json["content"] = revision.content;
    }
    Some((original.sender, json))
}

/// Whether the event is among those the event cache holds in memory.
///
/// Held means the history from it to the newest event is complete: when a
/// sync skips events, the SDK puts a gap after what it held and unloads
/// everything before the gap, and paging back fills the gap before it loads
/// older events again.
pub(super) async fn holds(cache: &RoomEventCache, event_id: &EventId) -> bool {
    matches!(
        cache
            .rfind_map_event_in_memory_by(|event| (event.event_id() == Some(event_id)).then_some(()))
            .await,
        Ok(Some(()))
    )
}

/// The SDK's counts of the room's own timeline.
pub(super) fn sdk_counts(room: &Room) -> Counts {
    Counts {
        messages: clamp_u32(room.num_unread_messages()),
        notifications: clamp_u32(room.num_unread_notifications()),
        mentions: clamp_u32(room.num_unread_mentions()),
    }
}

/// Whether what a sync brought for a room, besides the homeserver's counts,
/// may change what the room counts: events, state, account data, or a
/// receipt of the account. A typing notice or another user's receipt
/// changes nothing, and a large account gets those all the time.
pub(super) fn may_change_counts(update: &JoinedRoomUpdate, own: &UserId) -> bool {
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

/// Forgets the account's display name in the rooms where a sync brought a
/// new member event of the account, so that the rules read the new one, and
/// the power levels where it brought new ones (who may end a poll). A state
/// event seen before changes nothing: a homeserver may send a room's
/// state again with every update of the room, and the name would be read
/// from the store for each of them.
pub(super) fn forget_renamed(active: &Active, updates: &RoomUpdates) {
    forget_changed(&active.book.matcher, &active.user_id, updates);
}

/// `forget_renamed`, for the account `own`.
pub(super) fn forget_changed(matcher: &Matcher, own: &UserId, updates: &RoomUpdates) {
    let own = own.as_str();
    for (room_id, update) in &updates.joined {
        // Of each event: its type, its state key and its ID.
        let fields = |event: &serde_json::value::RawValue| {
            #[derive(Deserialize)]
            struct Fields {
                #[serde(rename = "type")]
                kind: Option<String>,
                state_key: Option<String>,
                event_id: Option<OwnedEventId>,
            }
            serde_json::from_str::<Fields>(event.get()).ok()
        };
        let state = match &update.state {
            matrix_sdk::sync::State::Before(events) | matrix_sdk::sync::State::After(events) => {
                events.iter().map(|event| fields(event.json()))
            }
        };
        let timeline = update
            .timeline
            .events
            .iter()
            .map(|event| fields(event.raw().json()));
        let (mut renamed, mut powered) = (false, false);
        for event in state.chain(timeline).flatten() {
            let renames = event.kind.as_deref() == Some("m.room.member")
                && event.state_key.as_deref() == Some(own);
            let powers = matches!(
                event.kind.as_deref(),
                Some("m.room.power_levels" | "m.room.create")
            );
            if (renames || powers) && matcher.first_seen(event.event_id) {
                renamed |= renames;
                // New power levels change who may end a poll of someone else.
                powered |= powers;
            }
        }
        if renamed {
            matcher.forget_name(room_id);
        }
        if powered {
            matcher.forget_power(room_id);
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
        if active.unread_rules.borrow().given == rules {
            return Ok(());
        }
        let json = serde_json::to_string(&rules).context("storing the unread rules")?;
        self.host
            .save(&rules_key(&self.slot), &json)
            .await
            .context("storing the unread rules")?;
        let mut guard = active.rules_lock.lock().unwrap();
        let current = active.rules();
        active.make_rules(&current, rules, current.muted_there.clone());
        *guard += 1;
        Ok(())
    }
}

impl Active {
    /// The account's settings may say something else than they did: the
    /// rules that go by them do too.
    pub(super) fn rules_follow_settings(&self) {
        let mut guard = self.rules_lock.lock().unwrap();
        let current = self.rules();
        let settings = self.settings.current();
        if in_force(&current.given, &settings, &current.muted_there) == current.rules {
            return;
        }
        self.make_rules(&current, current.given.clone(), current.muted_there.clone());
        *guard += 1;
    }

    /// The rooms the account mutes are what `muted` makes of those known: the
    /// rules, and all that goes by them, say so.
    pub(super) fn rules_follow_mutes(
        &self,
        muted: impl FnOnce(&BTreeSet<String>) -> BTreeSet<String>,
    ) {
        let mut guard = self.rules_lock.lock().unwrap();
        let current = self.rules();
        let muted = muted(&current.muted_there);
        if *current.muted_there == muted {
            return;
        }
        self.make_rules(&current, current.given.clone(), Arc::new(muted));
        *guard += 1;
    }

    /// Puts the rules in force together, with what `current` has of the
    /// people blocked. For whoever holds `rules_lock`.
    fn make_rules(&self, current: &Rules, given: UnreadRules, muted_there: Arc<BTreeSet<String>>) {
        let blocked = current.blocked_mentions().clone();
        let rules = Rules::with_settings(given, &self.settings.current(), blocked, muted_there);
        self.unread_rules
            .send_replace(Arc::new(rules.with_blocked_known(current.blocked_known())));
    }

    pub(crate) fn rules(&self) -> Arc<Rules> {
        self.unread_rules.borrow().clone()
    }

    /// Everything that may change what a room shows in the list: its info,
    /// new events (thread replies change no room info), its unread state, and
    /// the rules.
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
        // A room whose unread state changed: the book counts rooms as their
        // events, receipts and the homeserver's counts come in.
        let counted = stream::unfold(self.book.changes(), |mut rx| async move {
            match rx.recv().await {
                Ok(room_id) => Some((Touch::Room(room_id), rx)),
                Err(RecvError::Lagged(_)) => Some((Touch::All, rx)),
                Err(RecvError::Closed) => None,
            }
        });
        // A member the timeline told of: who is in the room's call.
        let told = stream::unfold(self.members_told.subscribe(), |mut rx| async move {
            match rx.recv().await {
                Ok(changed) => Some((Touch::Room(changed.room_id), rx)),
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
        let mut renamed_rx = self.book.matcher.renamed();
        renamed_rx.mark_unchanged();
        let renamed = stream::unfold(renamed_rx, |mut rx| async move {
            rx.changed().await.ok()?;
            Some((Touch::All, rx))
        });
        let all: Vec<BoxStream<Touch>> = vec![
            boxed(notable),
            boxed(events),
            boxed(counted),
            boxed(told),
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

    /// v1.9.3's arithmetic (`local.ts`, `refreshLocalNotifications`, from
    /// the unknown counts on), row by row, against what v1.9.3 gave. Each
    /// row: the local result (records shown in the count, of them pings),
    /// the unknown counts (total, highlight), the room's regular level,
    /// whether it is a direct chat and whether specials show, and v1.9.3's
    /// (total, highlight). The rows named after a test of v1.9.3's
    /// `local.test.ts` are that test's state put into these inputs.
    #[test]
    fn the_unknown_counts_show_as_v1_9_3_s_number_for_number() {
        use MessageLevel::{Ignore, NotifyLoud, NotifySilent, ShowUnread};
        struct Row {
            name: &'static str,
            local: (u32, u32),
            unknown: (u32, u32),
            level: MessageLevel,
            direct: bool,
            specials: bool,
            v1_9_3: (u32, u32),
        }
        let rows = [
            Row {
                // One message held, a direct chat, older history unknown,
                // the homeserver counting three.
                name: "unknown older history is retained without double counting",
                local: (1, 1),
                unknown: (2, 0),
                level: NotifyLoud,
                direct: true,
                specials: true,
                v1_9_3: (3, 3),
            },
            Row {
                name: "local keywords: no double count",
                local: (1, 1),
                unknown: (0, 0),
                level: ShowUnread,
                direct: false,
                specials: true,
                v1_9_3: (1, 1),
            },
            Row {
                name: "stale server counters with the keyword turned off",
                local: (0, 0),
                unknown: (0, 0),
                level: ShowUnread,
                direct: false,
                specials: true,
                v1_9_3: (0, 0),
            },
            Row {
                name: "a thread's unknown mention is retained",
                local: (0, 0),
                unknown: (1, 1),
                level: ShowUnread,
                direct: false,
                specials: true,
                v1_9_3: (1, 1),
            },
            Row {
                name: "a covered thread's mention counts once",
                local: (1, 1),
                unknown: (0, 0),
                level: ShowUnread,
                direct: false,
                specials: true,
                v1_9_3: (1, 1),
            },
            Row {
                name: "show-unread: nothing in the count",
                local: (0, 0),
                unknown: (0, 0),
                level: ShowUnread,
                direct: true,
                specials: true,
                v1_9_3: (0, 0),
            },
            Row {
                name: "a silent direct chat pings",
                local: (1, 1),
                unknown: (0, 0),
                level: NotifySilent,
                direct: true,
                specials: true,
                v1_9_3: (1, 1),
            },
            Row {
                // One held message, one highlight the homeserver counted
                // that nothing held accounts for, no notification beyond.
                name: "held message and unknown highlight, silent room",
                local: (1, 0),
                unknown: (0, 1),
                level: NotifySilent,
                direct: false,
                specials: true,
                v1_9_3: (2, 1),
            },
            Row {
                name: "held message and unknown highlight, loud room",
                local: (1, 1),
                unknown: (0, 1),
                level: NotifyLoud,
                direct: false,
                specials: true,
                v1_9_3: (2, 2),
            },
            Row {
                name: "unknown highlight with every special turned off",
                local: (1, 0),
                unknown: (1, 1),
                level: NotifySilent,
                direct: false,
                specials: false,
                v1_9_3: (2, 0),
            },
            Row {
                name: "unknown messages in a room that ignores them",
                local: (0, 0),
                unknown: (3, 0),
                level: Ignore,
                direct: false,
                specials: true,
                v1_9_3: (0, 0),
            },
            Row {
                // The main timeline's known push actions cannot take a
                // thread's highlight.
                name: "main and threads subtracted apart",
                local: (2, 0),
                unknown: (1, 1),
                level: NotifySilent,
                direct: false,
                specials: true,
                v1_9_3: (3, 1),
            },
            Row {
                name: "the fully-read marker at the newest message",
                local: (0, 0),
                unknown: (0, 0),
                level: NotifySilent,
                direct: false,
                specials: true,
                v1_9_3: (0, 0),
            },
        ];
        for row in rows {
            let local = Shown {
                notifications: row.local.0,
                mentions: row.local.1,
                ..Shown::default()
            };
            let shown = with_unknown(
                local,
                Unknown {
                    total: row.unknown.0,
                    highlight: row.unknown.1,
                },
                row.level,
                row.direct,
                row.specials,
            );
            assert_eq!(
                (shown.notifications, shown.mentions),
                row.v1_9_3,
                "{}",
                row.name
            );
        }
        // Nothing in a muted room.
        let muted = Shown {
            muted: true,
            ..Shown::default()
        };
        let unknown = Unknown {
            total: 3,
            highlight: 1,
        };
        assert_eq!(with_unknown(muted, unknown, NotifyLoud, true, true), muted);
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
            came_encrypted: Some(false),
        }
    }

    /// An encrypted message is edited only by encrypted edits, whether they
    /// are held, bundled, new or kept without their event.
    #[test]
    fn an_encrypted_message_counts_as_its_encrypted_edits() {
        use crate::account::mentions::tests::decrypted;

        let friend = "@friend:example.org";
        let json = |event: &TimelineEvent| serde_json::to_value(event.raw()).unwrap();
        let said = text_event(
            "$original:example.org",
            friend,
            1,
            serde_json::json!({ "msgtype": "m.text", "body": "the motor" }),
        );
        let content = |body: &str| edit_content("$original:example.org", body, None);
        let plain = text_event("$plain:example.org", friend, 3, content("the turbine"));
        let sealed = decrypted(
            &json(&text_event(
                "$sealed:example.org",
                friend,
                2,
                content("the engine"),
            )),
            false,
        );
        let reads = |original: &TimelineEvent, related: &[TimelineEvent]| {
            let chain = Chain::of(original, related).unwrap();
            chain
                .latest()
                .map(|revision| revision.content["body"].clone())
        };
        let original = decrypted(&json(&said), false);
        let both = [sealed.clone(), plain.clone()];
        assert_eq!(reads(&original, &both).unwrap(), "the engine");
        assert_eq!(reads(&original, &both[1..]), None);
        assert_eq!(reads(&said, &both).unwrap(), "the turbine");

        let mut with_bundle = json(&said);
        with_bundle["unsigned"] =
            serde_json::json!({ "m.relations": { "m.replace": json(&plain) } });
        assert_eq!(reads(&decrypted(&with_bundle, false), &[]), None);
        assert_eq!(
            reads(&decrypted(&with_bundle, true), &[]).unwrap(),
            "the turbine"
        );

        let new = |came_encrypted| Edit {
            came_encrypted,
            ..edit("$plain:example.org", friend, 3, content("the turbine"))
        };
        let refused = |found: &(TimelineEvent, Vec<TimelineEvent>), came_encrypted| {
            matches!(
                check_edit(Some(found), &new(came_encrypted), false),
                Checked::Invalid
            )
        };
        let held = (original.clone(), both.to_vec());
        assert!(refused(&held, Some(false)));
        assert!(!refused(&held, Some(true)));
        assert!(refused(&held, None), "its event is held");
        assert!(!refused(&(original, vec![sealed]), None), "it is not");
        assert!(!refused(&(said, both.to_vec()), Some(false)));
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
        let tally = Tally::new(&rules, GROUP, me, room_id, &matcher, false);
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
    fn the_levels_and_keywords_are_the_account_s_where_the_ui_says_so() {
        use dirac_protocol::notifications::SpecialLevel;
        let given = UnreadRules {
            defaults: LevelDefaults {
                dm: MessageLevel::Ignore,
                ..UnreadRules::default().defaults
            },
            keywords: vec!["given".to_owned()],
            rooms: vec![room(None, true)],
            ..UnreadRules::default()
        };
        let mut settings = AccountSettings::default();
        let rules = |given: &UnreadRules, settings: &AccountSettings| {
            let rules =
                Rules::with_settings(given.clone(), settings, Arc::default(), Arc::default());
            assert_eq!(&rules.given, given);
            assert_eq!(rules.rules.rooms, given.rooms);
            rules
        };
        settings.account.kept = SettingsKept::Something;
        settings.account.values = [
            ("levels.room", serde_json::json!("notifyLoud")),
            ("levels.keyword", serde_json::json!("showPing")),
            // Of a newer version, which this one does not know.
            ("levels.atRoom", serde_json::json!("whisper")),
        ]
        .map(|(name, value)| (name.to_owned(), value))
        .into();
        settings.keywords = vec!["Engine".to_owned()];
        assert_eq!(rules(&given, &settings).rules, given, "not said");

        // One part alone is the account's.
        let levels_alone = UnreadRules {
            from_settings: true,
            ..given.clone()
        };
        let followed = rules(&levels_alone, &settings).rules;
        assert_eq!(followed.defaults.room, MessageLevel::NotifyLoud);
        assert_eq!(followed.keywords, ["given"]);
        let keywords_alone = UnreadRules {
            keywords_from_settings: true,
            ..given.clone()
        };
        let followed = rules(&keywords_alone, &settings).rules;
        assert_eq!(followed.defaults, given.defaults);
        assert_eq!(followed.keywords, ["Engine"]);

        let given = UnreadRules {
            from_settings: true,
            ..keywords_alone
        };
        let nothing_known = AccountSettings::default();
        assert_eq!(rules(&given, &nothing_known).rules, given);
        let followed = rules(&given, &settings);
        let defaults = UnreadRules::default();
        assert_eq!(
            followed.rules.defaults,
            LevelDefaults {
                room: MessageLevel::NotifyLoud,
                ..defaults.defaults
            }
        );
        assert_eq!(
            followed.rules.specials,
            SpecialLevels {
                keyword: SpecialLevel::ShowPing,
                ..defaults.specials
            }
        );
        assert_eq!(followed.rules.keywords, ["Engine"]);
        assert_eq!(
            followed.keywords,
            matching::prepare_keywords(&settings.keywords)
        );
        // The levels are known, the encrypted part is not.
        settings.keywords.clear();
        assert_eq!(rules(&given, &settings).rules.keywords, ["given"]);
        settings.account_private.kept = SettingsKept::Nothing;
        assert_eq!(rules(&given, &settings).rules.keywords, [""; 0]);
    }

    /// With and without a rule of this device's own for the room; what is
    /// kept for the next start stays what the UI gave.
    #[test]
    fn the_rooms_the_account_mutes_are_muted_here() {
        let given = UnreadRules {
            rooms: vec![room(Some(MessageLevel::NotifyLoud), false)],
            ..UnreadRules::default()
        };
        let own = given.rooms[0].room_id.clone();
        let other = "!other:example.org".to_owned();
        let muted = Arc::new(BTreeSet::from([own.clone(), other.clone()]));
        let settings = AccountSettings::default();
        let rules = Rules::with_settings(given.clone(), &settings, Arc::default(), muted);
        for room_id in [&own, &other] {
            assert!(rules.room(room_id).unwrap().muted);
            let counts = Counts {
                messages: 2,
                notifications: 2,
                mentions: 1,
            };
            let kind = RoomKind {
                direct: true,
                encrypted: false,
            };
            let shown = apply(&rules, room_id, kind, counts, false);
            assert!(shown.muted && shown.notifications == 0 && shown.mentions == 0);
        }
        assert_eq!(
            rules.room(&own).unwrap().level,
            Some(MessageLevel::NotifyLoud)
        );
        assert_eq!(rules.given, given);
        let again = rules.with_blocked_mentions(Arc::default());
        assert_eq!(again.rules, rules.rules);
        assert_eq!(again.muted_there(), rules.muted_there());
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
