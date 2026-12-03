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
//! account's stores, and writes it to the account's data, encrypted with a
//! key derived from the key backup's (`chat.dirac.emoji_usage.<device ID>`).
//! Every device of the account that can open the backup reads the others'
//! journals; the homeserver reads none of them. A device that holds no
//! backup key keeps its journal to itself until it gets one. The account
//! data event `chat.dirac.emoji_usage` names the devices that wrote one.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::timeline::{EmojiUse, RecentEmoji};
use eyeball::SharedObservable;
use futures_util::StreamExt;
use matrix_sdk::{
    event_handler::RawEvent,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, RoomId,
        events::{AnyGlobalAccountDataEvent, GlobalAccountDataEventType},
        html::{Html, NodeData, NodeRef},
        serde::Raw,
    },
    send_queue::{LocalEchoContent, RoomSendQueueUpdate, SendQueueUpdate},
    sleep::sleep,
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

/// The account data event naming the devices that wrote a journal.
const INDEX: &str = "chat.dirac.emoji_usage";
/// A device's journal is the account data event of this type with the
/// device's ID after it.
const JOURNAL: &str = "chat.dirac.emoji_usage.";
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
const WRITE_DELAY: Duration = Duration::from_secs(2);
/// How long after a failed write it is tried again.
const RETRY_DELAY: Duration = Duration::from_secs(30);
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
    (known || newer()).then_some(bare)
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

/// The shortcode a reaction's content gives its key.
fn reaction_shortcode(content: &Value) -> Option<&str> {
    ["shortcode", "com.beeper.reaction.shortcode"]
        .into_iter()
        .find_map(|field| content.get(field).and_then(Value::as_str))
        .filter(|s| !s.is_empty())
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

/// Drops what is too old to count, then, oldest first, what does not fit.
/// A removal stays while any journal (this one, or `others`) still holds a
/// use of its source from before it: dropped early, it could bring back that
/// use. Without one it has nothing left to take back, and goes, so that
/// removals cannot crowd out the uses they are there for.
fn compact(ops: &mut Vec<Op>, now: u64, others: &[&Op]) {
    ops.retain(|op| op.at.saturating_add(KEPT_MS) >= now);
    ops.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    let anchored = |ops: &mut Vec<Op>| {
        let mut first_use: HashMap<String, u64> = HashMap::new();
        for op in ops.iter().chain(others.iter().copied()) {
            if op.act != Act::Remove {
                first_use
                    .entry(op.source.clone())
                    .and_modify(|at| *at = (*at).min(op.at))
                    .or_insert(op.at);
            }
        }
        ops.retain(|op| {
            op.act != Act::Remove || first_use.get(&op.source).is_some_and(|at| *at <= op.at)
        });
    };
    anchored(ops);
    let size = |op: &Op| serde_json::to_vec(op).map_or(0, |json| json.len() + 1);
    let mut total: usize = ops.iter().map(size).sum();
    while total > JOURNAL_BYTES && !ops.is_empty() {
        // Uses go first, oldest first; a removal only once no use is left.
        let index = ops.iter().position(|op| op.act != Act::Remove).unwrap_or(0);
        total -= size(&ops.remove(index));
    }
    anchored(ops);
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
        room: Option<String>,
        /// Unknown for what an earlier run queued.
        event_type: Option<String>,
        content: Value,
    },
    /// A reaction to an event of ours that was itself still unsent.
    ReactToLocal {
        room: String,
        key: String,
        applies_to: String,
    },
    Redaction {
        redacts: String,
    },
}

/// This device's journal as its stores keep it.
#[derive(Default, Serialize, Deserialize)]
struct Stored {
    #[serde(default)]
    ops: Vec<Value>,
    /// Changed since it was last written to the account's data.
    #[serde(default)]
    dirty: bool,
    /// The backup key it was last written with, by its public half.
    #[serde(default)]
    written_with: Option<String>,
}

#[derive(Default)]
struct State {
    own: Vec<Op>,
    /// Other devices' journals, by device ID, as last decrypted.
    others: HashMap<String, Vec<Op>>,
    /// Devices known to have written a journal.
    writers: HashSet<String>,
    pending: HashMap<String, Pending>,
    /// Transaction IDs of confirmed sends with their event IDs, newest last.
    sent: VecDeque<(String, String)>,
    /// Reactions about to be sent that the user joined, by room, event and
    /// key.
    joins: HashMap<(String, String, String), Kind>,
    /// What a message showed before an edit about to be sent, by room and
    /// event.
    baselines: HashMap<(String, String), Vec<EmojiUse>>,
    dirty: bool,
    /// Set once the journals were first read: nothing is listed before, so
    /// that what opens early does not take an empty list for the user's.
    loaded: bool,
    /// Counts changes to `own`, so that a write knows whether it is current.
    generation: u64,
    written_with: Option<String>,
}

impl State {
    fn push(&mut self, op: Op, now: u64) -> bool {
        if self.own.iter().any(|known| known.id == op.id) {
            return false;
        }
        self.own.push(op);
        let others: Vec<&Op> = self.others.values().flatten().collect();
        compact(&mut self.own, now, &others);
        self.dirty = true;
        self.generation += 1;
        true
    }

    /// Whether any journal holds a use of a source: one a removal would
    /// take back.
    fn counted(&self, source: &str) -> bool {
        self.own
            .iter()
            .chain(self.others.values().flatten())
            .any(|op| op.source == source && op.act != Act::Remove)
    }

    /// Whether any journal says that a source was learned.
    fn learned(&self, source: &str) -> bool {
        self.own
            .iter()
            .chain(self.others.values().flatten())
            .any(|op| op.source == source && matches!(op.act, Act::Add { .. }))
    }

    fn learn(&mut self, pending: Pending, event_id: &str, now: u64) -> bool {
        match pending {
            // Only what was learned is taken back: a moderator's removals of
            // other people's messages have nothing to take back.
            Pending::Redaction { redacts } => {
                self.counted(&redacts)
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
            Pending::ReactToLocal {
                room,
                key,
                applies_to,
            } => {
                let Some(target) = self
                    .sent
                    .iter()
                    .find(|(txn, _)| *txn == applies_to)
                    .map(|(_, id)| id.clone())
                else {
                    return false;
                };
                self.learn_reaction(Some(&room), &target, &key, None, event_id, now)
            }
            Pending::Event {
                room,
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
                    self.learn_reaction(room.as_deref(), target, key, shortcode, event_id, now)
                } else if matches!(event_type.as_deref(), None | Some("m.room.message")) {
                    self.learn_message(room.as_deref(), &content, event_id, now)
                } else {
                    false
                }
            }
        }
    }

    fn learn_reaction(
        &mut self,
        room: Option<&str>,
        target: &str,
        key: &str,
        shortcode: Option<&str>,
        event_id: &str,
        now: u64,
    ) -> bool {
        let Some(used) = emoji_use(key, shortcode) else {
            return false;
        };
        let kind = room
            .and_then(|room| {
                self.joins
                    .remove(&(room.to_owned(), target.to_owned(), key.to_owned()))
            })
            .unwrap_or(Kind::Reaction);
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

    fn learn_message(
        &mut self,
        room: Option<&str>,
        content: &Value,
        event_id: &str,
        now: u64,
    ) -> bool {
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
                let baseline = room
                    .and_then(|room| self.baselines.remove(&(room.to_owned(), target.to_owned())));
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

    /// Takes in a change of the send queue; says whether `own` changed.
    fn observe(&mut self, room_id: &RoomId, update: &RoomSendQueueUpdate, now: u64) -> bool {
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
                            room: Some(room_id.to_string()),
                            event_type: Some(event_type),
                            content,
                        }
                    }
                    LocalEchoContent::React {
                        key, applies_to, ..
                    } => Pending::ReactToLocal {
                        room: room_id.to_string(),
                        key: key.clone(),
                        applies_to: applies_to.to_string(),
                    },
                    LocalEchoContent::Redaction { redacts, .. } => Pending::Redaction {
                        redacts: redacts.to_string(),
                    },
                };
                if self.pending.len() >= PENDING_KEPT {
                    self.pending.clear();
                }
                self.pending
                    .insert(echo.transaction_id.to_string(), pending);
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
                match self.pending.remove(transaction_id.as_str()) {
                    Some(pending) => self.learn(pending, event_id.as_str(), now),
                    None => false,
                }
            }
            _ => false,
        }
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
}

impl Default for Usage {
    fn default() -> Self {
        Self {
            state: Default::default(),
            recent: SharedObservable::new(None),
            changed: Notify::new(),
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
        self.state.lock().unwrap().pending.insert(
            txn_id.to_owned(),
            Pending::Event {
                room: None,
                event_type: None,
                content,
            },
        );
    }

    /// A reaction is about to be sent: says whether the user joined it.
    pub(super) fn reacting(&self, room_id: &str, event_id: &str, key: &str, joined: bool) {
        let mut state = self.state.lock().unwrap();
        if state.joins.len() >= SENT_KEPT {
            state.joins.clear();
        }
        let kind = if joined { Kind::Join } else { Kind::Reaction };
        state.joins.insert(
            (room_id.to_owned(), event_id.to_owned(), key.to_owned()),
            kind,
        );
    }

    /// The user took a reaction back.
    pub(super) fn reaction_withdrawn(&self, room_id: &str, event_id: &str, key: &str) {
        let now = now_ms();
        let changed = {
            let mut state = self.state.lock().unwrap();
            state
                .joins
                .remove(&(room_id.to_owned(), event_id.to_owned(), key.to_owned()));
            let Some(used) = emoji_use(key, None) else {
                return;
            };
            let source = reaction_source(event_id, &used.key);
            if !state.counted(&source) {
                return;
            }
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
    pub(super) fn editing(&self, room_id: &str, event_id: &str, previous: &Value) {
        let mut state = self.state.lock().unwrap();
        if state.baselines.len() >= SENT_KEPT {
            state.baselines.clear();
        }
        state.baselines.insert(
            (room_id.to_owned(), event_id.to_owned()),
            message_emojis(previous),
        );
    }

    /// Ranks the journals again.
    fn publish(&self) {
        let recent = {
            let state = self.state.lock().unwrap();
            if !state.loaded {
                return;
            }
            rank(
                state.own.iter().chain(state.others.values().flatten()),
                now_ms(),
            )
        };
        if self.recent.get().as_deref() != Some(&recent) {
            self.recent.set(Some(Arc::new(recent)));
        }
    }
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
        state.dirty = stored.dirty;
        state.written_with = stored.written_with;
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
                dirty: state.dirty,
                written_with: state.written_with.clone(),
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

    fn own_journal_type(&self) -> Option<String> {
        self.client
            .device_id()
            .map(|device| format!("{JOURNAL}{device}"))
    }

    /// The devices the index names.
    async fn listed_writers(&self) -> HashSet<String> {
        let content = self
            .client
            .account()
            .account_data_raw(GlobalAccountDataEventType::from(INDEX))
            .await
            .ok()
            .flatten()
            .and_then(|raw| raw_value(&raw));
        writers_of(content.as_ref())
    }

    /// The devices the index names, as the homeserver has it now.
    async fn fetched_writers(&self) -> Result<HashSet<String>> {
        let index = self
            .client
            .account()
            .fetch_account_data(GlobalAccountDataEventType::from(INDEX))
            .await
            .context("reading the emoji usage index")?
            .and_then(|raw| raw_value(&raw));
        Ok(writers_of(index.as_ref()))
    }

    /// Reads a device's journal from the account's data; `None` when there
    /// is none or it cannot be read with the backup key this device holds.
    async fn read_journal(&self, event_type: &str) -> Option<Vec<Op>> {
        let content = self
            .client
            .account()
            .account_data_raw(GlobalAccountDataEventType::from(event_type))
            .await
            .ok()
            .flatten()
            .and_then(|raw| raw_value(&raw))?;
        let key = self
            .client
            .encryption()
            .backups()
            .decryption_key()
            .await
            .ok()
            .flatten()?;
        // A journal emptied because its device is gone.
        let Some(data) = content.get("data") else {
            return Some(Vec::new());
        };
        let data = serde_json::from_value(data.clone()).ok()?;
        let plaintext = key.decrypt_app_data(&data, event_type).ok()?;
        let value: Value = serde_json::from_slice(&plaintext).ok()?;
        Some(read_ops(&value))
    }

    /// Reads the other devices' journals again: all of them, or one.
    async fn read_others(&self, only: Option<&str>) {
        let own = self.client.device_id().map(|d| d.to_string());
        let writers: Vec<String> = match only {
            Some(writer) => vec![writer.to_owned()],
            None => {
                let mut listed = self.listed_writers().await;
                listed.extend(self.emoji.state.lock().unwrap().writers.iter().cloned());
                listed.into_iter().collect()
            }
        };
        for writer in writers {
            if Some(&writer) == own.as_ref() {
                continue;
            }
            if let Some(ops) = self.read_journal(&format!("{JOURNAL}{writer}")).await {
                let mut state = self.emoji.state.lock().unwrap();
                state.writers.insert(writer.clone());
                state.others.insert(writer, ops);
            }
        }
    }

    /// Takes in this device's journal as the account's data has it, when
    /// its stores lost theirs.
    async fn recover_own_journal(&self) {
        if !self.emoji.state.lock().unwrap().own.is_empty() {
            return;
        }
        let Some(event_type) = self.own_journal_type() else {
            return;
        };
        if let Some(ops) = self.read_journal(&event_type).await
            && !ops.is_empty()
        {
            let mut state = self.emoji.state.lock().unwrap();
            if state.own.is_empty() {
                state.own = ops;
            }
        }
    }

    /// Writes this device's journal to the account's data, and names the
    /// device in the index. `Ok(false)` when there is no backup key to
    /// encrypt it with yet.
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
        let Some(event_type) = self.own_journal_type() else {
            return Ok(false);
        };
        let device = self
            .client
            .device_id()
            .map(|d| d.to_string())
            .unwrap_or_default();
        let (ops, generation) = {
            let state = self.emoji.state.lock().unwrap();
            (state.own.clone(), state.generation)
        };
        let plaintext = serde_json::to_vec(&json!({ "ops": ops })).context("the journal")?;
        let data = key.encrypt_app_data(plaintext, &event_type);
        let content = json!({ "key": key_id, "data": data });
        let account = self.client.account();
        account
            .set_account_data_raw(
                GlobalAccountDataEventType::from(event_type.as_str()),
                Raw::from_json(serde_json::value::to_raw_value(&content).context("the journal")?),
            )
            .await
            .context("writing the emoji usage")?;

        // The index is read from the homeserver: what this device's stores
        // say may be older than another device's write. Two devices writing
        // it at once can each drop the other, so it is read back until it
        // names this device.
        let devices: Option<HashSet<String>> = self.client.devices().await.ok().map(|response| {
            response
                .devices
                .iter()
                .map(|d| d.device_id.to_string())
                .collect()
        });
        let mut gone = HashSet::new();
        for _ in 0..3 {
            let listed = self.fetched_writers().await?;
            if listed.contains(&device)
                && devices
                    .as_ref()
                    .is_none_or(|devices| listed.iter().all(|w| devices.contains(w)))
            {
                break;
            }
            let mut writers = listed;
            writers.insert(device.clone());
            if let Some(devices) = &devices {
                writers.retain(|writer| {
                    let kept = *writer == device || devices.contains(writer);
                    if !kept {
                        gone.insert(writer.clone());
                    }
                    kept
                });
            }
            let mut listed: Vec<String> = writers.into_iter().collect();
            listed.sort();
            let content = json!({ "writers": listed });
            account
                .set_account_data_raw(
                    GlobalAccountDataEventType::from(INDEX),
                    Raw::from_json(
                        serde_json::value::to_raw_value(&content)
                            .context("the emoji usage index")?,
                    ),
                )
                .await
                .context("writing the emoji usage index")?;
        }
        // The journals of devices that were signed out are emptied: account
        // data cannot be deleted.
        for writer in &gone {
            let emptied = Raw::from_json(
                serde_json::value::to_raw_value(&json!({})).context("an emptied journal")?,
            );
            if let Err(error) = account
                .set_account_data_raw(
                    GlobalAccountDataEventType::from(format!("{JOURNAL}{writer}").as_str()),
                    emptied,
                )
                .await
            {
                tracing::debug!(%error, "could not empty the emoji usage of a gone device");
            }
        }

        let mut state = self.emoji.state.lock().unwrap();
        for writer in &gone {
            state.others.remove(writer);
            state.writers.remove(writer);
        }
        if state.generation == generation {
            state.dirty = false;
        }
        state.written_with = Some(key_id);
        Ok(true)
    }

    /// Whether this device's journal is to be written: it changed, or was
    /// written with a backup key that is not the one in use.
    async fn journal_outdated(&self) -> bool {
        let key = self
            .client
            .encryption()
            .backups()
            .decryption_key()
            .await
            .ok()
            .flatten()
            .map(|key| key.megolm_v1_public_key().to_base64());
        let state = self.emoji.state.lock().unwrap();
        state.dirty || (key.is_some() && key != state.written_with && !state.own.is_empty())
    }
}

/// The device whose journal an account data type is, if it is one. Older
/// versions wrote `chat.dirac.emoji_usage.v1.<writer>.<n>` in a format of
/// their own: a device ID has no dots, so those are left alone.
fn journal_writer(event_type: &str) -> Option<&str> {
    event_type
        .strip_prefix(JOURNAL)
        .filter(|writer| is_writer(writer))
}

fn is_writer(name: &str) -> bool {
    !name.is_empty() && name.len() <= 255 && !name.contains('.')
}

fn writers_of(content: Option<&Value>) -> HashSet<String> {
    content
        .and_then(|c| c.get("writers"))
        .and_then(Value::as_array)
        .map(|writers| {
            writers
                .iter()
                .filter_map(Value::as_str)
                .filter(|w| is_writer(w))
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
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

    // Journals and the index arriving from other devices.
    let (arrived, mut arrivals) = mpsc::unbounded_channel::<String>();
    let handle =
        active
            .client
            .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                let event_type = serde_json::from_str::<Value>(raw.get())
                    .ok()
                    .and_then(|event| event.get("type")?.as_str().map(ToOwned::to_owned));
                if let Some(event_type) = event_type
                    && (event_type == INDEX || journal_writer(&event_type).is_some())
                {
                    let _ = arrived.send(event_type);
                }
                async {}
            });
    let _guard = active.client.event_handler_drop_guard(handle);
    let mut backup = Box::pin(active.client.encryption().backups().state_stream());

    active.read_others(None).await;
    active.recover_own_journal().await;
    active.emoji.state.lock().unwrap().loaded = true;
    active.emoji.publish();

    let own_type = active.own_journal_type();
    let mut write_after = active.journal_outdated().await.then_some(WRITE_DELAY);
    loop {
        let timer = async {
            match write_after {
                Some(delay) => sleep(delay).await,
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
                    changed |= active.emoji.state.lock().unwrap().observe(
                        &update.room_id,
                        &update.update,
                        now_ms(),
                    );
                }
                if changed {
                    active.emoji.publish();
                    active.store_journal().await;
                    write_after.get_or_insert(WRITE_DELAY);
                }
            }
            () = active.emoji.changed.notified() => {
                active.store_journal().await;
                write_after.get_or_insert(WRITE_DELAY);
            }
            Some(event_type) = arrivals.recv() => {
                // Several may arrive in one sync.
                let mut types = vec![event_type];
                while let Ok(more) = arrivals.try_recv() {
                    types.push(more);
                }
                if types.iter().any(|t| t == INDEX) {
                    active.read_others(None).await;
                } else {
                    for event_type in types {
                        if Some(&event_type) == own_type.as_ref() {
                            continue;
                        }
                        if let Some(writer) = journal_writer(&event_type) {
                            active.emoji.state.lock().unwrap().writers.insert(writer.to_owned());
                            active.read_others(Some(writer)).await;
                        }
                    }
                }
                active.emoji.publish();
            }
            Some(_) = backup.next() => {
                // A backup key may have come or changed.
                active.read_others(None).await;
                active.recover_own_journal().await;
                active.emoji.publish();
                if active.journal_outdated().await {
                    write_after.get_or_insert(WRITE_DELAY);
                }
            }
            () = timer => {
                write_after = match active.write_journal().await {
                    Ok(true) => None,
                    // No backup key yet: a change of the backup tries again.
                    Ok(false) => None,
                    Err(error) => {
                        tracing::warn!(%error, "could not write the emoji usage");
                        Some(RETRY_DELAY)
                    }
                };
                active.store_journal().await;
                if write_after.is_none() && active.journal_outdated().await {
                    let has_key = active
                        .client
                        .encryption()
                        .backups()
                        .decryption_key()
                        .await
                        .ok()
                        .flatten()
                        .is_some();
                    if has_key {
                        // Changed while it was written.
                        write_after = Some(WRITE_DELAY);
                    }
                }
            }
        }
    }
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
    fn a_journal_drops_old_uses_first_and_keeps_removals() {
        let now = 800 * DAY_MS;
        let mut ops = vec![add("$ancient", 0, "$ancient", Kind::Message, &["🎉"])];
        ops.push(Op {
            id: "$r".to_owned(),
            at: now - 10 * DAY_MS,
            source: "$gone".to_owned(),
            act: Act::Remove,
        });
        for i in 0..2000 {
            ops.push(add(
                &format!("$m{i:05}"),
                now - 9 * DAY_MS + i,
                "$s",
                Kind::Message,
                &["👍"],
            ));
        }
        // Another device's journal still holds the use the removal takes
        // back.
        let elsewhere = add("$e", now - 20 * DAY_MS, "$gone", Kind::Message, &["🙈"]);
        compact(&mut ops, now, &[&elsewhere]);
        assert!(!ops.iter().any(|op| op.id == "$ancient"));
        assert!(ops.iter().any(|op| op.id == "$r"));
        assert!(ops.iter().any(|op| op.id == "$m01999"));
        assert!(!ops.iter().any(|op| op.id == "$m00000"));
        assert!(serde_json::to_vec(&ops).unwrap().len() <= JOURNAL_BYTES + 2);
    }

    #[test]
    fn removals_cannot_crowd_out_what_is_learned() {
        let now = 800 * DAY_MS;
        let mut state = State::default();
        // Hundreds of deletions and withdrawn reactions of things never
        // learned here, as a moderator's would be: none is kept.
        for i in 0..300u64 {
            state.push(
                Op {
                    id: format!("$redaction{i:03}"),
                    at: now - 300 + i,
                    source: format!("$someone_elses_message_with_a_long_event_id_{i:03}"),
                    act: Act::Remove,
                },
                now,
            );
        }
        assert!(state.own.is_empty());
        // Hundreds of learned messages, each deleted again: the removals
        // stay with their uses, and still fit with what comes after.
        for i in 0..300u64 {
            let source = format!("$learned_and_deleted_message_with_a_long_id_{i:03}");
            state.push(
                add(&source, now - 600 + 2 * i, &source, Kind::Message, &["🙈"]),
                now,
            );
            state.push(
                Op {
                    id: format!("$deletion{i:03}"),
                    at: now - 599 + 2 * i,
                    source,
                    act: Act::Remove,
                },
                now,
            );
        }
        state.push(add("$new", now, "$new", Kind::Message, &["🎉"]), now);
        assert!(state.own.iter().any(|op| op.id == "$new"));
        assert!(serde_json::to_vec(&state.own).unwrap().len() <= JOURNAL_BYTES + 2);
        assert_eq!(keys(&rank(&state.own, now).message), ["🎉"]);
    }

    #[test]
    fn only_journals_of_devices_are_read() {
        assert_eq!(
            journal_writer("chat.dirac.emoji_usage.ABCDEFGHIJ"),
            Some("ABCDEFGHIJ")
        );
        // What older versions wrote under the same prefix.
        assert_eq!(journal_writer("chat.dirac.emoji_usage.v1.0f3c2a.0"), None);
        assert_eq!(journal_writer("chat.dirac.emoji_usage."), None);
        assert_eq!(journal_writer("chat.dirac.emoji_usage"), None);
        assert_eq!(
            writers_of(Some(&json!({ "writers": ["ABC", "v1.x.0", "", 5] }))),
            HashSet::from(["ABC".to_owned()])
        );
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
        let room: &RoomId = "!r:x.org".try_into().unwrap();
        let learn = |state: &mut State, txn: &str, content: Value| {
            state.pending.insert(
                txn.to_owned(),
                Pending::Event {
                    room: Some(room.to_string()),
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
        state.reacting_for_test(room.as_str(), "$x", "👍");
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
        assert!(state.observe(room, &sent("t1", "$e1"), 10));
        assert!(!state.observe(room, &sent("t2", "$e2"), 11));
        assert!(state.observe(room, &sent("t3", "$e3"), 12));
        assert!(!state.observe(
            room,
            &RoomSendQueueUpdate::CancelledLocalEvent {
                transaction_id: "t4".into()
            },
            13
        ));
        assert!(!state.observe(room, &sent("t4", "$e4"), 14));
        // The same confirmation twice counts once.
        assert!(!state.observe(room, &sent("t1", "$e1"), 15));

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

    impl State {
        fn reacting_for_test(&mut self, room: &str, event: &str, key: &str) {
            self.joins.insert(
                (room.to_owned(), event.to_owned(), key.to_owned()),
                Kind::Join,
            );
        }
    }
}
