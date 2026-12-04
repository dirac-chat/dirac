//! The emoji the user uses most: the `recentEmoji` stream.
//!
//! They are learned from what this device sends, once the homeserver has
//! it: the emoji in messages and in their edits, and reactions. A message
//! deleted from here, or a reaction taken back, no longer counts, and an
//! edit counts only the emoji it adds or keeps. Nothing is learned from what
//! others send or from history. Each use counts for half as much every
//! fourteen days, so the order follows what the user uses now. Among
//! reactions a reaction counts most, a reaction the user joined by its
//! button half as much and an emoji in a message a quarter; among messages
//! it is the other way around.
//!
//! Each device keeps the uses it learned in a journal of its own, in the
//! account's stores, and writes it to a slot of the account's data
//! (`chat.dirac.emoji_usage.<n>`), encrypted with a key derived from the key
//! backup's. The journal names its device inside the encryption. Every
//! device of the account that can open the backup reads the others'
//! journals; the homeserver reads none of them. A device that holds no
//! backup key keeps its journal to itself until it gets one. A device takes
//! the first free slot; a device that is gone has its journal taken over by
//! another, which keeps what it learned and frees the slot.
//!
//! Journals are bounded: each drops its oldest changes, of any kind, when
//! it is full, and moves its floor past them. Changes at or before the
//! latest floor of all journals count no more, so that dropping a change in
//! one journal cannot bring back, from another, what it took back.
//!
//! v1.9.3 kept its journals as `chat.dirac.emoji_usage.v1.<writer>.<n>`.
//! They are read, never written, so that an account keeps the emoji it used
//! before.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::RawRequestParams;
use dirac_protocol::timeline::{EmojiUse, RecentEmoji};
use eyeball::SharedObservable;
use futures_util::StreamExt;
use matrix_sdk::{
    event_handler::RawEvent,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch,
        events::{AnyGlobalAccountDataEvent, GlobalAccountDataEventType},
        html::{Html, NodeData, NodeRef},
        serde::Raw,
    },
    send_queue::{LocalEchoContent, RoomSendQueueUpdate, SendQueueUpdate},
    sleep::sleep,
};
use matrix_sdk_base::crypto::{
    secret_storage::AesHmacSha2EncryptedData, store::types::BackupDecryptionKey,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::{Notify, broadcast, mpsc};
use unicode_segmentation::UnicodeSegmentation;

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::raw_value,
};

/// A slot of the account's data is the event of this type with its number
/// after it.
const JOURNAL: &str = "chat.dirac.emoji_usage.";
/// How many slots there are: as many devices of an account can write a
/// journal at once, each up to about 33 KB once encrypted.
const SLOTS: u32 = 32;
/// v1.9.3's journals.
const LEGACY: &str = "chat.dirac.emoji_usage.v1.";
/// Where this device keeps its own journal, in the account's state store.
const STORED: &[u8] = b"chat.dirac.emoji_usage";

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// A use counts half as much after this long.
const HALF_LIFE_MS: f64 = (14 * DAY_MS) as f64;
/// Uses older than this leave the journal; they count for nothing by then.
const KEPT_MS: u64 = 365 * DAY_MS;
/// The most a journal holds, as JSON, before its oldest uses leave it.
const JOURNAL_BYTES: usize = 24 * 1024;
/// How many emoji the stream lists, for each of reactions and messages.
const LISTED: usize = 50;
/// How long after a change the journal is written, so that a burst of
/// changes makes one write.
const WRITE_DELAY_MS: u64 = 2_000;
/// How long after a failed write it is tried again, at first and at most.
const RETRY_DELAY_MS: u64 = 30_000;
const RETRY_MAX_MS: u64 = 15 * 60_000;
/// How long a device must be missing from the account's devices, on two
/// readings, before its journal is taken over.
const GONE_AFTER_MS: u64 = DAY_MS;
/// How often the account's devices are asked for, at most.
const DEVICES_EVERY_MS: u64 = 6 * 60 * 60_000;
/// How long an intent waits for its send, as the send queue keeps requests.
const INTENT_KEPT_MS: u64 = 7 * DAY_MS;
/// How many unconfirmed sends, and confirmed ones, are remembered.
const PENDING_KEPT: usize = 512;
const SENT_KEPT: usize = 128;
/// The longest shortcode kept for a custom emoji.
const SHORTCODE_CHARS: usize = 100;

// ------------------------------------------------------------------------
// Emoji

/// An emoji as the journal keeps it: without variation selectors, which
/// change how it is drawn and not which emoji it is.
fn emoji_key(text: &str) -> Option<String> {
    let bare: String = text.chars().filter(|&c| c != '\u{FE0F}').collect();
    if bare.is_empty() {
        return None;
    }
    let known = emojis::get(text).is_some() || emojis::get(&bare).is_some();
    // Emoji newer than the table: pictographs from the block the newest
    // emoji are given in, alone or joined into a sequence.
    let newer = || {
        bare.chars().count() <= 16
            && bare
                .chars()
                .next()
                .is_some_and(|c| ('\u{1F300}'..='\u{1FAFF}').contains(&c))
    };
    // A regional indicator letter alone, which the picker offers and the
    // table has only in pairs, as flags.
    let mut chars = bare.chars();
    let letter = chars
        .next()
        .is_some_and(|c| ('\u{1F1E6}'..='\u{1F1FF}').contains(&c))
        && chars.next().is_none();
    (known || letter || newer()).then_some(bare)
}

/// Whether a key is the `mxc://` address of a custom emoji.
fn is_mxc(key: &str) -> bool {
    key.strip_prefix("mxc://")
        .and_then(|rest| rest.split_once('/'))
        .is_some_and(|(server, media)| {
            !server.is_empty() && !media.is_empty() && !key.chars().any(char::is_whitespace)
        })
}

/// One use of an emoji, a native one or a custom one with its shortcode, or
/// nothing when the key is neither.
fn emoji_use(key: &str, shortcode: Option<&str>) -> Option<EmojiUse> {
    if is_mxc(key) {
        let shortcode = shortcode
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("emoji");
        return Some(EmojiUse {
            key: key.to_owned(),
            shortcode: Some(shortcode.chars().take(SHORTCODE_CHARS).collect()),
        });
    }
    emoji_key(key).map(|key| EmojiUse {
        key,
        shortcode: None,
    })
}

/// The shortcode a reaction's content gives its key: the first field of
/// the two that names one.
fn reaction_shortcode(content: &Value) -> Option<&str> {
    ["shortcode", "com.beeper.reaction.shortcode"]
        .into_iter()
        .filter_map(|field| content.get(field).and_then(Value::as_str))
        .find(|s| !s.trim().is_empty())
}

/// Adds each emoji in a stretch of plain text, leaving out addresses.
fn text_emojis(text: &str, found: &mut Vec<EmojiUse>) {
    for word in text.split_whitespace() {
        if ["http://", "https://", "mxc://"]
            .iter()
            .any(|scheme| word.starts_with(scheme))
        {
            continue;
        }
        for grapheme in word.graphemes(true) {
            if let Some(key) = emoji_key(grapheme) {
                found.push(EmojiUse {
                    key,
                    shortcode: None,
                });
            }
        }
    }
}

/// Adds each emoji in an HTML fragment, leaving out quotes, replies and
/// code, which the user did not write or did not mean as emoji.
fn html_emojis(node: &NodeRef, found: &mut Vec<EmojiUse>) {
    match node.data() {
        NodeData::Text(text) => text_emojis(&text.borrow(), found),
        NodeData::Element(element) => {
            let name = &*element.name.local;
            if ["mx-reply", "blockquote", "pre", "code", "script", "style"].contains(&name) {
                return;
            }
            if name == "img" {
                let attrs = element.attrs.borrow();
                let attr = |wanted: &str| {
                    attrs
                        .iter()
                        .find(|a| &*a.name.local == wanted)
                        .map(|a| a.value.to_string())
                };
                if attr("data-mx-emoticon").is_some()
                    && let Some(src) = attr("src")
                {
                    let shortcode = attr("alt")
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| attr("title"));
                    if let Some(used) = emoji_use(&src, shortcode.as_deref()) {
                        found.push(used);
                    }
                }
                return;
            }
            for child in node.children() {
                html_emojis(&child, found);
            }
        }
        NodeData::Document | NodeData::Other => {
            for child in node.children() {
                html_emojis(&child, found);
            }
        }
    }
}

/// The text of a plain body without the quote of a reply that older
/// clients put first.
fn without_reply_quote(body: &str) -> &str {
    if !body.starts_with('>') {
        return body;
    }
    let mut rest = body;
    while rest.starts_with('>') {
        match rest.split_once('\n') {
            Some((_, after)) => rest = after,
            None => return body,
        }
    }
    rest.strip_prefix('\n').unwrap_or(body)
}

/// The emoji a message's content shows, each once, in order.
fn message_emojis(content: &Value) -> Vec<EmojiUse> {
    let mut found = Vec::new();
    let formatted = (content.get("format").and_then(Value::as_str)
        == Some("org.matrix.custom.html"))
    .then(|| content.get("formatted_body").and_then(Value::as_str))
    .flatten();
    if let Some(html) = formatted {
        for child in Html::parse(html).children() {
            html_emojis(&child, &mut found);
        }
    } else if let Some(body) = content.get("body").and_then(Value::as_str) {
        text_emojis(without_reply_quote(body), &mut found);
    }
    let mut seen = HashSet::new();
    found.retain(|used| seen.insert(used.key.clone()));
    found
}

/// Whether the user wrote a message's text: a text, notice or emote, or a
/// file with a caption. A file's name is not.
fn is_written(content: &Value) -> bool {
    let msgtype = content.get("msgtype").and_then(Value::as_str);
    let body = content.get("body").and_then(Value::as_str);
    let filename = content.get("filename").and_then(Value::as_str);
    matches!(msgtype, Some("m.text" | "m.notice" | "m.emote"))
        || filename.is_some_and(|name| Some(name) != body)
        || content.get("formatted_body").is_some_and(Value::is_string)
}

// ------------------------------------------------------------------------
// The journal

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Reaction,
    /// A reaction the user joined by its button.
    Join,
    Message,
}

impl Kind {
    /// What a use counts for, among reactions and among messages.
    fn weights(self) -> (f64, f64) {
        match self {
            Kind::Reaction => (1.0, 0.25),
            Kind::Join => (0.5, 0.125),
            Kind::Message => (0.25, 1.0),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "act", rename_all = "lowercase")]
enum Act {
    /// The source uses these emoji.
    Add { kind: Kind, emojis: Vec<EmojiUse> },
    /// The source, a message, was edited to show these emoji. `baseline`
    /// is what it showed before, for a message sent before it could be
    /// learned: those emoji do not count.
    Edit {
        emojis: Vec<EmojiUse>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        baseline: Vec<EmojiUse>,
    },
    /// The source no longer counts.
    Remove,
}

/// One change to what counts. `source` is a message's event ID, or for a
/// reaction the event it reacts to and its key.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Op {
    /// Unique: the event that made the change, as a rule.
    id: String,
    /// When, in milliseconds.
    at: u64,
    source: String,
    #[serde(flatten)]
    act: Act,
}

/// The source of a reaction: one per event and key, as a user reacts once
/// with a key.
fn reaction_source(event_id: &str, key: &str) -> String {
    format!("{event_id} {key}")
}

/// The changes a journal holds that make sense. A journal is the account's
/// data, which any client of the account can write.
fn read_ops(value: &Value) -> Vec<Op> {
    let clean = |emojis: Vec<EmojiUse>| -> Vec<EmojiUse> {
        emojis
            .into_iter()
            .filter_map(|used| emoji_use(&used.key, used.shortcode.as_deref()))
            .collect()
    };
    value
        .get("ops")
        .and_then(Value::as_array)
        .map(|ops| {
            ops.iter()
                .filter_map(|op| serde_json::from_value::<Op>(op.clone()).ok())
                .map(|mut op| {
                    op.act = match op.act {
                        Act::Add { kind, emojis } => Act::Add {
                            kind,
                            emojis: clean(emojis),
                        },
                        Act::Edit { emojis, baseline } => Act::Edit {
                            emojis: clean(emojis),
                            baseline: clean(baseline),
                        },
                        Act::Remove => Act::Remove,
                    };
                    op
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Where the journals start: changes at or before it count no more.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
struct Floor {
    at: u64,
    id: String,
}

impl Op {
    fn position(&self) -> Floor {
        Floor {
            at: self.at,
            id: self.id.clone(),
        }
    }

    fn above(&self, floor: &Floor) -> bool {
        (self.at, self.id.as_str()) > (floor.at, floor.id.as_str())
    }
}

/// Drops from a journal what is at or before `floor` or too old to count,
/// then, oldest first and of any kind, what does not fit, moving the floor
/// past it. Returns the journal's floor.
fn compact(ops: &mut Vec<Op>, floor: &Floor, now: u64) -> Floor {
    let mut floor = floor.clone().max(Floor {
        at: now.saturating_sub(KEPT_MS),
        id: String::new(),
    });
    ops.retain(|op| op.above(&floor));
    ops.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    let size = |op: &Op| serde_json::to_vec(op).map_or(0, |json| json.len() + 1);
    let mut total: usize = ops.iter().map(size).sum();
    while total > JOURNAL_BYTES && !ops.is_empty() {
        let op = ops.remove(0);
        total -= size(&op);
        floor = floor.max(op.position());
    }
    floor
}

/// What the journals together say, as the emoji the user uses most.
fn rank<'a>(ops: impl IntoIterator<Item = &'a Op>, now: u64) -> RecentEmoji {
    // A change can be in two journals: count it once.
    let mut unique: HashMap<&str, &Op> = HashMap::new();
    for op in ops {
        unique
            .entry(op.id.as_str())
            .and_modify(|kept| {
                if op.at < kept.at {
                    *kept = op;
                }
            })
            .or_insert(op);
    }
    let mut ordered: Vec<&Op> = unique.into_values().collect();
    ordered.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));

    // What each source counts as now: emoji, how and when.
    let mut sources: HashMap<&str, Vec<(EmojiUse, Kind, u64)>> = HashMap::new();
    let mut learned: HashSet<&str> = HashSet::new();
    let mut unlearned: HashMap<&str, HashSet<String>> = HashMap::new();
    for op in ordered {
        let source = op.source.as_str();
        match &op.act {
            Act::Add { kind, emojis } => {
                learned.insert(source);
                let uses = sources.entry(source).or_default();
                for used in emojis {
                    uses.retain(|(old, _, _)| old.key != used.key);
                    uses.push((used.clone(), *kind, op.at));
                }
            }
            Act::Edit { emojis, baseline } => {
                let before = sources.remove(source).unwrap_or_default();
                let not_counted = if learned.contains(source) {
                    HashSet::new()
                } else {
                    unlearned
                        .entry(source)
                        .or_insert_with(|| baseline.iter().map(|u| u.key.clone()).collect())
                        .clone()
                };
                let after = emojis
                    .iter()
                    .filter_map(|used| {
                        before
                            .iter()
                            .find(|(old, _, _)| old.key == used.key)
                            .cloned()
                            .or_else(|| {
                                (!not_counted.contains(&used.key))
                                    .then(|| (used.clone(), Kind::Message, op.at))
                            })
                    })
                    .collect();
                // An emoji that leaves the message counts like any other once
                // it comes back.
                if !learned.contains(source) {
                    let shown: HashSet<&str> = emojis.iter().map(|u| u.key.as_str()).collect();
                    unlearned.insert(
                        source,
                        not_counted
                            .into_iter()
                            .filter(|key| shown.contains(key.as_str()))
                            .collect(),
                    );
                }
                sources.insert(source, after);
            }
            Act::Remove => {
                sources.remove(source);
            }
        }
    }

    struct Score {
        used: EmojiUse,
        reaction: f64,
        message: f64,
        last: u64,
    }
    let mut scores: HashMap<String, Score> = HashMap::new();
    for (used, kind, at) in sources.into_values().flatten() {
        let decay = (-(now.saturating_sub(at) as f64) / HALF_LIFE_MS).exp2();
        let (reaction, message) = kind.weights();
        let score = scores.entry(used.key.clone()).or_insert_with(|| Score {
            used: used.clone(),
            reaction: 0.0,
            message: 0.0,
            last: 0,
        });
        score.reaction += reaction * decay;
        score.message += message * decay;
        if at >= score.last {
            // A custom emoji goes by the name it was used with last.
            score.used = used;
            score.last = at;
        }
    }
    let scores: Vec<Score> = scores.into_values().collect();
    let listed = |value: fn(&Score) -> f64| {
        let mut sorted: Vec<&Score> = scores.iter().collect();
        sorted.sort_by(|a, b| {
            value(b)
                .total_cmp(&value(a))
                .then_with(|| b.last.cmp(&a.last))
                .then_with(|| a.used.key.cmp(&b.used.key))
        });
        sorted
            .into_iter()
            .take(LISTED)
            .map(|score| score.used.clone())
            .collect()
    };
    RecentEmoji {
        reaction: listed(|s| s.reaction),
        message: listed(|s| s.message),
    }
}

// ------------------------------------------------------------------------
// What this device learns

/// A send the homeserver has not confirmed yet.
enum Pending {
    Event {
        /// Unknown for what an earlier run queued.
        event_type: Option<String>,
        content: Value,
    },
    /// A reaction to an event of ours that was itself still unsent.
    ReactToLocal {
        key: String,
        applies_to: String,
    },
    Redaction {
        redacts: String,
    },
}

/// What a device's journal in the account's data says, once decrypted.
#[derive(Clone, Debug, PartialEq)]
struct Journal {
    device: String,
    floor: Floor,
    ops: Vec<Op>,
    /// As the account's data has it, to tell whether it changed since.
    ciphertext: String,
}

/// What one slot of the account's data holds.
enum Slot {
    /// Never written: the slots after it were never written either.
    Missing,
    /// Free: written empty, or its journal was taken over.
    Empty,
    /// A journal this device cannot read: no backup key, or another one.
    Unreadable,
    Journal(Journal),
}

/// Intents kept across a restart, with when they were made.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Intents {
    /// Reactions about to be sent that the user joined: event and key.
    #[serde(default)]
    joins: Vec<(String, String, u64)>,
    /// Deletions about to be sent of the account's own messages.
    #[serde(default)]
    redactions: Vec<(String, u64)>,
    /// What a message showed before an edit about to be sent.
    #[serde(default)]
    baselines: Vec<(String, Vec<EmojiUse>, u64)>,
}

/// This device's journal as its stores keep it.
#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    ops: Vec<Value>,
    #[serde(default)]
    floor: Floor,
    /// The slot of the account's data it is written to.
    #[serde(default)]
    slot: Option<u32>,
    /// Changed since it was last written to the account's data.
    #[serde(default)]
    dirty: bool,
    /// The backup key it was last written with, by its public half.
    #[serde(default)]
    written_with: Option<String>,
    /// Devices whose journal was seen while they were not among the
    /// account's devices, with when that was first seen.
    #[serde(default)]
    missing: HashMap<String, u64>,
    #[serde(default)]
    intents: Intents,
    /// v1.9.3's journals, as the account's data has them, by type.
    #[serde(default)]
    legacy: HashMap<String, Value>,
    /// Whether the account's data was searched for them.
    #[serde(default)]
    legacy_checked: bool,
}

#[derive(Default)]
struct State {
    own: Vec<Op>,
    floor: Floor,
    slot: Option<u32>,
    /// Other devices' journals, by slot, as last decrypted.
    others: HashMap<u32, Journal>,
    /// v1.9.3's journals: as stored, and what they say once decrypted. They
    /// are only read.
    legacy_raw: HashMap<String, Value>,
    legacy: HashMap<String, Vec<Op>>,
    legacy_checked: bool,
    missing: HashMap<String, u64>,
    /// When the account's devices were last asked for.
    devices_checked: Option<u64>,
    pending: HashMap<String, Pending>,
    /// The order `pending` was filled in, oldest first.
    pending_order: VecDeque<String>,
    /// Transaction IDs of confirmed sends with their event IDs, newest last.
    sent: VecDeque<(String, String)>,
    joins: HashMap<(String, String), u64>,
    redactions: HashMap<String, u64>,
    baselines: HashMap<String, (Vec<EmojiUse>, u64)>,
    dirty: bool,
    /// Set once the journals were first read: nothing is listed before, so
    /// that what opens early does not take an empty list for the user's.
    loaded: bool,
    /// Counts changes to `own`, so that a write knows whether it is current.
    generation: u64,
    written_with: Option<String>,
}

/// Keeps at most `SENT_KEPT` of a map of intents, the newest.
fn bounded<K: Clone + Eq + std::hash::Hash, V>(map: &mut HashMap<K, V>, at: impl Fn(&V) -> u64) {
    while map.len() > SENT_KEPT {
        let Some(oldest) = map
            .iter()
            .min_by_key(|(_, value)| at(value))
            .map(|(key, _)| key.clone())
        else {
            return;
        };
        map.remove(&oldest);
    }
}

impl State {
    /// The floor that holds for every journal: the latest of theirs.
    fn effective_floor(&self) -> Floor {
        self.others
            .values()
            .map(|journal| &journal.floor)
            .chain(std::iter::once(&self.floor))
            .max()
            .cloned()
            .unwrap_or_default()
    }

    /// Every change the journals hold that counts.
    fn counting(&self) -> Vec<&Op> {
        let floor = self.effective_floor();
        self.own
            .iter()
            .chain(self.others.values().flat_map(|journal| &journal.ops))
            .chain(self.legacy.values().flatten())
            .filter(|op| op.above(&floor))
            .collect()
    }

    fn push(&mut self, op: Op, now: u64) -> bool {
        if self.own.iter().any(|known| known.id == op.id) {
            return false;
        }
        self.own.push(op);
        self.compact(now);
        self.dirty = true;
        self.generation += 1;
        true
    }

    fn compact(&mut self, now: u64) {
        let floor = self.effective_floor();
        self.floor = compact(&mut self.own, &floor, now);
    }

    /// Whether any journal holds a use of a source: one a removal would
    /// take back.
    fn counted(&self, source: &str) -> bool {
        self.counting()
            .iter()
            .any(|op| op.source == source && op.act != Act::Remove)
    }

    /// Whether any journal says that a source was learned.
    fn learned(&self, source: &str) -> bool {
        self.counting()
            .iter()
            .any(|op| op.source == source && matches!(op.act, Act::Add { .. }))
    }

    fn intents(&self) -> Intents {
        Intents {
            joins: self
                .joins
                .iter()
                .map(|((event, key), at)| (event.clone(), key.clone(), *at))
                .collect(),
            redactions: self
                .redactions
                .iter()
                .map(|(event, at)| (event.clone(), *at))
                .collect(),
            baselines: self
                .baselines
                .iter()
                .map(|(event, (emojis, at))| (event.clone(), emojis.clone(), *at))
                .collect(),
        }
    }

    /// Takes back the intents an earlier run kept, but those that its send
    /// queue no longer holds.
    fn restore_intents(&mut self, intents: Intents, now: u64) {
        let fresh = |at: u64| at.saturating_add(INTENT_KEPT_MS) >= now;
        self.joins = intents
            .joins
            .into_iter()
            .filter(|(_, _, at)| fresh(*at))
            .map(|(event, key, at)| ((event, key), at))
            .collect();
        self.redactions = intents
            .redactions
            .into_iter()
            .filter(|(_, at)| fresh(*at))
            .collect();
        self.baselines = intents
            .baselines
            .into_iter()
            .filter(|(_, _, at)| fresh(*at))
            .map(|(event, emojis, at)| (event, (emojis, at)))
            .collect();
    }

    fn learn(&mut self, pending: Pending, event_id: &str, now: u64) -> bool {
        match pending {
            // What may have been learned is taken back: the account's own
            // message with emoji, by its intent, or what a journal counts.
            // A moderator's removals of other people's messages are neither.
            Pending::Redaction { redacts } => {
                let intended = self.redactions.remove(&redacts).is_some();
                (intended || self.counted(&redacts))
                    && self.push(
                        Op {
                            id: event_id.to_owned(),
                            at: now,
                            source: redacts,
                            act: Act::Remove,
                        },
                        now,
                    )
            }
            Pending::ReactToLocal { key, applies_to } => {
                let Some(target) = self
                    .sent
                    .iter()
                    .find(|(txn, _)| *txn == applies_to)
                    .map(|(_, id)| id.clone())
                else {
                    return false;
                };
                self.learn_reaction(&target, &key, None, event_id, now)
            }
            Pending::Event {
                event_type,
                content,
            } => {
                let relation = content.get("m.relates_to");
                let rel_type = relation
                    .and_then(|r| r.get("rel_type"))
                    .and_then(Value::as_str);
                let reaction = match event_type.as_deref() {
                    Some(event_type) => event_type == "m.reaction",
                    None => rel_type == Some("m.annotation"),
                };
                if reaction {
                    let target = relation
                        .and_then(|r| r.get("event_id"))
                        .and_then(Value::as_str);
                    let key = relation.and_then(|r| r.get("key")).and_then(Value::as_str);
                    let (Some(target), Some(key)) = (target, key) else {
                        return false;
                    };
                    let shortcode = reaction_shortcode(&content);
                    self.learn_reaction(target, key, shortcode, event_id, now)
                } else if matches!(event_type.as_deref(), None | Some("m.room.message")) {
                    self.learn_message(&content, event_id, now)
                } else {
                    false
                }
            }
        }
    }

    fn learn_reaction(
        &mut self,
        target: &str,
        key: &str,
        shortcode: Option<&str>,
        event_id: &str,
        now: u64,
    ) -> bool {
        let Some(used) = emoji_use(key, shortcode) else {
            return false;
        };
        let kind = match self.joins.remove(&(target.to_owned(), key.to_owned())) {
            Some(_) => Kind::Join,
            None => Kind::Reaction,
        };
        let source = reaction_source(target, &used.key);
        self.push(
            Op {
                id: event_id.to_owned(),
                at: now,
                source,
                act: Act::Add {
                    kind,
                    emojis: vec![used],
                },
            },
            now,
        )
    }

    fn learn_message(&mut self, content: &Value, event_id: &str, now: u64) -> bool {
        let relation = content.get("m.relates_to");
        let edited = (relation
            .and_then(|r| r.get("rel_type"))
            .and_then(Value::as_str)
            == Some("m.replace"))
        .then(|| {
            relation
                .and_then(|r| r.get("event_id"))
                .and_then(Value::as_str)
        })
        .flatten();
        let body = match edited {
            Some(_) => content.get("m.new_content"),
            None => Some(content),
        };
        let Some(body) = body.filter(|body| body.is_object() && is_written(body)) else {
            return false;
        };
        let emojis = message_emojis(body);
        let (source, act) = match edited {
            Some(target) => {
                let baseline = self.baselines.remove(target).map(|(emojis, _)| emojis);
                // Without what the message showed before, an edit of a
                // message that was never learned cannot tell which of its
                // emoji are new.
                if baseline.is_none() && !self.learned(target) {
                    return false;
                }
                (
                    target.to_owned(),
                    Act::Edit {
                        emojis,
                        baseline: baseline.unwrap_or_default(),
                    },
                )
            }
            None if emojis.is_empty() => return false,
            None => (
                event_id.to_owned(),
                Act::Add {
                    kind: Kind::Message,
                    emojis,
                },
            ),
        };
        self.push(
            Op {
                id: event_id.to_owned(),
                at: now,
                source,
                act,
            },
            now,
        )
    }

    fn expect(&mut self, txn_id: String, pending: Pending) {
        while self.pending.len() >= PENDING_KEPT {
            let Some(oldest) = self.pending_order.pop_front() else {
                break;
            };
            self.pending.remove(&oldest);
        }
        if self.pending.insert(txn_id.clone(), pending).is_none() {
            self.pending_order.push_back(txn_id);
        }
    }

    /// Takes in a change of the send queue; says whether `own` changed.
    fn observe(&mut self, update: &RoomSendQueueUpdate, now: u64) -> bool {
        match update {
            RoomSendQueueUpdate::NewLocalEvent(echo) => {
                let pending = match &echo.content {
                    LocalEchoContent::Event {
                        serialized_event, ..
                    } => {
                        let (raw, event_type) = serialized_event.clone().into_raw();
                        let Some(content) = raw_value(&raw) else {
                            return false;
                        };
                        Pending::Event {
                            event_type: Some(event_type),
                            content,
                        }
                    }
                    LocalEchoContent::React {
                        key, applies_to, ..
                    } => Pending::ReactToLocal {
                        key: key.clone(),
                        applies_to: applies_to.to_string(),
                    },
                    LocalEchoContent::Redaction { redacts, .. } => Pending::Redaction {
                        redacts: redacts.to_string(),
                    },
                };
                self.expect(echo.transaction_id.to_string(), pending);
                false
            }
            RoomSendQueueUpdate::ReplacedLocalEvent {
                transaction_id,
                new_content,
            } => {
                if let Some(Pending::Event { content, .. }) =
                    self.pending.get_mut(transaction_id.as_str())
                    && let Some(new_content) = raw_value(&new_content.clone().into_raw().0)
                {
                    *content = new_content;
                }
                false
            }
            RoomSendQueueUpdate::CancelledLocalEvent { transaction_id } => {
                self.pending.remove(transaction_id.as_str());
                self.pending_order
                    .retain(|txn| txn != transaction_id.as_str());
                false
            }
            RoomSendQueueUpdate::SentEvent {
                transaction_id,
                event_id,
            } => {
                if self.sent.len() >= SENT_KEPT {
                    self.sent.pop_front();
                }
                self.sent
                    .push_back((transaction_id.to_string(), event_id.to_string()));
                self.pending_order
                    .retain(|txn| txn != transaction_id.as_str());
                match self.pending.remove(transaction_id.as_str()) {
                    Some(pending) => self.learn(pending, event_id.as_str(), now),
                    None => false,
                }
            }
            _ => false,
        }
    }

    /// Takes in what the slots of the account's data hold, read in order.
    /// Says whether this device's own journal has to be written again: its
    /// slot was taken by another device or emptied.
    fn take_slots(&mut self, slots: Vec<(u32, Slot)>, device: &str) -> bool {
        let mut rewrite = false;
        let mut seen = HashSet::new();
        for (index, slot) in slots {
            seen.insert(index);
            let mine = self.slot == Some(index);
            match slot {
                Slot::Missing => {
                    if mine {
                        rewrite = true;
                    }
                    break;
                }
                Slot::Empty => {
                    self.others.remove(&index);
                    if mine {
                        rewrite = true;
                    }
                }
                // Kept as last read: the key may come.
                Slot::Unreadable => {}
                Slot::Journal(journal) if journal.device == device => {
                    if self.slot.is_none() && self.own.is_empty() {
                        // This device's journal, which its stores lost.
                        self.slot = Some(index);
                        self.own = journal.ops;
                        self.floor = journal.floor;
                        self.others.remove(&index);
                    } else if !mine {
                        // A copy left in a slot this device had before.
                        self.others.insert(index, journal);
                    }
                }
                Slot::Journal(journal) => {
                    if mine {
                        // Another device wrote to it at the same time: this
                        // device takes another.
                        self.slot = None;
                        rewrite = true;
                    }
                    self.others.insert(index, journal);
                }
            }
        }
        self.others.retain(|index, _| seen.contains(index));
        if rewrite {
            self.dirty = true;
            self.generation += 1;
        }
        rewrite
    }

    /// The journals of devices no longer among the account's: those seen
    /// so for `GONE_AFTER_MS` on two readings, which this device takes
    /// over. A device that just signed in may not be listed yet; a device
    /// only offline stays listed.
    fn gone(&mut self, devices: &HashSet<String>, own: &str, now: u64) -> Vec<u32> {
        let listed: HashSet<&str> = self
            .others
            .values()
            .map(|journal| journal.device.as_str())
            .collect();
        self.missing
            .retain(|device, _| listed.contains(device.as_str()) && !devices.contains(device));
        let mut gone = Vec::new();
        for (index, journal) in &self.others {
            if journal.device == own {
                // This device's own, in a slot it had before.
                gone.push(*index);
            } else if !devices.contains(&journal.device) {
                let first = *self.missing.entry(journal.device.clone()).or_insert(now);
                if now.saturating_sub(first) >= GONE_AFTER_MS {
                    gone.push(*index);
                }
            }
        }
        gone.sort_unstable();
        gone
    }

    /// Takes the changes of a journal into this device's own.
    fn adopt(&mut self, journal: &Journal, now: u64) -> bool {
        let known: HashSet<String> = self.own.iter().map(|op| op.id.clone()).collect();
        let mut added = false;
        for op in &journal.ops {
            if !known.contains(&op.id) {
                self.own.push(op.clone());
                added = true;
            }
        }
        if added {
            self.compact(now);
            self.dirty = true;
            self.generation += 1;
        }
        added
    }
}

// ------------------------------------------------------------------------
// The account's part

/// The emoji usage of one account.
pub(crate) struct Usage {
    state: Mutex<State>,
    recent: SharedObservable<Option<Arc<RecentEmoji>>>,
    /// Wakes the task when a command changed this device's journal.
    changed: Notify,
    /// Wakes the task when a command made an intent to keep.
    intended: Notify,
}

impl Default for Usage {
    fn default() -> Self {
        Self {
            state: Default::default(),
            recent: SharedObservable::new(None),
            changed: Notify::new(),
            intended: Notify::new(),
        }
    }
}

fn now_ms() -> u64 {
    MilliSecondsSinceUnixEpoch::now().get().into()
}

impl Usage {
    /// Sends queued by an earlier run, by transaction ID with their content:
    /// learned once the homeserver confirms them.
    pub(super) fn queued(&self, txn_id: &str, content: Value) {
        self.state.lock().unwrap().expect(
            txn_id.to_owned(),
            Pending::Event {
                event_type: None,
                content,
            },
        );
    }

    /// A deletion queued by an earlier run.
    pub(super) fn queued_redaction(&self, txn_id: &str, redacts: &str) {
        self.state.lock().unwrap().expect(
            txn_id.to_owned(),
            Pending::Redaction {
                redacts: redacts.to_owned(),
            },
        );
    }

    /// A reaction is about to be sent: says whether the user joined it.
    pub(super) fn reacting(&self, event_id: &str, key: &str, joined: bool) {
        {
            let mut state = self.state.lock().unwrap();
            let target = (event_id.to_owned(), key.to_owned());
            if joined {
                state.joins.insert(target, now_ms());
                bounded(&mut state.joins, |at| *at);
            } else if state.joins.remove(&target).is_none() {
                return;
            }
        }
        self.intended.notify_one();
    }

    /// One of the account's own messages, with emoji, is about to be
    /// deleted: whichever device learned it, it no longer counts.
    pub(super) fn redacting(&self, event_id: &str) {
        {
            let mut state = self.state.lock().unwrap();
            state.redactions.insert(event_id.to_owned(), now_ms());
            bounded(&mut state.redactions, |at| *at);
        }
        self.intended.notify_one();
    }

    /// The user took a reaction back. It no longer counts, whichever device
    /// learned it, also one whose journal has not come yet.
    pub(super) fn reaction_withdrawn(&self, event_id: &str, key: &str) {
        let now = now_ms();
        let changed = {
            let mut state = self.state.lock().unwrap();
            state.joins.remove(&(event_id.to_owned(), key.to_owned()));
            let Some(used) = emoji_use(key, None) else {
                return;
            };
            let source = reaction_source(event_id, &used.key);
            let id = format!("withdrawn {source} {now}");
            state.push(
                Op {
                    id,
                    at: now,
                    source,
                    act: Act::Remove,
                },
                now,
            )
        };
        if changed {
            self.publish();
            self.changed.notify_one();
        }
    }

    /// An edit of a message is about to be sent: what the message showed
    /// before it.
    pub(super) fn editing(&self, event_id: &str, previous: &Value) {
        {
            let mut state = self.state.lock().unwrap();
            state
                .baselines
                .insert(event_id.to_owned(), (message_emojis(previous), now_ms()));
            bounded(&mut state.baselines, |(_, at)| *at);
        }
        self.intended.notify_one();
    }

    /// Ranks the journals again.
    fn publish(&self) {
        let recent = {
            let state = self.state.lock().unwrap();
            if !state.loaded {
                return;
            }
            rank(state.counting(), now_ms())
        };
        if self.recent.get().as_deref() != Some(&recent) {
            self.recent.set(Some(Arc::new(recent)));
        }
    }
}

/// What a message shows, for whether deleting it may take emoji back.
pub(super) fn shows_emoji(content: &Value) -> bool {
    let shown = content.get("m.new_content").unwrap_or(content);
    is_written(shown) && !message_emojis(shown).is_empty()
}

/// The slot an account data type is, if it is one.
fn slot_of(event_type: &str) -> Option<u32> {
    let index = event_type.strip_prefix(JOURNAL)?;
    if index.is_empty() || index.len() > 3 || !index.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let index: u32 = index.parse().ok()?;
    (index < SLOTS && index.to_string() == event_type[JOURNAL.len()..]).then_some(index)
}

fn slot_type(index: u32) -> String {
    format!("{JOURNAL}{index}")
}

/// The changes a v1.9.3 journal holds that make sense, past its floor.
fn read_legacy_ops(value: &Value) -> Vec<Op> {
    let floor = value
        .get("floor")
        .and_then(|floor| {
            Some(Floor {
                at: floor.get("at")?.as_u64()?,
                id: floor.get("id")?.as_str()?.to_owned(),
            })
        })
        .unwrap_or_default();
    let emojis = |items: Option<&Value>| -> Vec<EmojiUse> {
        let mut found: Vec<EmojiUse> = Vec::new();
        for item in items.and_then(Value::as_array).into_iter().flatten() {
            let Some(key) = item.get("key").and_then(Value::as_str) else {
                continue;
            };
            let shortcode = item.get("shortcode").and_then(Value::as_str);
            if let Some(used) = emoji_use(key, shortcode) {
                found.retain(|known| known.key != used.key);
                found.push(used);
            }
        }
        found
    };
    value
        .get("operations")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|op| {
            let id = op.get("id")?.as_str()?.to_owned();
            let source = op.get("target")?.as_str()?.to_owned();
            let at = op.get("at")?.as_u64()?;
            let act = match op.get("kind")?.as_str()? {
                "reaction" => Act::Add {
                    kind: Kind::Reaction,
                    emojis: emojis(op.get("emojis")),
                },
                "join" => Act::Add {
                    kind: Kind::Join,
                    emojis: emojis(op.get("emojis")),
                },
                "message" => Act::Add {
                    kind: Kind::Message,
                    emojis: emojis(op.get("emojis")),
                },
                "edit" => Act::Edit {
                    emojis: emojis(op.get("emojis")),
                    baseline: emojis(op.get("baseline")),
                },
                "remove" => Act::Remove,
                _ => return None,
            };
            Some(Op {
                id,
                at,
                source,
                act,
            })
        })
        .filter(|op| op.above(&floor))
        .collect()
}

/// Decrypts a v1.9.3 journal with the backup key, as v1.9.3 encrypted it.
fn decrypt_legacy(key: &BackupDecryptionKey, event_type: &str, content: &Value) -> Option<Vec<Op>> {
    let data: AesHmacSha2EncryptedData =
        serde_json::from_value(content.get("encryptedBackup")?.clone()).ok()?;
    let plaintext = key
        .decrypt_secret_storage_item(&data, &format!("dirac-emoji-usage:{event_type}"))
        .ok()?;
    let value: Value = serde_json::from_slice(&plaintext).ok()?;
    Some(read_legacy_ops(&value))
}

impl Active {
    pub(super) async fn recent_emoji_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut changes = self.emoji.recent.subscribe();
        let mut last = None;
        loop {
            // Nothing until the journals were read.
            if let Some(recent) = changes.get()
                && last.as_ref() != Some(&recent)
            {
                emitter.snap(&*recent);
                last = Some(recent);
            }
            if changes.next().await.is_none() {
                return Ok(());
            }
        }
    }

    async fn load_journal(&self) {
        let stored = match self.client.state_store().get_custom_value(STORED).await {
            Ok(Some(bytes)) => serde_json::from_slice::<Stored>(&bytes).unwrap_or_default(),
            Ok(None) => Stored::default(),
            Err(error) => {
                tracing::warn!(%error, "could not read the emoji usage");
                Stored::default()
            }
        };
        let mut state = self.emoji.state.lock().unwrap();
        state.own = read_ops(&json!({ "ops": stored.ops }));
        state.floor = stored.floor;
        state.slot = stored.slot;
        state.dirty = stored.dirty;
        state.written_with = stored.written_with;
        state.missing = stored.missing;
        state.restore_intents(stored.intents, now_ms());
        state.legacy_raw = stored.legacy;
        state.legacy_checked = stored.legacy_checked;
    }

    async fn store_journal(&self) {
        let stored = {
            let state = self.emoji.state.lock().unwrap();
            Stored {
                ops: state
                    .own
                    .iter()
                    .filter_map(|op| serde_json::to_value(op).ok())
                    .collect(),
                floor: state.floor.clone(),
                slot: state.slot,
                dirty: state.dirty,
                written_with: state.written_with.clone(),
                missing: state.missing.clone(),
                intents: state.intents(),
                legacy: state.legacy_raw.clone(),
                legacy_checked: state.legacy_checked,
            }
        };
        let Ok(bytes) = serde_json::to_vec(&stored) else {
            return;
        };
        if let Err(error) = self
            .client
            .state_store()
            .set_custom_value(STORED, bytes)
            .await
        {
            tracing::warn!(%error, "could not store the emoji usage");
        }
    }

    fn device(&self) -> String {
        self.client
            .device_id()
            .map(ToString::to_string)
            .unwrap_or_default()
    }

    async fn backup_key(&self) -> Option<BackupDecryptionKey> {
        self.client
            .encryption()
            .backups()
            .decryption_key()
            .await
            .ok()
            .flatten()
    }

    /// What a slot holds, given its content.
    fn slot_from(
        &self,
        key: Option<&BackupDecryptionKey>,
        index: u32,
        content: Option<Value>,
    ) -> Slot {
        let Some(content) = content else {
            return Slot::Missing;
        };
        let Some(data) = content.get("data") else {
            return Slot::Empty;
        };
        let Some(key) = key else {
            return Slot::Unreadable;
        };
        let read = || -> Option<Journal> {
            let ciphertext = data.get("ciphertext")?.as_str()?.to_owned();
            let data: AesHmacSha2EncryptedData = serde_json::from_value(data.clone()).ok()?;
            let plaintext = key.decrypt_app_data(&data, &slot_type(index)).ok()?;
            let value: Value = serde_json::from_slice(&plaintext).ok()?;
            Some(Journal {
                device: value.get("device")?.as_str()?.to_owned(),
                floor: serde_json::from_value(value.get("floor")?.clone()).unwrap_or_default(),
                ops: read_ops(&value),
                ciphertext,
            })
        };
        read().map_or(Slot::Unreadable, Slot::Journal)
    }

    /// Reads every slot from the account's data as this device has it.
    async fn read_slots(&self) {
        let key = self.backup_key().await;
        let mut slots = Vec::new();
        for index in 0..SLOTS {
            let content = self
                .client
                .account()
                .account_data_raw(GlobalAccountDataEventType::from(slot_type(index).as_str()))
                .await
                .ok()
                .flatten()
                .and_then(|raw| raw_value(&raw));
            let slot = self.slot_from(key.as_ref(), index, content);
            let missing = matches!(slot, Slot::Missing);
            slots.push((index, slot));
            if missing {
                break;
            }
        }
        let device = self.device();
        let mut state = self.emoji.state.lock().unwrap();
        state.take_slots(slots, &device);
        state.compact(now_ms());
    }

    /// Decrypts v1.9.3's journals that are not yet.
    async fn read_legacy(&self) {
        let Some(key) = self.backup_key().await else {
            return;
        };
        let mut state = self.emoji.state.lock().unwrap();
        let unread: Vec<(String, Value)> = state
            .legacy_raw
            .iter()
            .filter(|(event_type, _)| !state.legacy.contains_key(*event_type))
            .map(|(event_type, content)| (event_type.clone(), content.clone()))
            .collect();
        for (event_type, content) in unread {
            if let Some(ops) = decrypt_legacy(&key, &event_type, &content) {
                state.legacy.insert(event_type, ops);
            }
        }
    }

    /// Finds v1.9.3's journals in the account's data, once: a sync request
    /// of its own that asks for nothing but them.
    async fn find_legacy(&self) {
        if self.emoji.state.lock().unwrap().legacy_checked {
            return;
        }
        let filter = json!({
            "account_data": { "types": [format!("{LEGACY}*")] },
            "presence": { "types": [] },
            "room": { "rooms": [] },
        });
        let request = RawRequestParams {
            method: "GET".to_owned(),
            path: "/_matrix/client/v3/sync".to_owned(),
            query: Some(vec![
                ("filter".to_owned(), filter.to_string()),
                ("timeout".to_owned(), "0".to_owned()),
            ]),
            body: None,
        };
        let response = match self.raw_request(request).await {
            Ok(response) => response,
            Err(error) => {
                tracing::debug!(error = %error.message, "could not look for older emoji usage");
                return;
            }
        };
        let found: Vec<(String, Value)> = response
            .pointer("/account_data/events")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|event| {
                let event_type = event.get("type")?.as_str()?;
                event_type
                    .starts_with(LEGACY)
                    .then(|| Some((event_type.to_owned(), event.get("content")?.clone())))
                    .flatten()
            })
            .collect();
        {
            let mut state = self.emoji.state.lock().unwrap();
            for (event_type, content) in found {
                state.legacy.remove(&event_type);
                state.legacy_raw.insert(event_type, content);
            }
            state.legacy_checked = true;
        }
        self.read_legacy().await;
        self.store_journal().await;
    }

    /// Takes in a v1.9.3 journal that changed.
    async fn legacy_arrived(&self, event_type: &str) {
        let Some(content) = self
            .client
            .account()
            .account_data_raw(GlobalAccountDataEventType::from(event_type))
            .await
            .ok()
            .flatten()
            .and_then(|raw| raw_value(&raw))
        else {
            return;
        };
        {
            let mut state = self.emoji.state.lock().unwrap();
            state.legacy.remove(event_type);
            state.legacy_raw.insert(event_type.to_owned(), content);
        }
        self.read_legacy().await;
        self.store_journal().await;
    }

    /// A slot as the homeserver has it now.
    async fn fetch_slot(&self, index: u32) -> Result<Option<Value>> {
        Ok(self
            .client
            .account()
            .fetch_account_data(GlobalAccountDataEventType::from(slot_type(index).as_str()))
            .await
            .context("reading the emoji usage")?
            .and_then(|raw| raw_value(&raw)))
    }

    async fn put_slot(&self, index: u32, content: &Value) -> Result<()> {
        self.client
            .account()
            .set_account_data_raw(
                GlobalAccountDataEventType::from(slot_type(index).as_str()),
                Raw::from_json(serde_json::value::to_raw_value(content).context("the journal")?),
            )
            .await
            .context("writing the emoji usage")?;
        Ok(())
    }

    /// A free slot, as the homeserver has the slots now: the first one empty
    /// or never written.
    async fn free_slot(&self, skip: &HashSet<u32>) -> Result<Option<u32>> {
        for index in 0..SLOTS {
            if skip.contains(&index) {
                continue;
            }
            match self.fetch_slot(index).await? {
                None => return Ok(Some(index)),
                Some(content) if content.get("data").is_none() => return Ok(Some(index)),
                Some(_) => {}
            }
        }
        Ok(None)
    }

    /// Writes this device's journal to its slot of the account's data,
    /// taking a free one first if it has none. `Ok(false)` when there is no
    /// backup key to encrypt it with yet, or no slot is free.
    async fn write_journal(&self) -> Result<bool> {
        let Some(key) = self
            .client
            .encryption()
            .backups()
            .decryption_key()
            .await
            .context("reading the backup key")?
        else {
            return Ok(false);
        };
        let key_id = key.megolm_v1_public_key().to_base64();
        let device = self.device();
        let mut taken = HashSet::new();
        for _ in 0..3 {
            let (ops, floor, slot, generation) = {
                let state = self.emoji.state.lock().unwrap();
                (
                    state.own.clone(),
                    state.floor.clone(),
                    state.slot,
                    state.generation,
                )
            };
            let index = match slot {
                Some(index) => index,
                None => match self.free_slot(&taken).await? {
                    Some(index) => index,
                    None => {
                        tracing::info!("no slot is free for this device's emoji usage");
                        return Ok(false);
                    }
                },
            };
            let plaintext = serde_json::to_vec(&json!({
                "device": device,
                "floor": floor,
                "ops": ops,
            }))
            .context("the journal")?;
            let data = key.encrypt_app_data(plaintext, &slot_type(index));
            let content = json!({ "key": key_id, "data": data });
            self.put_slot(index, &content).await?;
            // Two devices taking the same slot at once: the one whose write
            // the homeserver kept has it.
            let kept = self.fetch_slot(index).await?;
            if kept.as_ref().and_then(|c| c.pointer("/data/ciphertext"))
                != content.pointer("/data/ciphertext")
            {
                if slot.is_none() {
                    taken.insert(index);
                    continue;
                }
                // Taken over meanwhile: read again before writing again.
                let mut state = self.emoji.state.lock().unwrap();
                state.slot = None;
                return Ok(false);
            }
            let mut state = self.emoji.state.lock().unwrap();
            state.slot = Some(index);
            state.others.remove(&index);
            if state.generation == generation {
                state.dirty = false;
            }
            state.written_with = Some(key_id);
            return Ok(true);
        }
        Ok(false)
    }

    /// Takes over the journals of devices that are gone, and empties their
    /// slots for others: what those devices learned stays, in this device's
    /// journal, and the account's data does not grow with every device that
    /// ever wrote. Asks for the account's devices at most every
    /// `DEVICES_EVERY_MS`.
    async fn take_over_gone(&self) -> Result<()> {
        let now = now_ms();
        {
            let state = self.emoji.state.lock().unwrap();
            if state.slot.is_none()
                || state.others.is_empty()
                || state
                    .devices_checked
                    .is_some_and(|at| now.saturating_sub(at) < DEVICES_EVERY_MS)
            {
                return Ok(());
            }
        }
        let devices: HashSet<String> = self
            .client
            .devices()
            .await
            .context("listing the account's devices")?
            .devices
            .iter()
            .map(|device| device.device_id.to_string())
            .collect();
        let device = self.device();
        let gone: Vec<(u32, Journal)> = {
            let mut state = self.emoji.state.lock().unwrap();
            state.devices_checked = Some(now);
            let gone = state.gone(&devices, &device, now);
            gone.into_iter()
                .filter_map(|index| Some((index, state.others.get(&index)?.clone())))
                .collect()
        };
        if gone.is_empty() {
            self.store_journal().await;
            return Ok(());
        }
        {
            let mut state = self.emoji.state.lock().unwrap();
            for (_, journal) in &gone {
                state.adopt(journal, now);
            }
        }
        self.store_journal().await;
        // What they learned is in this device's journal before theirs go.
        if !self.write_journal().await? {
            return Ok(());
        }
        for (index, journal) in gone {
            // Only as it was read: a device that wrote it since is there.
            let now_there = self.fetch_slot(index).await?;
            if now_there
                .as_ref()
                .and_then(|content| content.pointer("/data/ciphertext"))
                .and_then(Value::as_str)
                != Some(journal.ciphertext.as_str())
            {
                continue;
            }
            self.put_slot(index, &json!({})).await?;
            let mut state = self.emoji.state.lock().unwrap();
            state.others.remove(&index);
            state.missing.remove(&journal.device);
        }
        self.store_journal().await;
        Ok(())
    }

    /// Whether this device's journal is to be written: it changed, or was
    /// written with a backup key that is not the one in use.
    async fn journal_outdated(&self) -> bool {
        let key = self
            .backup_key()
            .await
            .map(|key| key.megolm_v1_public_key().to_base64());
        let state = self.emoji.state.lock().unwrap();
        state.dirty || (key.is_some() && key != state.written_with && !state.own.is_empty())
    }
}

/// Learns from the send queue and keeps the journals in step, for as long
/// as the account is logged in. `updates` is subscribed to before anything
/// is sent.
pub(super) async fn run(active: Arc<Active>, mut updates: broadcast::Receiver<SendQueueUpdate>) {
    // The send queue's channel holds few updates, and a journal write takes
    // a while: they are taken off it at once, so that none is missed.
    let (forward, mut sends) = mpsc::unbounded_channel::<SendQueueUpdate>();
    spawn(async move {
        loop {
            match updates.recv().await {
                Ok(update) => {
                    if forward.send(update).is_err() {
                        return;
                    }
                }
                Err(broadcast::error::RecvError::Lagged(missed)) => {
                    tracing::warn!(missed, "missed sends while learning the emoji used");
                }
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    });
    active.load_journal().await;

    // Journals arriving from other devices.
    let (arrived, mut arrivals) = mpsc::unbounded_channel::<String>();
    let handle =
        active
            .client
            .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                let event_type = serde_json::from_str::<Value>(raw.get())
                    .ok()
                    .and_then(|event| event.get("type")?.as_str().map(ToOwned::to_owned));
                if let Some(event_type) = event_type
                    && (slot_of(&event_type).is_some() || event_type.starts_with(LEGACY))
                {
                    let _ = arrived.send(event_type);
                }
                async {}
            });
    let _guard = active.client.event_handler_drop_guard(handle);
    let mut backup = Box::pin(active.client.encryption().backups().state_stream());

    active.read_slots().await;
    active.read_legacy().await;
    active.emoji.state.lock().unwrap().loaded = true;
    active.emoji.publish();
    active.find_legacy().await;
    active.emoji.publish();

    // When to write the journal, in milliseconds: set once, so that a
    // stream of changes does not keep putting it off.
    let mut write_at = active
        .journal_outdated()
        .await
        .then(|| now_ms() + WRITE_DELAY_MS);
    let mut failures = 0u32;
    loop {
        let timer = async {
            match write_at {
                Some(at) => sleep(Duration::from_millis(at.saturating_sub(now_ms()))).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            update = sends.recv() => {
                let Some(update) = update else {
                    return;
                };
                let mut changed = false;
                for update in std::iter::once(update).chain(std::iter::from_fn(|| sends.try_recv().ok())) {
                    changed |= active.emoji.state.lock().unwrap().observe(&update.update, now_ms());
                }
                if changed {
                    active.emoji.publish();
                    active.store_journal().await;
                    write_at.get_or_insert(now_ms() + WRITE_DELAY_MS);
                }
            }
            () = active.emoji.changed.notified() => {
                active.store_journal().await;
                write_at.get_or_insert(now_ms() + WRITE_DELAY_MS);
            }
            () = active.emoji.intended.notified() => {
                active.store_journal().await;
            }
            Some(event_type) = arrivals.recv() => {
                // Several may arrive in one sync.
                let mut types = vec![event_type];
                while let Ok(more) = arrivals.try_recv() {
                    types.push(more);
                }
                if types.iter().any(|t| slot_of(t).is_some()) {
                    active.read_slots().await;
                }
                for event_type in types.iter().filter(|t| t.starts_with(LEGACY)) {
                    active.legacy_arrived(event_type).await;
                }
                active.emoji.publish();
                if active.journal_outdated().await {
                    active.store_journal().await;
                    write_at.get_or_insert(now_ms() + WRITE_DELAY_MS);
                }
            }
            Some(_) = backup.next() => {
                // A backup key may have come or changed.
                active.read_slots().await;
                active.read_legacy().await;
                active.emoji.publish();
                if active.journal_outdated().await {
                    write_at.get_or_insert(now_ms() + WRITE_DELAY_MS);
                }
            }
            () = timer => {
                write_at = match active.write_journal().await {
                    Ok(written) => {
                        failures = 0;
                        if written && let Err(error) = active.take_over_gone().await {
                            tracing::debug!(%error, "could not take over the emoji usage of gone devices");
                        }
                        // Taken over by another device meanwhile: read the
                        // slots, then write to a free one.
                        if !written && active.emoji.state.lock().unwrap().slot.is_none() {
                            active.read_slots().await;
                        }
                        None
                    }
                    Err(error) => {
                        tracing::warn!(%error, "could not write the emoji usage");
                        failures += 1;
                        Some(now_ms() + retry_delay_ms(failures))
                    }
                };
                active.store_journal().await;
                if write_at.is_none() && active.journal_outdated().await && active.backup_key().await.is_some() {
                    // Changed while it was written.
                    write_at = Some(now_ms() + WRITE_DELAY_MS);
                }
            }
        }
    }
}

/// How long to wait after failed writes before the next try: longer after
/// each, as a homeserver limiting the rate wants.
fn retry_delay_ms(failures: u32) -> u64 {
    (RETRY_DELAY_MS << failures.saturating_sub(1).min(5)).min(RETRY_MAX_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn used(key: &str) -> EmojiUse {
        EmojiUse {
            key: key.to_owned(),
            shortcode: None,
        }
    }

    fn keys(list: &[EmojiUse]) -> Vec<&str> {
        list.iter().map(|u| u.key.as_str()).collect()
    }

    fn add(id: &str, at: u64, source: &str, kind: Kind, emojis: &[&str]) -> Op {
        Op {
            id: id.to_owned(),
            at,
            source: source.to_owned(),
            act: Act::Add {
                kind,
                emojis: emojis.iter().map(|k| used(k)).collect(),
            },
        }
    }

    #[test]
    fn emoji_are_found_in_text_and_html_but_not_in_quotes_code_or_addresses() {
        let found = message_emojis(&json!({
            "msgtype": "m.text",
            "body": "> <@a:x> 🙈 quoted\n\nhi 👍🏽 and ❤️ and ❤ again, https://x.org/🎉 👨‍👩‍👧 🇫🇷 1️⃣ ok",
        }));
        assert_eq!(keys(&found), ["👍🏽", "❤", "👨‍👩‍👧", "🇫🇷", "1⃣"]);

        let found = message_emojis(&json!({
            "msgtype": "m.text",
            "body": "fallback 😀",
            "format": "org.matrix.custom.html",
            "formatted_body": "<mx-reply><blockquote>🙈</blockquote></mx-reply>\
                <p>yes 🎉 <code>🚫</code></p><pre>🚫</pre>\
                <img data-mx-emoticon src=\"mxc://x.org/party\" alt=\":party:\" height=\"32\">\
                <img src=\"mxc://x.org/photo\" alt=\"no\">",
        }));
        assert_eq!(
            found,
            [
                used("🎉"),
                EmojiUse {
                    key: "mxc://x.org/party".to_owned(),
                    shortcode: Some(":party:".to_owned()),
                },
            ]
        );
    }

    #[test]
    fn every_emoji_the_picker_offers_is_learned() {
        // The web client's picker, with every skin tone and flag, as
        // `plugins/emoji.test.ts` checks it there.
        let offered = include_str!("../../tests/picker-emoji.txt");
        let unknown: Vec<&str> = offered
            .lines()
            .filter(|emoji| emoji_key(emoji).is_none())
            .collect();
        assert_eq!(unknown, Vec::<&str>::new());
        // A regional indicator letter alone, as the picker offers it.
        assert_eq!(emoji_key("🇦").as_deref(), Some("🇦"));
        assert_eq!(
            keys(&message_emojis(
                &json!({ "msgtype": "m.text", "body": "🇿 🇫🇷" })
            )),
            ["🇿", "🇫🇷"]
        );
        assert_eq!(emoji_key("🇦🇦🇦"), None);
    }

    #[test]
    fn only_what_the_user_wrote_counts() {
        assert!(is_written(&json!({ "msgtype": "m.text", "body": "a" })));
        assert!(!is_written(
            &json!({ "msgtype": "m.image", "body": "🎉.png" })
        ));
        assert!(!is_written(
            &json!({ "msgtype": "m.image", "body": "🎉.png", "filename": "🎉.png" })
        ));
        assert!(is_written(
            &json!({ "msgtype": "m.image", "body": "nice 🎉", "filename": "a.png" })
        ));
        assert_eq!(emoji_use("hello", None), None);
        assert_eq!(emoji_use("mxc://x", None), None);
        assert_eq!(
            emoji_use("mxc://x.org/a", None)
                .unwrap()
                .shortcode
                .as_deref(),
            Some("emoji")
        );
    }

    #[test]
    fn uses_rank_by_kind_and_age() {
        let now = 400 * DAY_MS;
        let ops = [
            // A reaction used twice long ago, one used once now.
            add("$1", now - 60 * DAY_MS, "$a 😂", Kind::Reaction, &["😂"]),
            add("$2", now - 60 * DAY_MS, "$b 😂", Kind::Reaction, &["😂"]),
            add("$3", now, "$c 👍", Kind::Reaction, &["👍"]),
            // In messages, three times.
            add("$4", now, "$4", Kind::Message, &["🎉"]),
            add("$5", now, "$5", Kind::Message, &["🎉"]),
            add("$6", now, "$6", Kind::Message, &["🎉"]),
            // Joined: half a reaction.
            add("$7", now - DAY_MS, "$d 🙏", Kind::Join, &["🙏"]),
        ];
        let recent = rank(&ops, now);
        assert_eq!(keys(&recent.reaction), ["👍", "🎉", "🙏", "😂"]);
        assert_eq!(keys(&recent.message), ["🎉", "👍", "🙏", "😂"]);
    }

    #[test]
    fn removals_and_edits_change_what_counts() {
        let now = 400 * DAY_MS;
        let ops = [
            add("$1", now, "$1", Kind::Message, &["🎉", "👍"]),
            // Edited: 👍 goes, 🙈 comes.
            Op {
                id: "$2".to_owned(),
                at: now + 1,
                source: "$1".to_owned(),
                act: Act::Edit {
                    emojis: vec![used("🎉"), used("🙈")],
                    baseline: vec![],
                },
            },
            // A reaction taken back, then given again, then taken back.
            add("$3", now, "$x 😂", Kind::Reaction, &["😂"]),
            Op {
                id: "w1".to_owned(),
                at: now + 1,
                source: "$x 😂".to_owned(),
                act: Act::Remove,
            },
            add("$4", now + 2, "$x 😂", Kind::Reaction, &["😂"]),
            // An old message edited to add 🚀: what it had stays unlearned,
            // also through a second edit.
            Op {
                id: "$5".to_owned(),
                at: now,
                source: "$old".to_owned(),
                act: Act::Edit {
                    emojis: vec![used("🐱"), used("🚀")],
                    baseline: vec![used("🐱")],
                },
            },
            Op {
                id: "$6".to_owned(),
                at: now + 1,
                source: "$old".to_owned(),
                act: Act::Edit {
                    emojis: vec![used("🐱"), used("🚀")],
                    baseline: vec![],
                },
            },
            // Deleted.
            add("$7", now, "$7", Kind::Message, &["💩"]),
            Op {
                id: "$8".to_owned(),
                at: now + 1,
                source: "$7".to_owned(),
                act: Act::Remove,
            },
        ];
        let recent = rank(&ops, now + 2);
        let mut message = keys(&recent.message);
        message.sort();
        let mut expected = vec!["🎉", "🙈", "😂", "🚀"];
        expected.sort();
        assert_eq!(message, expected);
    }

    #[test]
    fn a_journal_from_the_account_data_is_read_with_care() {
        let ops = read_ops(&json!({ "ops": [
            { "id": "$1", "at": 5, "source": "$1", "act": "add", "kind": "message",
              "emojis": [{ "key": "🎉" }, { "key": "not an emoji" }, { "key": "❤️" }] },
            { "id": "$2", "at": -1, "source": "$1", "act": "remove" },
            { "id": "$3", "source": "$1", "act": "remove" },
            "junk",
            { "id": "$4", "at": 6, "source": "$1", "act": "remove" },
        ]}));
        assert_eq!(ops.len(), 2);
        assert_eq!(
            ops[0].act,
            Act::Add {
                kind: Kind::Message,
                emojis: vec![used("🎉"), used("❤")],
            }
        );
    }

    #[test]
    fn the_send_queue_teaches_confirmed_sends_only() {
        let mut state = State::default();
        let learn = |state: &mut State, txn: &str, content: Value| {
            state.pending.insert(
                txn.to_owned(),
                Pending::Event {
                    event_type: Some(
                        if content
                            .get("m.relates_to")
                            .and_then(|r| r.get("key"))
                            .is_some()
                        {
                            "m.reaction"
                        } else {
                            "m.room.message"
                        }
                        .to_owned(),
                    ),
                    content,
                },
            );
        };
        learn(
            &mut state,
            "t1",
            json!({ "msgtype": "m.text", "body": "yay 🎉" }),
        );
        learn(
            &mut state,
            "t2",
            json!({ "msgtype": "m.text", "body": "no emoji" }),
        );
        state.joins.insert(("$x".to_owned(), "👍".to_owned()), 0);
        learn(
            &mut state,
            "t3",
            json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$x", "key": "👍" } }),
        );
        learn(
            &mut state,
            "t4",
            json!({ "msgtype": "m.text", "body": "cancelled 😢" }),
        );
        let sent = |txn: &str, id: &str| RoomSendQueueUpdate::SentEvent {
            transaction_id: txn.into(),
            event_id: id.try_into().unwrap(),
        };
        assert!(state.observe(&sent("t1", "$e1"), 10));
        assert!(!state.observe(&sent("t2", "$e2"), 11));
        assert!(state.observe(&sent("t3", "$e3"), 12));
        assert!(!state.observe(
            &RoomSendQueueUpdate::CancelledLocalEvent {
                transaction_id: "t4".into()
            },
            13
        ));
        assert!(!state.observe(&sent("t4", "$e4"), 14));
        // The same confirmation twice counts once.
        assert!(!state.observe(&sent("t1", "$e1"), 15));

        let recent = rank(&state.own, 20);
        assert_eq!(keys(&recent.reaction), ["👍", "🎉"]);
        assert_eq!(keys(&recent.message), ["🎉", "👍"]);
        assert_eq!(
            state.own[1].act,
            Act::Add {
                kind: Kind::Join,
                emojis: vec![used("👍")],
            }
        );
    }

    fn remove(id: &str, at: u64, source: &str) -> Op {
        Op {
            id: id.to_owned(),
            at,
            source: source.to_owned(),
            act: Act::Remove,
        }
    }

    fn journal(device: &str, floor: Floor, ops: Vec<Op>) -> Journal {
        Journal {
            device: device.to_owned(),
            floor,
            ops,
            ciphertext: format!("ciphertext of {device}"),
        }
    }

    fn message_keys(state: &State, now: u64) -> Vec<String> {
        rank(state.counting(), now)
            .message
            .into_iter()
            .map(|u| u.key)
            .collect()
    }

    #[test]
    fn removals_cannot_crowd_out_new_uses_wherever_their_uses_are() {
        let now = 800 * DAY_MS;
        let mut state = State::default();
        // Another device learned hundreds of messages, which this device
        // deletes: its removals refer to uses in the other journal.
        let sources: Vec<String> = (0..300)
            .map(|i| format!("$learned_elsewhere_message_with_a_long_event_id_{i:03}"))
            .collect();
        let uses = sources
            .iter()
            .enumerate()
            .map(|(i, source)| {
                add(
                    source,
                    now - 1000 + i as u64,
                    source,
                    Kind::Message,
                    &["🙈"],
                )
            })
            .collect();
        state
            .others
            .insert(0, journal("OTHER", Floor::default(), uses));
        for (i, source) in sources.iter().enumerate() {
            state.push(
                remove(&format!("$deletion{i:03}"), now - 600 + i as u64, source),
                now,
            );
        }
        state.push(add("$new", now, "$new", Kind::Message, &["🎉"]), now);
        assert!(state.own.iter().any(|op| op.id == "$new"));
        assert!(serde_json::to_vec(&state.own).unwrap().len() <= JOURNAL_BYTES + 2);
        // What the dropped removals took back stays taken back.
        assert_eq!(message_keys(&state, now), ["🎉"]);
    }

    #[test]
    fn the_latest_floor_holds_for_every_journal() {
        let now = 800 * DAY_MS;
        let mut state = State::default();
        let floor = Floor {
            at: now - 10,
            id: "$f".to_owned(),
        };
        state.others.insert(
            3,
            journal(
                "OTHER",
                floor.clone(),
                vec![add("$late", now - 5, "$late", Kind::Message, &["🚀"])],
            ),
        );
        state.others.insert(
            4,
            journal(
                "THIRD",
                Floor::default(),
                vec![add("$early", now - 20, "$early", Kind::Message, &["🐢"])],
            ),
        );
        state.push(
            add("$mine_old", now - 30, "$mine_old", Kind::Message, &["🐌"]),
            now,
        );
        state.push(add("$mine", now, "$mine", Kind::Message, &["🎉"]), now);
        assert_eq!(state.floor, floor);
        assert!(!state.own.iter().any(|op| op.id == "$mine_old"));
        let mut keys = message_keys(&state, now);
        keys.sort();
        assert_eq!(keys, ["🎉", "🚀"]);
    }

    #[test]
    fn a_slot_taken_by_another_device_is_given_up_and_an_emptied_one_written_again() {
        let mut state = State {
            slot: Some(1),
            own: vec![add("$mine", 5, "$mine", Kind::Message, &["🎉"])],
            ..State::default()
        };
        let other = journal("OTHER", Floor::default(), vec![]);
        // Emptied by a device that thought this one gone.
        assert!(state.take_slots(
            vec![
                (0, Slot::Journal(other.clone())),
                (1, Slot::Empty),
                (2, Slot::Missing)
            ],
            "MINE"
        ));
        assert_eq!(state.slot, Some(1));
        assert!(state.dirty);
        state.dirty = false;
        // Written by another device at the same time.
        assert!(state.take_slots(
            vec![
                (0, Slot::Journal(other.clone())),
                (1, Slot::Journal(journal("NEW", Floor::default(), vec![]))),
                (2, Slot::Missing)
            ],
            "MINE"
        ));
        assert_eq!(state.slot, None);
        assert_eq!(state.others.len(), 2);
        // A device whose stores lost its journal finds it again.
        let mut fresh = State::default();
        fresh.take_slots(
            vec![
                (
                    0,
                    Slot::Journal(journal(
                        "MINE",
                        Floor::default(),
                        vec![add("$a", 1, "$a", Kind::Message, &["🦊"])],
                    )),
                ),
                (1, Slot::Missing),
            ],
            "MINE",
        );
        assert_eq!(fresh.slot, Some(0));
        assert_eq!(fresh.own.len(), 1);
        assert!(fresh.others.is_empty());
    }

    #[test]
    fn a_device_is_taken_over_only_after_a_day_away() {
        let mut state = State::default();
        state
            .others
            .insert(0, journal("GONE", Floor::default(), vec![]));
        state
            .others
            .insert(1, journal("HERE", Floor::default(), vec![]));
        state
            .others
            .insert(2, journal("MINE", Floor::default(), vec![]));
        let devices: HashSet<String> = ["HERE".to_owned(), "MINE".to_owned()].into();
        let start = 100 * DAY_MS;
        // This device's own old slot goes at once; another device not on
        // one reading of the list does not.
        assert_eq!(state.gone(&devices, "MINE", start), [2]);
        assert_eq!(state.gone(&devices, "MINE", start + DAY_MS - 1), [2]);
        // Back meanwhile: it starts over.
        let all: HashSet<String> = ["GONE".to_owned(), "HERE".to_owned(), "MINE".to_owned()].into();
        assert_eq!(state.gone(&all, "MINE", start + DAY_MS / 2), [2]);
        assert_eq!(state.gone(&devices, "MINE", start + DAY_MS), [2]);
        assert_eq!(state.gone(&devices, "MINE", start + 2 * DAY_MS), [0, 2]);
    }

    #[test]
    fn what_a_gone_device_learned_stays() {
        let now = 100 * DAY_MS;
        let mut state = State {
            slot: Some(1),
            ..State::default()
        };
        let gone = journal(
            "GONE",
            Floor::default(),
            vec![add("$g", now - 5, "$g", Kind::Message, &["🦉"])],
        );
        state.others.insert(0, gone.clone());
        assert!(state.adopt(&gone, now));
        assert!(!state.adopt(&gone, now));
        state.others.remove(&0);
        assert_eq!(message_keys(&state, now), ["🦉"]);
    }

    #[test]
    fn an_emoji_taken_out_by_an_edit_counts_once_it_comes_back() {
        let now = 400 * DAY_MS;
        let edit = |id: &str, at: u64, emojis: &[&str], baseline: &[&str]| Op {
            id: id.to_owned(),
            at,
            source: "$old".to_owned(),
            act: Act::Edit {
                emojis: emojis.iter().map(|k| used(k)).collect(),
                baseline: baseline.iter().map(|k| used(k)).collect(),
            },
        };
        let ops = [
            edit("$1", now, &["🐱", "🚀"], &["🐱"]),
            edit("$2", now + 1, &["🚀"], &[]),
            edit("$3", now + 2, &["🐱", "🚀"], &[]),
        ];
        let mut message = keys(&rank(&ops, now + 2).message)
            .into_iter()
            .map(ToOwned::to_owned)
            .collect::<Vec<_>>();
        message.sort();
        assert_eq!(message, ["🐱", "🚀"]);
    }

    #[test]
    fn intents_outlast_a_restart() {
        let now = 100 * DAY_MS;
        let mut before = State::default();
        before.joins.insert(("$x".to_owned(), "👍".to_owned()), now);
        before.redactions.insert("$mine".to_owned(), now);
        before
            .redactions
            .insert("$stale".to_owned(), now - 8 * DAY_MS);
        let mut state = State::default();
        state.restore_intents(before.intents(), now + 1);
        assert!(!state.redactions.contains_key("$stale"));
        // A join queued before the restart, sent after it.
        assert!(state.learn(
            Pending::Event {
                event_type: None,
                content: json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$x", "key": "👍" } }),
            },
            "$r",
            now + 2,
        ));
        assert_eq!(
            state.own[0].act,
            Act::Add {
                kind: Kind::Join,
                emojis: vec![used("👍")],
            }
        );
        // A deletion of the account's message whose use another device
        // learned and has not written yet.
        assert!(state.learn(
            Pending::Redaction {
                redacts: "$mine".to_owned()
            },
            "$d",
            now + 3,
        ));
        // A moderator's deletion of someone else's message.
        assert!(!state.learn(
            Pending::Redaction {
                redacts: "$theirs".to_owned()
            },
            "$d2",
            now + 4,
        ));
        state.others.insert(
            0,
            journal(
                "OTHER",
                Floor::default(),
                vec![add("$mine", now, "$mine", Kind::Message, &["🐙"])],
            ),
        );
        assert_eq!(message_keys(&state, now + 5), ["👍"]);
    }

    #[test]
    fn a_withdrawn_reaction_stays_withdrawn_when_its_use_comes_later() {
        let usage = Usage::default();
        usage.reaction_withdrawn("$x", "👍");
        let mut state = usage.state.lock().unwrap();
        let at = state.own[0].at;
        state.others.insert(
            0,
            journal(
                "OTHER",
                Floor::default(),
                vec![add(
                    "$r",
                    at - 10,
                    &reaction_source("$x", "👍"),
                    Kind::Reaction,
                    &["👍"],
                )],
            ),
        );
        assert!(rank(state.counting(), at).reaction.is_empty());
    }

    #[test]
    fn slots_are_numbers() {
        assert_eq!(slot_of("chat.dirac.emoji_usage.0"), Some(0));
        assert_eq!(slot_of("chat.dirac.emoji_usage.31"), Some(31));
        assert_eq!(slot_of("chat.dirac.emoji_usage.32"), None);
        assert_eq!(slot_of("chat.dirac.emoji_usage.01"), None);
        assert_eq!(slot_of("chat.dirac.emoji_usage.ABCDEFGHIJ"), None);
        assert_eq!(slot_of("chat.dirac.emoji_usage.v1.0f3c2a.0"), None);
        assert_eq!(slot_of("chat.dirac.emoji_usage."), None);
        assert_eq!(slot_of("chat.dirac.emoji_usage"), None);
    }

    #[test]
    fn journals_of_v1_9_3_are_read() {
        // Written by v1.9.3's encryption (matrix-js-sdk's
        // `encryptAESSecretStorageItem`) with this made-up backup key.
        let key = BackupDecryptionKey::from_base64("AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA")
            .unwrap();
        let event_type = "chat.dirac.emoji_usage.v1.0f3c2a7e-1111-4222-8333-944455556666.0";
        let content = json!({ "encryptedBackup": {
            "iv": "o31I2FrNEmR0tuu5pOeRyw==",
            "ciphertext": "P+z/5hrGOq5Po+nEDIyd2s+hESGuLnB/29cbAVvj9eMeJsf5KFV4zOcP5AG3Ot8ZT3zWQWuJCQ4dnHmjrKBGyc9Y2jjIbKCyw2w7GGkaH2XHEqeqw8ZdUNuC4yDpf4qyL17yT7fSJKAOZo2kKznp6T0nTdnyYVH5xlO+5aa0yLoBe9UsKQlijRv/WQfTDDfhpAh0WZxvA/pouM3DkaL6dyDKYOh2/ym57ak7YPsuhXG3F75O1tk/PWthgP02KQl7e5V01rd4FeqTjA/dkkbHqXmD+T5BNfUF0khtode0Rwj9O2R7B3luV0gKx190DdcGcb0voYUsxwcxh9WX9J6SWLbMT7D5vjdLvbvtGpWSqhIpt1QW3nLKlmSQ2ZSlWRJUtlnS9UfaPt+Hkq1PFgQIkzIs/7w/L/4MbAikn6DWjKoJH3Hnj+rD4fWdYxYRnHH5ULFgFmZokGlbIQlwqLzi2X75qx3R6b37rXZVfwAVqzUy3kOSz3fA+EtTrfoAWOTIRLkn9yWQ0I3VdLU6hY5PFxeHn/H2vWmmyuXKRty3Y9xOoWTBEGQDk1w+hXQ+3PKGSyv+v6dWbOMtglAozyVEc3l4Z72PJj+aQvVzuzg/lc/xb88s6pioZ1rsYkg8VLKP9qfFhxRPOgTya5A=",
            "mac": "vFm38ctDvEg+NZxCSBwMam7Qok/lcogVYa0qtOjgtoY=",
        }});
        let ops = decrypt_legacy(&key, event_type, &content).expect("the journal decrypts");
        assert_eq!(ops.len(), 4);
        // Another type's name does not open it.
        assert!(decrypt_legacy(&key, "chat.dirac.emoji_usage.v1.other.0", &content).is_none());
        let mut state = State::default();
        state.legacy.insert(event_type.to_owned(), ops);
        let now = 1_790_000_000_010;
        let recent = rank(state.counting(), now);
        assert_eq!(keys(&recent.reaction)[0], "🎉");
        let mut message = keys(&recent.message);
        message.sort();
        let mut expected = vec!["🎉", "🦊", "mxc://example.org/party"];
        expected.sort();
        assert_eq!(message, expected);
        assert_eq!(
            recent
                .message
                .iter()
                .find(|u| u.key.starts_with("mxc://"))
                .and_then(|u| u.shortcode.as_deref()),
            Some("party")
        );
    }
}
