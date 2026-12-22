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
//! account's stores, and writes it to the account's data under a type of its
//! own (`chat.dirac.emoji_usage.device.<device ID>`), which no other device
//! writes, encrypted for that type with a key derived from the key backup's.
//! Every device of the account that can open the backup reads the others'
//! journals; the homeserver reads none of them. A device writes only with
//! the key of the backup the account uses now, and keeps its journal to
//! itself while it has none. A device that is gone has its journal taken
//! over by another, which keeps what it learned in its own. The gone
//! device's journal stays as it is: a device that comes back under the same
//! ID loses nothing it wrote meanwhile, and the copies count once.
//!
//! A journal is written in parts of at most 24 KiB each, the first under
//! that type and the others as `chat.dirac.emoji_usage.part.<n>.<device
//! ID>`; a change stays in its part, so that a new change rewrites one or
//! two parts, not all of them. The journals of the account together are
//! bounded, as v1.9.3's were: once they hold more than about 1.5 MB, the
//! oldest changes, of any kind and in any journal, count no more, and each
//! device moves its floor past them and drops its own. Changes at or before
//! the latest floor of all journals count no more, so that dropping a
//! change in one journal cannot bring back, from another, what it took
//! back.
//!
//! v1.9.3 kept its journals as `chat.dirac.emoji_usage.v1.<writer>.<n>`,
//! encrypted with the backup key, or with secret storage when it had none.
//! They are read, never written, so that an account keeps the emoji it used
//! before: the first kind once the backup key is here, the second once the
//! user opens recovery.
//!
//! The journals come with the account's data that the room list's sync
//! brings, and are read from what the SDK stored of it. A device whose
//! stores never searched the account's data for them starts the room list's
//! sync afresh, so that its first answer holds all of the account's data.
//! Nothing here asks for a sync of its own: a classic sync takes from the
//! homeserver what the encryption sync is to read, the room keys and
//! verification requests sent to this device, and Continuwuity deletes them
//! once it answered (`raw::is_classic_sync`).

use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::timeline::{EmojiUse, ImportEmojiUsageParams, RecentEmoji};
use eyeball::SharedObservable;
use futures_util::StreamExt;
use matrix_sdk::{
    Client,
    encryption::secret_storage::SecretStore,
    event_handler::{EventHandlerDropGuard, RawEvent},
    executor::spawn,
    ruma::{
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
use matrix_sdk_ui::room_list_service::State as RoomListState;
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

/// A device's journal is the account data event of this type with the
/// device's ID after it, its first part.
const JOURNAL: &str = "chat.dirac.emoji_usage.device.";
/// Its other parts, `<n>.<device ID>` after this.
const JOURNAL_PART: &str = "chat.dirac.emoji_usage.part.";
/// v1.9.3's journals.
const LEGACY: &str = "chat.dirac.emoji_usage.v1.";
/// Where this device keeps its own journal, in the account's state store.
const STORED: &[u8] = b"chat.dirac.emoji_usage";
/// Where it keeps v1.9.3's.
const STORED_LEGACY: &[u8] = b"chat.dirac.emoji_usage.legacy";
/// What v1.9.3 kept in the browser is kept among its journals under its
/// name there after this, apart from the account's data of the same type.
const BROWSER: &str = "browser:";

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// A use counts half as much after this long.
const HALF_LIFE_MS: f64 = (14 * DAY_MS) as f64;
/// Uses older than this leave the journal; they count for nothing by then.
const KEPT_MS: u64 = 365 * DAY_MS;
/// The most a part of a journal holds, as JSON: up to about 33 KB once
/// encrypted.
const JOURNAL_BYTES: usize = 24 * 1024;
/// The most the account's journals hold together, about, before their
/// oldest changes count no more: v1.9.3's bound.
const ACCOUNT_BYTES: usize = 1_500_000;
/// How many emoji the stream lists, for each of reactions and messages.
const LISTED: usize = 50;
/// How long after a change the journal is written, so that a burst of
/// changes makes one write.
const WRITE_DELAY_MS: u64 = 2_000;
/// The same for what the user used: other devices show it that much later.
/// The journal is kept here meanwhile, and written at the next start when the
/// app ends before. A write each few seconds of a conversation would wake
/// the syncs of all the account's devices each time.
const USED_DELAY_MS: u64 = 20_000;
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
    let known = matrix_sdk_ui::emoji::is_emoji(text) || matrix_sdk_ui::emoji::is_emoji(&bare);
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

/// Adds each emoji in an HTML fragment, in document order: those of its
/// text and the custom emoji among its images. What a reply quotes, a
/// quote, code, and what scripts and styles hold are not the user's words
/// and are skipped whole.
fn html_emojis(root: &NodeRef, found: &mut Vec<EmojiUse>) {
    let mut to_visit = vec![root.clone()];
    while let Some(node) = to_visit.pop() {
        if let NodeData::Text(text) = node.data() {
            text_emojis(&text.borrow(), found);
            continue;
        }
        if let NodeData::Element(element) = node.data() {
            match &*element.name.local {
                "mx-reply" | "blockquote" | "pre" | "code" | "script" | "style" => continue,
                "img" => {
                    let attrs = element.attrs.borrow();
                    let value = |name: &str| {
                        attrs
                            .iter()
                            .find(|attr| &*attr.name.local == name)
                            .map(|attr| attr.value.to_string())
                    };
                    if let Some(used) = custom_emoji(value) {
                        found.push(used);
                    }
                    continue;
                }
                _ => {}
            }
        }
        // Last child first, so that the first is visited next.
        let children: Vec<NodeRef> = node.children().collect();
        to_visit.extend(children.into_iter().rev());
    }
}

/// The custom emoji an image is, by the attributes the Matrix spec gives
/// one (`data-mx-emoticon`, its `mxc://` source), named by its alternative
/// text or else its title.
fn custom_emoji(value: impl Fn(&str) -> Option<String>) -> Option<EmojiUse> {
    value("data-mx-emoticon")?;
    let name = value("alt")
        .filter(|alt| !alt.trim().is_empty())
        .or_else(|| value("title"));
    emoji_use(&value("src")?, name.as_deref())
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

    /// `above` as v1.9.3 told it, for its own journals and floors.
    fn above_legacy(&self, floor: &Floor) -> bool {
        legacy_order(self.at, &self.id, floor) == Ordering::Greater
    }
}

/// Where a change at `at` with ID `id` is against a floor, as v1.9.3 put
/// them: by time, then at the same millisecond by the browser's collation
/// of the IDs, not by their bytes. The collation is that of the Unicode
/// root locale, which the browser's default for these IDs follows: spaces
/// and punctuation, then symbols, then digits, then letters, a letter's
/// case only telling apart IDs that are otherwise alike (lowercase first),
/// and control characters ignored. Other characters, which the IDs v1.9.3
/// wrote do not hold, come after letters, by code point.
fn legacy_order(at: u64, id: &str, floor: &Floor) -> Ordering {
    const ROOT: &str = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";
    fn weights(id: &str) -> (Vec<u32>, Vec<bool>) {
        let mut primary = Vec::new();
        let mut upper = Vec::new();
        for c in id.chars() {
            if c.is_ascii() {
                let lower = c.to_ascii_lowercase();
                let Some(at) = ROOT.find(lower) else {
                    continue;
                };
                primary.push(at as u32);
                upper.push(c != lower);
            } else {
                primary.push(0x10000 + u32::from(c));
                upper.push(false);
            }
        }
        (primary, upper)
    }
    at.cmp(&floor.at).then_with(|| {
        let (primary, upper) = weights(id);
        let (floor_primary, floor_upper) = weights(&floor.id);
        primary
            .cmp(&floor_primary)
            .then_with(|| upper.cmp(&floor_upper))
    })
}

/// The latest of v1.9.3's floors, as it told them apart.
fn legacy_latest<'a>(floors: impl IntoIterator<Item = &'a Floor>) -> Floor {
    floors.into_iter().fold(Floor::default(), |latest, floor| {
        if legacy_order(floor.at, &floor.id, &latest) == Ordering::Greater {
            floor.clone()
        } else {
            latest
        }
    })
}

/// About how many bytes a change takes in a journal, as JSON.
fn op_bytes(op: &Op) -> usize {
    let emojis = |list: &[EmojiUse]| -> usize {
        list.iter()
            .map(|used| 12 + used.key.len() + used.shortcode.as_ref().map_or(0, |s| 15 + s.len()))
            .sum()
    };
    let act = match &op.act {
        Act::Add { emojis: used, .. } => 42 + emojis(used),
        Act::Edit {
            emojis: used,
            baseline,
        } => 40 + emojis(used) + emojis(baseline),
        Act::Remove => 15,
    };
    40 + op.id.len() + op.source.len() + act
}

/// Drops from this device's journal what is at or before `floor` or too
/// old to count; then, while the account's journals (this one and
/// `others`, each change once) hold more than `ACCOUNT_BYTES`, moves the
/// floor past their oldest changes, of any kind, and drops this journal's.
/// Returns this journal's floor.
fn compact<'a>(
    ops: &mut Vec<Op>,
    others: impl IntoIterator<Item = &'a Op>,
    floor: &Floor,
    now: u64,
) -> Floor {
    let mut floor = floor.clone().max(Floor {
        at: now.saturating_sub(KEPT_MS),
        id: String::new(),
    });
    ops.retain(|op| op.above(&floor));
    ops.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
    let cut = {
        let mut seen = HashSet::new();
        let mut all: Vec<&Op> = Vec::new();
        for op in ops.iter() {
            if op.above(&floor) && seen.insert(op.id.as_str()) {
                all.push(op);
            }
        }
        for op in others {
            if op.above(&floor) && seen.insert(op.id.as_str()) {
                all.push(op);
            }
        }
        let mut total: usize = all.iter().map(|op| op_bytes(op)).sum();
        let mut cut = None;
        if total > ACCOUNT_BYTES {
            all.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
            for op in all {
                if total <= ACCOUNT_BYTES {
                    break;
                }
                total -= op_bytes(op);
                cut = Some(op.position());
            }
        }
        cut
    };
    if let Some(cut) = cut {
        floor = floor.max(cut);
        ops.retain(|op| op.above(&floor));
    }
    floor
}

/// A short fingerprint of what a part of a journal says, to tell whether it
/// changed since it was written: FNV-1a.
fn fingerprint(bytes: &[u8]) -> u64 {
    bytes.iter().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

/// What a source counts for once the changes so far are applied.
#[derive(Default)]
struct Counted {
    /// Its emoji, each with how and when it was used.
    uses: Vec<(EmojiUse, Kind, u64)>,
    /// Whether a change says this device learned it when it was sent.
    learned: bool,
    /// For a message learned only by its edits: the emoji it showed before
    /// them, which do not count while it keeps showing them.
    shown_before: Option<HashSet<String>>,
}

impl Counted {
    fn apply(&mut self, act: &Act, at: u64) {
        match act {
            Act::Add { kind, emojis } => {
                self.learned = true;
                self.shown_before = None;
                for used in emojis {
                    self.uses.retain(|(known, _, _)| known.key != used.key);
                    self.uses.push((used.clone(), *kind, at));
                }
            }
            Act::Edit { emojis, baseline } => {
                let before = std::mem::take(&mut self.uses);
                let not_new = if self.learned {
                    HashSet::new()
                } else {
                    self.shown_before
                        .get_or_insert_with(|| baseline.iter().map(|u| u.key.clone()).collect())
                        .clone()
                };
                for used in emojis {
                    if let Some(kept) = before.iter().find(|(known, _, _)| known.key == used.key) {
                        self.uses.push(kept.clone());
                    } else if !not_new.contains(&used.key) {
                        self.uses.push((used.clone(), Kind::Message, at));
                    }
                }
                // What the edit took out counts as new when it comes back.
                if let Some(shown) = &mut self.shown_before {
                    shown.retain(|key| emojis.iter().any(|used| &used.key == key));
                }
            }
            Act::Remove => self.uses.clear(),
        }
    }
}

/// What the journals together say, as the emoji the user uses most: each
/// source's emoji once its changes are applied in order, weighted by how
/// they were used and halved every `HALF_LIFE_MS`.
fn rank<'a>(ops: impl IntoIterator<Item = &'a Op>, now: u64) -> RecentEmoji {
    // A change can be in two journals: the first copy of it counts.
    let mut by_id: HashMap<&str, &Op> = HashMap::new();
    for op in ops {
        let first = by_id.entry(op.id.as_str()).or_insert(op);
        if op.at < first.at {
            *first = op;
        }
    }
    let mut in_order: Vec<&Op> = by_id.into_values().collect();
    in_order.sort_by(|a, b| (a.at, &a.id).cmp(&(b.at, &b.id)));
    let mut sources: HashMap<&str, Counted> = HashMap::new();
    for op in in_order {
        sources
            .entry(op.source.as_str())
            .or_default()
            .apply(&op.act, op.at);
    }

    #[derive(Clone)]
    struct Tally {
        shown: EmojiUse,
        latest: u64,
        reaction: f64,
        message: f64,
    }
    let mut tallies: HashMap<String, Tally> = HashMap::new();
    for (used, kind, at) in sources.into_values().flat_map(|counted| counted.uses) {
        let weight = (-(now.saturating_sub(at) as f64) / HALF_LIFE_MS).exp2();
        let (as_reaction, in_message) = kind.weights();
        let tally = tallies.entry(used.key.clone()).or_insert(Tally {
            shown: used.clone(),
            latest: at,
            reaction: 0.0,
            message: 0.0,
        });
        tally.reaction += as_reaction * weight;
        tally.message += in_message * weight;
        // A custom emoji is shown by the name it was used with last.
        if at >= tally.latest {
            tally.latest = at;
            tally.shown = used;
        }
    }
    let top = |score: fn(&Tally) -> f64| -> Vec<EmojiUse> {
        let mut ordered: Vec<&Tally> = tallies.values().collect();
        ordered.sort_by(|a, b| {
            score(b)
                .total_cmp(&score(a))
                .then(b.latest.cmp(&a.latest))
                .then_with(|| a.shown.key.cmp(&b.shown.key))
        });
        ordered.truncate(LISTED);
        ordered
            .into_iter()
            .map(|tally| tally.shown.clone())
            .collect()
    };
    RecentEmoji {
        reaction: top(|tally| tally.reaction),
        message: top(|tally| tally.message),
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
}

/// What a device's journal in the account's data is to this device.
enum Read {
    /// Emptied: its journal was taken over.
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
    /// Changed since it was last written to the account's data.
    #[serde(default)]
    dirty: bool,
    /// The backup key it was last written with, by its public half.
    #[serde(default)]
    written_with: Option<String>,
    /// The part each change is in, by its ID.
    #[serde(default)]
    placed: HashMap<String, u32>,
    /// What each part says as last written, by fingerprint.
    #[serde(default)]
    written: BTreeMap<u32, u64>,
    /// The types of the journals' parts the account's data holds.
    #[serde(default)]
    journals: BTreeSet<String>,
    /// Devices whose journal was seen while they were not among the
    /// account's devices, with when that was first seen.
    #[serde(default)]
    missing: HashMap<String, u64>,
    #[serde(default)]
    intents: Intents,
    /// Whether the account's data was searched for journals.
    #[serde(default)]
    discovered: bool,
}

/// v1.9.3's journals as this device keeps them, apart from its own journal,
/// which changes far more often.
#[derive(Default, Serialize, Deserialize)]
struct StoredLegacy {
    /// As the account's data has them, decrypted or not.
    #[serde(default)]
    sealed: HashMap<String, Value>,
    /// Decrypted.
    #[serde(default)]
    open: HashMap<String, Value>,
}

/// A v1.9.3 journal, decrypted.
#[derive(Clone, Debug, Default, PartialEq)]
struct Legacy {
    floor: Floor,
    ops: Vec<Op>,
}

#[derive(Default)]
struct State {
    own: Vec<Op>,
    floor: Floor,
    /// The part of this device's journal each change is in, by its ID.
    placed: HashMap<String, u32>,
    /// What each part says as last written, by fingerprint.
    written: BTreeMap<u32, u64>,
    /// Other devices' journals, by the type of each part, as last
    /// decrypted.
    others: HashMap<String, Journal>,
    /// The types of the journals' parts the account's data holds, readable
    /// or not.
    journals: BTreeSet<String>,
    /// v1.9.3's journals by type: as the account's data has them, and those
    /// of them decrypted. They are only read.
    legacy_sealed: HashMap<String, Value>,
    legacy_open: HashMap<String, Value>,
    legacy: HashMap<String, Legacy>,
    discovered: bool,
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
        // v1.9.3's journals shared their floor, the latest of theirs, and
        // the journals of now theirs.
        let legacy_floor = legacy_latest(self.legacy.values().map(|legacy| &legacy.floor));
        self.own
            .iter()
            .chain(self.others.values().flat_map(|journal| &journal.ops))
            .filter(|op| op.above(&floor))
            .chain(
                self.legacy
                    .values()
                    .flat_map(|legacy| &legacy.ops)
                    .filter(|op| op.above_legacy(&legacy_floor) && op.above(&floor)),
            )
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
        let others = self.others.values().flat_map(|journal| &journal.ops);
        self.floor = compact(&mut self.own, others, &floor, now);
    }

    /// Puts each change of this device's journal that is in no part yet
    /// into the first part with room for it, or a part of its own, and
    /// forgets the parts of changes that left.
    fn place(&mut self) {
        let size = |op: &Op| serde_json::to_vec(op).map_or(0, |json| json.len() + 1);
        let kept: HashSet<&str> = self.own.iter().map(|op| op.id.as_str()).collect();
        self.placed.retain(|id, _| kept.contains(id.as_str()));
        let mut used: BTreeMap<u32, usize> = BTreeMap::new();
        let mut new = Vec::new();
        for op in &self.own {
            match self.placed.get(&op.id) {
                Some(part) => *used.entry(*part).or_default() += size(op),
                None => new.push((op.id.clone(), size(op))),
            }
        }
        for (id, bytes) in new {
            let part = (0..)
                .find(|part| used.get(part).is_none_or(|n| n + bytes <= JOURNAL_BYTES))
                .unwrap_or_default();
            *used.entry(part).or_default() += bytes;
            self.placed.insert(id, part);
        }
    }

    /// This device's journal as the parts it writes, by number, each as the
    /// bytes to encrypt. The first carries the floor, and is there when
    /// empty.
    fn parts(&self, device: &str) -> BTreeMap<u32, Vec<u8>> {
        let mut parts: BTreeMap<u32, Vec<&Op>> = BTreeMap::from([(0, Vec::new())]);
        for op in &self.own {
            let part = self.placed.get(&op.id).copied().unwrap_or_default();
            parts.entry(part).or_default().push(op);
        }
        parts
            .into_iter()
            .map(|(part, ops)| {
                let mut value = json!({ "device": device, "part": part, "ops": ops });
                if part == 0 {
                    value["floor"] = json!(self.floor);
                }
                (part, serde_json::to_vec(&value).unwrap_or_default())
            })
            .collect()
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

    /// Takes in what a part of a device's journal in the account's data is
    /// now. Says whether this device's own journal changed: what another
    /// copy of it holds, or a part of it emptied by a device that took it
    /// for gone.
    fn take_journal(&mut self, event_type: &str, read: Read, own: &str, now: u64) -> bool {
        let Some((device, part)) = journal_part(event_type) else {
            return false;
        };
        match read {
            Read::Empty => {
                self.others.remove(event_type);
                self.journals.remove(event_type);
                if device == own && self.written.remove(&part).is_some() {
                    self.dirty = true;
                    self.generation += 1;
                    return true;
                }
                false
            }
            // Kept as last read: the key may come.
            Read::Unreadable => {
                self.journals.insert(event_type.to_owned());
                false
            }
            Read::Journal(journal) => {
                self.journals.insert(event_type.to_owned());
                if device == own {
                    // What this device wrote and its stores do not hold: they
                    // were lost, or another process of it wrote meanwhile.
                    return self.adopt(&journal, now);
                }
                self.others.insert(event_type.to_owned(), journal);
                false
            }
        }
    }

    /// Whether to ask for the account's devices, to take over the journals
    /// of those that are gone.
    fn wants_devices(&self, now: u64) -> bool {
        !self.others.is_empty()
            && !self
                .devices_checked
                .is_some_and(|at| now.saturating_sub(at) < DEVICES_EVERY_MS)
    }

    /// The journals of devices no longer among the account's: those seen
    /// so for `GONE_AFTER_MS` on two readings, which this device takes
    /// over. A device that just signed in may not be listed yet; a device
    /// only offline stays listed.
    fn gone(&mut self, devices: &HashSet<String>, now: u64) -> Vec<String> {
        let known: BTreeSet<&String> = self
            .others
            .values()
            .map(|journal| &journal.device)
            .collect();
        self.missing
            .retain(|device, _| known.contains(device) && !devices.contains(device));
        let mut gone = Vec::new();
        for device in known {
            if !devices.contains(device) {
                let first = *self.missing.entry(device.clone()).or_insert(now);
                if now.saturating_sub(first) >= GONE_AFTER_MS {
                    gone.push(device.clone());
                }
            }
        }
        gone.sort_unstable();
        gone
    }

    /// Takes over the journals of the devices that are gone: what they
    /// learned goes into this device's journal. Theirs stay as they are.
    /// Says whether this device's journal changed.
    fn take_over(&mut self, devices: &HashSet<String>, now: u64) -> bool {
        let gone = self.gone(devices, now);
        let gone: Vec<Journal> = self
            .others
            .values()
            .filter(|journal| gone.contains(&journal.device))
            .cloned()
            .collect();
        let mut changed = false;
        for journal in &gone {
            changed |= self.adopt(journal, now);
        }
        changed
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
            let before: HashSet<String> = known;
            self.compact(now);
            // Only what is still above the floor is a change.
            added = self.own.iter().any(|op| !before.contains(&op.id));
            if added {
                self.dirty = true;
                self.generation += 1;
            }
        }
        added
    }

    /// Takes in a v1.9.3 journal as the account's data has it now. Says
    /// whether what this device keeps of them changed.
    fn legacy_arrived(&mut self, event_type: &str, content: Value) -> bool {
        // Delivered again as it was: what was decrypted of it stays.
        if self.legacy_sealed.get(event_type) == Some(&content) {
            return false;
        }
        self.legacy.remove(event_type);
        self.legacy_open.remove(event_type);
        // v1.9.3 emptied a journal it compacted away.
        let empty = content.as_object().is_none_or(|fields| {
            fields.is_empty()
                || (!fields.contains_key("encryptedBackup")
                    && fields
                        .get("encrypted")
                        .and_then(Value::as_object)
                        .is_none_or(|keys| keys.is_empty()))
        });
        if empty {
            self.legacy_sealed.remove(event_type);
        } else {
            self.legacy_sealed.insert(event_type.to_owned(), content);
        }
        true
    }

    /// Takes in a v1.9.3 journal decrypted.
    fn legacy_opened(&mut self, event_type: &str, plaintext: Value) {
        self.legacy
            .insert(event_type.to_owned(), read_legacy(&plaintext));
        self.legacy_open.insert(event_type.to_owned(), plaintext);
    }

    /// v1.9.3's journals not decrypted yet, with their content.
    fn legacy_pending(&self) -> impl Iterator<Item = (&String, &Value)> {
        self.legacy_sealed
            .iter()
            .filter(|(event_type, _)| !self.legacy_open.contains_key(*event_type))
    }

    /// v1.9.3's journals that only secret storage opens: those it wrote
    /// while it had no backup key.
    fn legacy_for_secret_storage(&self) -> Vec<String> {
        self.legacy_pending()
            .filter(|(_, content)| content.get("encryptedBackup").is_none())
            .map(|(event_type, _)| event_type.clone())
            .collect()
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
    /// Secret storage as the user opened it, for v1.9.3's journals only it
    /// opens; the task wakes with `unlocked` and lets it go once they are
    /// read and the account's data was searched for them.
    secret_store: Mutex<Option<SecretStore>>,
    unlocked: Notify,
    /// Held while v1.9.3's journals are stored, so that an import is
    /// answered only once a write holding it is done.
    storing_legacy: tokio::sync::Mutex<()>,
}

impl Default for Usage {
    fn default() -> Self {
        Self {
            state: Default::default(),
            recent: SharedObservable::new(None),
            changed: Notify::new(),
            intended: Notify::new(),
            secret_store: Mutex::new(None),
            unlocked: Notify::new(),
            storing_legacy: Default::default(),
        }
    }
}

use crate::util::now_ms;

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

    /// Whether v1.9.3's journals include some that only secret storage
    /// opens, or may: the account's data was not searched for them yet.
    pub(super) fn wants_secret_storage(&self) -> bool {
        let state = self.state.lock().unwrap();
        !state.discovered || !state.legacy_for_secret_storage().is_empty()
    }

    /// The user opened secret storage: v1.9.3's journals that only it opens
    /// are read with it.
    pub(super) fn secret_storage_opened(&self, store: SecretStore) {
        *self.secret_store.lock().unwrap() = Some(store);
        self.unlocked.notify_one();
    }

    /// Takes in what v1.9.3 kept in this browser of the account's emoji
    /// usage: its journals, which may hold uses it never wrote to the
    /// account's data, and its floor. Each counts as a journal of v1.9.3's.
    fn kept_in_browser(&self, params: ImportEmojiUsageParams) {
        let mut state = self.state.lock().unwrap();
        for entry in params.entries {
            if entry.name == "floor" || entry.name.starts_with(LEGACY) {
                state.legacy_opened(&format!("{BROWSER}{}", entry.name), entry.value);
            }
        }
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

/// The type of a part of a device's journal in the account's data.
fn journal_type(device: &str, part: u32) -> String {
    if part == 0 {
        format!("{JOURNAL}{device}")
    } else {
        format!("{JOURNAL_PART}{part}.{device}")
    }
}

/// The device and part whose journal an account data type is, if it is one.
fn journal_part(event_type: &str) -> Option<(&str, u32)> {
    if let Some(device) = event_type.strip_prefix(JOURNAL) {
        return (!device.is_empty()).then_some((device, 0));
    }
    let (part, device) = event_type.strip_prefix(JOURNAL_PART)?.split_once('.')?;
    let number: u32 = part.parse().ok()?;
    (number > 0 && number.to_string() == part && !device.is_empty()).then_some((device, number))
}

/// What a part of a device's journal in the account's data is, given its
/// type, its content and the backup key this device holds.
fn read_journal(key: Option<&BackupDecryptionKey>, event_type: &str, content: &Value) -> Read {
    let Some(data) = content.get("data") else {
        return Read::Empty;
    };
    let (Some(key), Some((device, part))) = (key, journal_part(event_type)) else {
        return Read::Unreadable;
    };
    let read = || -> Option<Journal> {
        let encrypted: AesHmacSha2EncryptedData = serde_json::from_value(data.clone()).ok()?;
        let plaintext = key.decrypt_app_data(&encrypted, event_type).ok()?;
        let value: Value = crate::util::from_json_slice(&plaintext).ok()?;
        // Encrypted for its type, which names the device and the part, and
        // naming them.
        (value.get("device")?.as_str()? == device).then_some(())?;
        (value.get("part").map_or(Some(0), Value::as_u64)? == u64::from(part)).then_some(())?;
        Some(Journal {
            device: device.to_owned(),
            floor: value
                .get("floor")
                .and_then(|floor| serde_json::from_value(floor.clone()).ok())
                .unwrap_or_default(),
            ops: read_ops(&value),
        })
    };
    read().map_or(Read::Unreadable, Read::Journal)
}

/// What a v1.9.3 journal holds that makes sense: its floor, and its changes
/// past it.
fn read_legacy(value: &Value) -> Legacy {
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
    let ops = value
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
        .filter(|op| op.above_legacy(&floor))
        .collect();
    Legacy { floor, ops }
}

/// Decrypts a v1.9.3 journal that it encrypted with the backup key.
fn decrypt_legacy(key: &BackupDecryptionKey, event_type: &str, content: &Value) -> Option<Value> {
    let data: AesHmacSha2EncryptedData =
        serde_json::from_value(content.get("encryptedBackup")?.clone()).ok()?;
    let plaintext = key
        .decrypt_secret_storage_item(&data, &format!("dirac-emoji-usage:{event_type}"))
        .ok()?;
    crate::util::from_json_slice(&plaintext).ok()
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

    /// Reads what this device's stores keep. Says whether they kept anything:
    /// a device that starts afresh lists nothing before it searched the
    /// account's data.
    async fn load_journal(&self) -> bool {
        let store = self.client.state_store();
        let stored = match store.get_custom_value(STORED).await {
            Ok(bytes) => bytes,
            Err(error) => {
                tracing::warn!(%error, "could not read the emoji usage");
                None
            }
        };
        let legacy = match store.get_custom_value(STORED_LEGACY).await {
            Ok(bytes) => bytes,
            Err(error) => {
                tracing::warn!(%error, "could not read the older emoji usage");
                None
            }
        };
        let warm = stored.is_some();
        let stored: Stored = stored
            .and_then(|bytes| crate::util::from_json_slice(&bytes).ok())
            .unwrap_or_default();
        let legacy: StoredLegacy = legacy
            .and_then(|bytes| crate::util::from_json_slice(&bytes).ok())
            .unwrap_or_default();
        let mut state = self.emoji.state.lock().unwrap();
        state.own = read_ops(&json!({ "ops": stored.ops }));
        state.floor = stored.floor;
        state.dirty = stored.dirty;
        state.written_with = stored.written_with;
        state.placed = stored.placed;
        state.written = stored.written;
        // Devices, as the journals were known by before they had parts.
        state.journals = stored
            .journals
            .into_iter()
            .map(|known| match journal_part(&known) {
                Some(_) => known,
                None => journal_type(&known, 0),
            })
            .collect();
        state.missing = stored.missing;
        state.restore_intents(stored.intents, now_ms());
        state.discovered = stored.discovered;
        state.legacy_sealed = legacy.sealed;
        for (event_type, plaintext) in legacy.open {
            state.legacy_opened(&event_type, plaintext);
        }
        warm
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
                dirty: state.dirty,
                written_with: state.written_with.clone(),
                placed: state.placed.clone(),
                written: state.written.clone(),
                journals: state.journals.clone(),
                missing: state.missing.clone(),
                intents: state.intents(),
                discovered: state.discovered,
            }
        };
        self.store_value(STORED, &stored).await;
    }

    async fn store_legacy(&self) {
        if let Err(error) = self.save_legacy().await {
            tracing::warn!(%error, "could not store the older emoji usage");
        }
    }

    async fn save_legacy(&self) -> Result<()> {
        let _storing = self.emoji.storing_legacy.lock().await;
        let stored = {
            let state = self.emoji.state.lock().unwrap();
            StoredLegacy {
                sealed: state.legacy_sealed.clone(),
                open: state.legacy_open.clone(),
            }
        };
        self.save_value(STORED_LEGACY, &stored).await
    }

    async fn store_value(&self, key: &[u8], value: &impl Serialize) {
        if let Err(error) = self.save_value(key, value).await {
            tracing::warn!(%error, "could not store the emoji usage");
        }
    }

    async fn save_value(&self, key: &[u8], value: &impl Serialize) -> Result<()> {
        let bytes = serde_json::to_vec(value).context("the emoji usage")?;
        self.client
            .state_store()
            .set_custom_value(key, bytes)
            .await
            .context("storing the emoji usage")?;
        Ok(())
    }

    /// `emoji.importUsage`: answers once what v1.9.3 kept in this browser
    /// is in this device's stores, so that the browser's copy is not
    /// needed any more.
    pub(super) async fn import_emoji_usage(&self, params: ImportEmojiUsageParams) -> Result<()> {
        self.emoji.kept_in_browser(params);
        self.save_legacy().await?;
        self.emoji.publish();
        Ok(())
    }

    fn device(&self) -> String {
        self.client
            .device_id()
            .map(ToString::to_string)
            .unwrap_or_default()
    }

    /// The backup key this device holds, to read with.
    async fn backup_key(&self) -> Option<BackupDecryptionKey> {
        self.client
            .encryption()
            .backups()
            .decryption_key()
            .await
            .ok()
            .flatten()
    }

    /// The key of the backup the account uses now, as far as this device
    /// knows, to decide whether to write: never one that was turned off or
    /// replaced.
    async fn write_key(&self) -> Option<BackupDecryptionKey> {
        self.client
            .encryption()
            .backups()
            .current_decryption_key()
            .await
            .ok()
            .flatten()
    }

    /// Takes in a part of a device's journal as the account's data has it.
    fn journal_arrived(
        &self,
        key: Option<&BackupDecryptionKey>,
        event_type: &str,
        content: &Value,
    ) {
        let own = self.device();
        let read = read_journal(key, event_type, content);
        self.emoji
            .state
            .lock()
            .unwrap()
            .take_journal(event_type, read, &own, now_ms());
    }

    /// Reads every journal, of this version and of v1.9.3, as this device's
    /// stores have the account's data. One that cannot be read keeps what was
    /// last read of it. Says whether what this device keeps of v1.9.3's
    /// journals changed.
    async fn read_journals(&self) -> bool {
        let key = self.backup_key().await;
        let found = match self.stored_journals().await {
            Some(found) => found,
            None => self.known_journals().await,
        };
        let mut legacy = false;
        for (event_type, content) in found {
            if journal_part(&event_type).is_some() {
                self.journal_arrived(key.as_ref(), &event_type, &content);
            } else {
                legacy |= self
                    .emoji
                    .state
                    .lock()
                    .unwrap()
                    .legacy_arrived(&event_type, content);
            }
        }
        self.emoji.state.lock().unwrap().compact(now_ms());
        legacy
    }

    /// The journals among all of the account's data that this device's
    /// stores hold, also those of devices this one never heard of: the
    /// account's data has them by type alone. `None` when the stores could
    /// not be read.
    async fn stored_journals(&self) -> Option<Vec<(String, Value)>> {
        match self.client.state_store().get_account_data_events().await {
            Ok(events) => Some(
                events
                    .iter()
                    .filter_map(|raw| journal_event(raw.json().get()))
                    .collect(),
            ),
            Err(error) => {
                tracing::warn!(%error, "could not read the account's data for emoji usage");
                None
            }
        }
    }

    /// The parts of journals known, and this device's first, as this
    /// device's stores have them: what is read when the stores cannot list
    /// the account's data.
    async fn known_journals(&self) -> Vec<(String, Value)> {
        let mut parts = self.emoji.state.lock().unwrap().journals.clone();
        let device = self.device();
        if !device.is_empty() {
            parts.insert(journal_type(&device, 0));
        }
        let mut found = Vec::new();
        for event_type in parts {
            match self
                .client
                .account()
                .account_data_raw(GlobalAccountDataEventType::from(event_type.as_str()))
                .await
            {
                Ok(raw) => {
                    if let Some(content) = raw.and_then(|raw| raw_value(&raw)) {
                        found.push((event_type, content));
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "could not read a device's emoji usage");
                }
            }
        }
        found
    }

    /// Decrypts v1.9.3's journals that it encrypted with the backup key and
    /// are not yet.
    async fn read_legacy(&self) -> bool {
        let Some(key) = self.backup_key().await else {
            return false;
        };
        let mut state = self.emoji.state.lock().unwrap();
        let opened: Vec<(String, Value)> = state
            .legacy_pending()
            .filter_map(|(event_type, content)| {
                Some((
                    event_type.clone(),
                    decrypt_legacy(&key, event_type, content)?,
                ))
            })
            .collect();
        let changed = !opened.is_empty();
        for (event_type, plaintext) in opened {
            state.legacy_opened(&event_type, plaintext);
        }
        changed
    }

    /// Decrypts v1.9.3's journals that only secret storage opens, now that
    /// the user opened it. Says whether any was, and whether one could not
    /// be read for now: secret storage is kept open for another try then,
    /// and while the account's data was not searched for them yet.
    async fn read_legacy_with_secret_storage(&self) -> (bool, bool) {
        let Some(store) = self.emoji.secret_store.lock().unwrap().take() else {
            return (false, false);
        };
        let (discovered, wanted) = {
            let state = self.emoji.state.lock().unwrap();
            (state.discovered, state.legacy_for_secret_storage())
        };
        let mut changed = false;
        let mut failed = false;
        for event_type in wanted {
            let plaintext = match store.get_secret(event_type.as_str()).await {
                Ok(Some(text)) => serde_json::from_str::<Value>(&text).ok(),
                // Not for the key it was opened with.
                Ok(None) => None,
                Err(error) => {
                    tracing::debug!(%error, "could not open older emoji usage");
                    failed = true;
                    None
                }
            };
            if let Some(plaintext) = plaintext {
                self.emoji
                    .state
                    .lock()
                    .unwrap()
                    .legacy_opened(&event_type, plaintext);
                changed = true;
            }
        }
        if failed || !discovered {
            self.emoji.secret_store.lock().unwrap().get_or_insert(store);
        }
        (changed, failed)
    }

    /// Writes a part of this device's journal: the only account data this
    /// module writes.
    async fn put_journal(&self, device: &str, part: u32, content: &Value) -> Result<()> {
        self.client
            .account()
            .set_account_data_raw(
                GlobalAccountDataEventType::from(journal_type(device, part).as_str()),
                Raw::from_json(serde_json::value::to_raw_value(content).context("the journal")?),
            )
            .await
            .context("writing the emoji usage")?;
        Ok(())
    }

    /// Writes this device's journal to the account's data, under a type of
    /// its own, which no other device writes. `Ok(false)` when the account
    /// has no backup whose key this device holds to encrypt it with: the
    /// homeserver is asked first, since another device may have turned the
    /// backup off or replaced it before this device learned it.
    async fn write_journal(&self) -> Result<bool> {
        let Some(key) = self
            .client
            .encryption()
            .backups()
            .confirmed_decryption_key()
            .await
            .context("asking for the current key backup")?
        else {
            return Ok(false);
        };
        let device = self.device();
        if device.is_empty() {
            return Ok(false);
        }
        let public = key.megolm_v1_public_key().to_base64();
        let (parts, emptied, generation) = {
            let mut state = self.emoji.state.lock().unwrap();
            // Every part again under another key, and those no longer
            // needed emptied.
            if state.written_with.as_ref() != Some(&public) {
                state.written.values_mut().for_each(|print| *print = 0);
                state.written_with = Some(public);
            }
            state.place();
            let parts = state.parts(&device);
            let emptied: Vec<u32> = state
                .written
                .keys()
                .filter(|part| !parts.contains_key(part))
                .copied()
                .collect();
            (parts, emptied, state.generation)
        };
        // Only the parts that changed.
        for (part, plaintext) in parts {
            let print = fingerprint(&plaintext);
            if self.emoji.state.lock().unwrap().written.get(&part) == Some(&print) {
                continue;
            }
            let data = key.encrypt_app_data(plaintext, &journal_type(&device, part));
            self.put_journal(&device, part, &json!({ "data": data }))
                .await?;
            let mut state = self.emoji.state.lock().unwrap();
            state.written.insert(part, print);
            state.journals.insert(journal_type(&device, part));
        }
        for part in emptied {
            self.put_journal(&device, part, &json!({})).await?;
            let mut state = self.emoji.state.lock().unwrap();
            state.written.remove(&part);
            state.journals.remove(&journal_type(&device, part));
        }
        let mut state = self.emoji.state.lock().unwrap();
        if state.generation == generation {
            state.dirty = false;
        }
        Ok(true)
    }

    /// Takes over the journals of devices that are gone: what those devices
    /// learned stays, in this device's journal, which is written as any
    /// change of it. Their journals are never written: a device that comes
    /// back under the same ID may be writing its own again. Asks for the
    /// account's devices at most every `DEVICES_EVERY_MS`.
    async fn take_over_gone(&self) -> Result<()> {
        let now = now_ms();
        {
            let mut state = self.emoji.state.lock().unwrap();
            if !state.wants_devices(now) {
                return Ok(());
            }
            state.devices_checked = Some(now);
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
        self.emoji.state.lock().unwrap().take_over(&devices, now);
        self.store_journal().await;
        Ok(())
    }

    /// Whether this device's journal is to be written, and can be: it
    /// changed, or was written with a backup key that is not the current
    /// one, and the account has a backup whose key this device holds.
    async fn should_write(&self) -> bool {
        let Some(key) = self.write_key().await else {
            return false;
        };
        let key = key.megolm_v1_public_key().to_base64();
        let state = self.emoji.state.lock().unwrap();
        state.dirty || (Some(&key) != state.written_with.as_ref() && !state.own.is_empty())
    }
}

/// The type and content of an account data event, as JSON, when it is a
/// journal of this version or of v1.9.3.
fn journal_event(json: &str) -> Option<(String, Value)> {
    let mut event = serde_json::from_str::<Value>(json).ok()?;
    let event_type = event.get("type")?.as_str()?.to_owned();
    if journal_part(&event_type).is_none() && !event_type.starts_with(LEGACY) {
        return None;
    }
    Some((event_type, event.get_mut("content")?.take()))
}

/// Whether this device's stores never searched the account's data for
/// journals, or cannot say: the sign-in then starts the room list's sync
/// afresh (`listen`).
pub(super) async fn needs_snapshot(client: &Client) -> bool {
    let stored = match client.state_store().get_custom_value(STORED).await {
        Ok(stored) => stored,
        Err(error) => {
            tracing::warn!(%error, "could not read the emoji usage");
            None
        }
    };
    !stored
        .and_then(|bytes| crate::util::from_json_slice::<Stored>(&bytes).ok())
        .is_some_and(|stored| stored.discovered)
}

/// What reaches the task from the account's data.
enum Arrival {
    /// An event of a journal, with its content.
    Event(String, Value),
    /// The room list's sync, started afresh, has taken in its first answer,
    /// which holds all of the account's data: the SDK has stored every
    /// journal, and its events came before this.
    Snapshot,
    /// That sync failed before its first answer: what this device has is
    /// shown meanwhile.
    Unreachable,
}

/// What an account listens to from the start of its sync on, for [`run`].
pub(super) struct Listening {
    arrivals: mpsc::UnboundedReceiver<Arrival>,
    _handler: EventHandlerDropGuard,
    /// Whether this device's stores kept the emoji usage.
    warm: bool,
}

/// Reads what this device's stores keep and listens for journals in the
/// account's data, before the account's sync starts, so that none it brings
/// is missed. `snapshot` when the room list's sync starts afresh for it
/// (`needs_snapshot`): its first answer then completes the search.
pub(super) async fn listen(active: &Arc<Active>, snapshot: bool) -> Listening {
    let warm = active.load_journal().await;
    let (arrived, arrivals) = mpsc::unbounded_channel::<Arrival>();
    let handler = arrived.clone();
    let handle =
        active
            .client
            .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                if let Some((event_type, content)) = journal_event(raw.get()) {
                    let _ = handler.send(Arrival::Event(event_type, content));
                }
                async {}
            });
    let handler = active.client.event_handler_drop_guard(handle);
    if snapshot {
        // The room list's state moves on only once an answer was taken in,
        // after the event handlers ran for it.
        let mut states = active.sync.room_list_service().state();
        active.keep(spawn(async move {
            let mut unreachable = false;
            loop {
                match states.get() {
                    RoomListState::SettingUp
                    | RoomListState::Running
                    | RoomListState::Recovering => {
                        let _ = arrived.send(Arrival::Snapshot);
                        return;
                    }
                    RoomListState::Error { .. } if !unreachable => {
                        unreachable = true;
                        if arrived.send(Arrival::Unreachable).is_err() {
                            return;
                        }
                    }
                    _ => {}
                }
                if states.next().await.is_none() {
                    return;
                }
            }
        }));
    }
    Listening {
        arrivals,
        _handler: handler,
        warm,
    }
}

/// Learns from the send queue and keeps the journals in step, for as long
/// as the account is logged in. `updates` is subscribed to before anything
/// is sent, and `listening` before the account's sync starts.
pub(super) async fn run(
    active: Arc<Active>,
    mut updates: broadcast::Receiver<SendQueueUpdate>,
    listening: Listening,
) {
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
    let Listening {
        mut arrivals,
        _handler,
        warm,
    } = listening;
    let mut backup = Box::pin(active.client.encryption().backups().state_stream());

    let legacy = active.read_journals().await;
    if active.read_legacy().await || legacy {
        active.store_legacy().await;
    }
    if warm || active.emoji.state.lock().unwrap().discovered {
        active.emoji.state.lock().unwrap().loaded = true;
        active.emoji.publish();
    }

    // When to write the journal, in milliseconds: set once, so that a
    // stream of changes does not keep putting it off. Devices that are gone
    // are looked for then, too.
    let mut write_at = Some(now_ms() + WRITE_DELAY_MS);
    let mut failures = 0u32;
    let mut secret_failures = 0u32;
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
                    write_at.get_or_insert(now_ms() + USED_DELAY_MS);
                }
            }
            () = active.emoji.changed.notified() => {
                active.store_journal().await;
                write_at.get_or_insert(now_ms() + WRITE_DELAY_MS);
            }
            () = active.emoji.intended.notified() => {
                active.store_journal().await;
            }
            () = active.emoji.unlocked.notified() => {
                let (changed, failed) = active.read_legacy_with_secret_storage().await;
                if changed {
                    active.store_legacy().await;
                    active.emoji.publish();
                }
                if failed {
                    // Tried again later, as long as the account is here.
                    secret_failures += 1;
                    let delay = retry_delay_ms(secret_failures);
                    let active = Arc::downgrade(&active);
                    spawn(async move {
                        sleep(Duration::from_millis(delay)).await;
                        if let Some(active) = active.upgrade() {
                            active.emoji.unlocked.notify_one();
                        }
                    });
                } else {
                    secret_failures = 0;
                }
            }
            Some(arrival) = arrivals.recv() => {
                // Several may arrive in one sync.
                let mut events = Vec::new();
                let mut snapshot = false;
                let mut unreachable = false;
                for arrival in std::iter::once(arrival).chain(std::iter::from_fn(|| arrivals.try_recv().ok())) {
                    match arrival {
                        Arrival::Event(event_type, content) => events.push((event_type, content)),
                        Arrival::Snapshot => snapshot = true,
                        Arrival::Unreachable => unreachable = true,
                    }
                }
                let key = active.backup_key().await;
                let mut legacy = false;
                for (event_type, content) in events {
                    if journal_part(&event_type).is_some() {
                        active.journal_arrived(key.as_ref(), &event_type, &content);
                    } else {
                        legacy |= active.emoji.state.lock().unwrap().legacy_arrived(&event_type, content);
                    }
                }
                if snapshot {
                    // Also what the SDK stored of the account's data before
                    // this run listened.
                    legacy |= active.read_journals().await;
                }
                if legacy {
                    active.read_legacy().await;
                    active.store_legacy().await;
                }
                if legacy || snapshot {
                    // Secret storage the user opened meanwhile reads them.
                    active.emoji.unlocked.notify_one();
                }
                if snapshot {
                    // Kept with what was found, once that is stored below.
                    active.emoji.state.lock().unwrap().discovered = true;
                }
                if snapshot || unreachable {
                    active.emoji.state.lock().unwrap().loaded = true;
                }
                active.emoji.publish();
                active.store_journal().await;
                write_at.get_or_insert(now_ms() + WRITE_DELAY_MS);
            }
            Some(_) = backup.next() => {
                // A backup key may have come or changed.
                let legacy = active.read_journals().await;
                if active.read_legacy().await || legacy {
                    active.store_legacy().await;
                }
                active.emoji.publish();
                // Soon, also when a write waits for the backup to settle.
                let soon = now_ms() + WRITE_DELAY_MS;
                write_at = Some(write_at.map_or(soon, |at| at.min(soon)));
            }
            () = timer => {
                let mut retry = None;
                if active.should_write().await {
                    match active.write_journal().await {
                        Ok(true) => failures = 0,
                        // The homeserver has another backup, or none, which
                        // this device has not learned yet: not written, and
                        // asked again later.
                        Ok(false) => {
                            failures += 1;
                            retry = Some(now_ms() + retry_delay_ms(failures));
                        }
                        Err(error) => {
                            tracing::warn!(%error, "could not write the emoji usage");
                            failures += 1;
                            retry = Some(now_ms() + retry_delay_ms(failures));
                        }
                    }
                }
                if retry.is_none() && let Err(error) = active.take_over_gone().await {
                    tracing::debug!(%error, "could not take over the emoji usage of gone devices");
                }
                active.store_journal().await;
                // Changed while it was written, or nothing more to do.
                write_at = match retry {
                    Some(at) => Some(at),
                    None => active.should_write().await.then(|| now_ms() + USED_DELAY_MS),
                };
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
        }
    }

    fn insert(state: &mut State, journal: Journal) {
        state
            .others
            .insert(journal_type(&journal.device, 0), journal);
    }

    /// The type of a device's first part, as the tests name them.
    fn first(device: &str) -> String {
        journal_type(device, 0)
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
        // Another device learned thousands of messages, which this device
        // deletes: its removals refer to uses in the other journal, and
        // the two hold more than the account's journals may.
        let sources: Vec<String> = (0..6000)
            .map(|i| format!("$learned_elsewhere_message_with_a_long_event_id_{i:05}"))
            .collect();
        let uses = sources
            .iter()
            .enumerate()
            .map(|(i, source)| {
                add(
                    source,
                    now - 20_000 + i as u64,
                    source,
                    Kind::Message,
                    &["🙈"],
                )
            })
            .collect();
        insert(&mut state, journal("OTHER", Floor::default(), uses));
        state
            .own
            .extend(sources.iter().enumerate().map(|(i, source)| {
                remove(&format!("$deletion{i:05}"), now - 10_000 + i as u64, source)
            }));
        state.push(add("$new", now, "$new", Kind::Message, &["🎉"]), now);
        assert!(state.own.iter().any(|op| op.id == "$new"));
        // The oldest uses count no more; the account's journals fit again.
        assert!(state.floor.at > now - 20_000);
        let counting: usize = state.counting().into_iter().map(op_bytes).sum();
        assert!(counting <= ACCOUNT_BYTES, "{counting}");
        // What the dropped removals took back stays taken back.
        assert_eq!(message_keys(&state, now), ["🎉"]);
    }

    #[test]
    fn a_journal_keeps_the_account_s_history_in_parts() {
        let now = 800 * DAY_MS;
        let mut state = State::default();
        let op = |i: usize| {
            add(
                &format!("$a_message_with_an_event_id_as_long_as_most_{i:05}"),
                now - 100_000 + i as u64,
                &format!("$a_message_with_an_event_id_as_long_as_most_{i:05}"),
                Kind::Message,
                &["🦊", "🐙"],
            )
        };
        // About 1 MB: more than one part holds, less than the account may.
        state.own = (0..6000).map(op).collect();
        state.compact(now);
        assert_eq!(state.own.len(), 6000);
        assert_eq!(state.floor.at, now - KEPT_MS);
        state.place();
        let parts = state.parts("MINE");
        assert!(parts.len() > 40, "{}", parts.len());
        for plaintext in parts.values() {
            assert!(
                plaintext.len() <= JOURNAL_BYTES + 200,
                "{}",
                plaintext.len()
            );
        }
        // Each change is in one part, written once.
        let ops: usize = parts
            .values()
            .map(|plaintext| read_ops(&crate::util::from_json_slice(plaintext).unwrap()).len())
            .sum();
        assert_eq!(ops, 6000);

        // Another device holds as much: the oldest changes of the account
        // count no more, wherever they are.
        let theirs = (0..6000)
            .map(|i| {
                add(
                    &format!("$another_device_learned_this_one_message_{i:05}"),
                    now - 50_000 + i as u64,
                    "$x",
                    Kind::Message,
                    &["🐝", "🦉"],
                )
            })
            .collect();
        insert(&mut state, journal("OTHER", Floor::default(), theirs));
        state.push(op(6000), now);
        assert!(state.own.len() < 6000);
        assert!(state.floor.at > now - 100_000);
        let counting: usize = state.counting().into_iter().map(op_bytes).sum();
        assert!(counting <= ACCOUNT_BYTES, "{counting}");
        assert!(counting > ACCOUNT_BYTES - 1000, "{counting}");

        // A change and a compaction rewrite few parts, not all of them.
        state.place();
        let before = state.parts("MINE");
        state.push(op(6001), now + 1);
        state.place();
        let after = state.parts("MINE");
        let changed = after
            .iter()
            .filter(|(part, plaintext)| before.get(part) != Some(plaintext))
            .count();
        let gone = before
            .keys()
            .filter(|part| !after.contains_key(part))
            .count();
        assert!(changed + gone <= 3, "{changed} changed, {gone} gone");
    }

    #[test]
    fn the_latest_floor_holds_for_every_journal() {
        let now = 800 * DAY_MS;
        let mut state = State::default();
        let floor = Floor {
            at: now - 10,
            id: "$f".to_owned(),
        };
        insert(
            &mut state,
            journal(
                "OTHER",
                floor.clone(),
                vec![add("$late", now - 5, "$late", Kind::Message, &["🚀"])],
            ),
        );
        insert(
            &mut state,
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
    fn every_device_writes_a_journal_of_its_own() {
        // As many devices as an account has: none waits for room.
        let devices: Vec<String> = (0..40).map(|i| format!("DEVICE{i:02}")).collect();
        let types: HashSet<String> = devices.iter().map(|d| first(d)).collect();
        assert_eq!(types.len(), devices.len());
        for device in &devices {
            assert_eq!(journal_part(&first(device)), Some((device.as_str(), 0)));
        }
        let now = 100 * DAY_MS;
        let mut state = State {
            own: vec![add("$mine", now, "$mine", Kind::Message, &["🎉"])],
            ..State::default()
        };
        for device in &devices {
            let ops = vec![add(
                &format!("${device}"),
                now,
                "$x",
                Kind::Message,
                &["🐝"],
            )];
            let read = Read::Journal(journal(device, Floor::default(), ops));
            assert!(!state.take_journal(&first(device), read, "MINE", now));
        }
        assert_eq!(state.others.len(), 40);
        assert_eq!(state.journals.len(), 40);
        // One it cannot read keeps what was last read of it.
        assert!(!state.take_journal(&first("DEVICE00"), Read::Unreadable, "MINE", now));
        assert!(state.others.contains_key(&first("DEVICE00")));
        // Emptied, by the device itself, or by an earlier version.
        assert!(!state.take_journal(&first("DEVICE01"), Read::Empty, "MINE", now));
        assert!(!state.others.contains_key(&first("DEVICE01")));
        assert!(!state.journals.contains(&first("DEVICE01")));
        // Another part of a device's journal is one more journal to read.
        let part = journal_type("DEVICE02", 3);
        let ops = vec![add("$part", now, "$part", Kind::Message, &["🦀"])];
        let read = Read::Journal(journal("DEVICE02", Floor::default(), ops));
        assert!(!state.take_journal(&part, read, "MINE", now));
        assert!(state.counting().iter().any(|op| op.id == "$part"));

        // A part of this device's own that it wrote, emptied by an earlier
        // version that took it for gone: it is written again.
        state.written.insert(0, 1);
        assert!(state.take_journal(&first("MINE"), Read::Empty, "MINE", now));
        assert!(state.dirty);
        assert!(!state.take_journal(&first("MINE"), Read::Empty, "MINE", now));
        // A copy of it holding what this device's stores lost, or what
        // another process of this device wrote: taken in, not listed twice.
        state.dirty = false;
        let copy = journal(
            "MINE",
            Floor::default(),
            vec![
                add("$mine", now, "$mine", Kind::Message, &["🎉"]),
                add("$lost", now, "$lost", Kind::Message, &["🦊"]),
            ],
        );
        assert!(state.take_journal(&first("MINE"), Read::Journal(copy.clone()), "MINE", now));
        assert!(state.dirty);
        assert!(!state.others.contains_key(&first("MINE")));
        assert!(!state.take_journal(&first("MINE"), Read::Journal(copy), "MINE", now));
        assert_eq!(state.own.len(), 2);
    }

    #[test]
    fn a_journal_opens_only_under_its_device_and_key() {
        let key = BackupDecryptionKey::new();
        let write = |device: &str, named: &str| {
            let plaintext = serde_json::to_vec(&json!({
                "device": named,
                "floor": Floor::default(),
                "ops": [add("$1", 5, "$1", Kind::Message, &["🎉"])],
            }))
            .unwrap();
            json!({ "data": key.encrypt_app_data(plaintext, &first(device)) })
        };
        let content = write("A", "A");
        let Read::Journal(journal) = read_journal(Some(&key), &first("A"), &content) else {
            panic!("the journal opens");
        };
        assert_eq!(journal.ops.len(), 1);
        // Moved to another device's type or another part, read with another
        // key or none, or naming another device inside: not a journal.
        assert!(matches!(
            read_journal(Some(&key), &first("B"), &content),
            Read::Unreadable
        ));
        assert!(matches!(
            read_journal(Some(&key), &journal_type("A", 1), &content),
            Read::Unreadable
        ));
        let other = BackupDecryptionKey::new();
        assert!(matches!(
            read_journal(Some(&other), &first("A"), &content),
            Read::Unreadable
        ));
        assert!(matches!(
            read_journal(None, &first("A"), &content),
            Read::Unreadable
        ));
        assert!(matches!(
            read_journal(Some(&key), &first("A"), &write("A", "B")),
            Read::Unreadable
        ));
        assert!(matches!(
            read_journal(Some(&key), &first("A"), &json!({})),
            Read::Empty
        ));
        // A part names its number inside too, and may have no floor.
        let part = |named: u64| {
            let plaintext = serde_json::to_vec(&json!({
                "device": "A",
                "part": named,
                "ops": [add("$2", 6, "$2", Kind::Message, &["🦀"])],
            }))
            .unwrap();
            json!({ "data": key.encrypt_app_data(plaintext, &journal_type("A", 2)) })
        };
        let Read::Journal(journal) = read_journal(Some(&key), &journal_type("A", 2), &part(2))
        else {
            panic!("the part opens");
        };
        assert_eq!(journal.floor, Floor::default());
        assert!(matches!(
            read_journal(Some(&key), &journal_type("A", 2), &part(3)),
            Read::Unreadable
        ));
    }

    #[test]
    fn a_device_that_returns_keeps_its_journal() {
        let first_part = |device: &str| journal_type(device, 0);
        let now = 100 * DAY_MS;
        let mut state = State::default();
        let first = vec![add("$g1", now - 5, "$g1", Kind::Message, &["🦉"])];
        assert!(!state.take_journal(
            &first_part("BACK"),
            Read::Journal(journal("BACK", Floor::default(), first)),
            "MINE",
            now,
        ));
        // Away from the account's devices for a day: taken over, and its
        // journal kept as it is.
        let devices: HashSet<String> = ["MINE".to_owned()].into();
        assert!(!state.take_over(&devices, now));
        assert!(state.take_over(&devices, now + DAY_MS));
        assert!(state.own.iter().any(|op| op.id == "$g1"));
        assert!(state.others.contains_key(&first_part("BACK")));
        assert!(state.journals.contains(&first_part("BACK")));
        // Back under the same ID, it wrote more: that is read, and nothing
        // counts twice.
        let later = vec![
            add("$g1", now - 5, "$g1", Kind::Message, &["🦉"]),
            add("$g2", now + DAY_MS + 5, "$g2", Kind::Message, &["🐝"]),
        ];
        assert!(!state.take_journal(
            &first_part("BACK"),
            Read::Journal(journal("BACK", Floor::default(), later)),
            "MINE",
            now + DAY_MS + 10,
        ));
        let mut keys = message_keys(&state, now + DAY_MS + 10);
        keys.sort();
        assert_eq!(keys, ["🐝", "🦉"]);
        let back: HashSet<String> = ["MINE".to_owned(), "BACK".to_owned()].into();
        assert!(!state.take_over(&back, now + 2 * DAY_MS));
        assert_eq!(state.others[&first_part("BACK")].ops.len(), 2);
    }

    #[test]
    fn a_device_takes_over_gone_ones_without_having_written() {
        let now = 100 * DAY_MS;
        let mut state = State::default();
        assert!(!state.wants_devices(now));
        insert(&mut state, journal("GONE", Floor::default(), vec![]));
        // Nothing learned and nothing written: it still looks.
        assert!(state.own.is_empty());
        assert!(state.wants_devices(now));
        state.devices_checked = Some(now);
        assert!(!state.wants_devices(now + DEVICES_EVERY_MS - 1));
        assert!(state.wants_devices(now + DEVICES_EVERY_MS));
    }

    #[test]
    fn a_device_is_taken_over_only_after_a_day_away() {
        let mut state = State::default();
        insert(&mut state, journal("GONE", Floor::default(), vec![]));
        insert(&mut state, journal("HERE", Floor::default(), vec![]));
        let devices: HashSet<String> = ["HERE".to_owned(), "MINE".to_owned()].into();
        let start = 100 * DAY_MS;
        // Not on one reading of the list: not yet.
        assert!(state.gone(&devices, start).is_empty());
        assert!(state.gone(&devices, start + DAY_MS - 1).is_empty());
        // Back meanwhile: it starts over.
        let all: HashSet<String> = ["GONE".to_owned(), "HERE".to_owned(), "MINE".to_owned()].into();
        assert!(state.gone(&all, start + DAY_MS / 2).is_empty());
        assert!(state.gone(&devices, start + DAY_MS).is_empty());
        assert_eq!(state.gone(&devices, start + 2 * DAY_MS), ["GONE"]);
    }

    #[test]
    fn what_a_gone_device_learned_stays() {
        let now = 100 * DAY_MS;
        let mut state = State::default();
        let gone = journal(
            "GONE",
            Floor::default(),
            vec![add("$g", now - 5, "$g", Kind::Message, &["🦉"])],
        );
        insert(&mut state, gone.clone());
        assert!(state.adopt(&gone, now));
        assert!(!state.adopt(&gone, now));
        state.others.remove(&first("GONE"));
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
        insert(
            &mut state,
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
        insert(
            &mut state,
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
    fn journal_types_name_a_device_and_a_part() {
        assert_eq!(
            journal_part("chat.dirac.emoji_usage.device.ABCDEFGHIJ"),
            Some(("ABCDEFGHIJ", 0))
        );
        assert_eq!(
            journal_part("chat.dirac.emoji_usage.part.12.ABC.DEF"),
            Some(("ABC.DEF", 12))
        );
        for device in ["ABCDEFGHIJ", "with.dots.1", "1.2"] {
            for part in [0, 1, 61] {
                assert_eq!(
                    journal_part(&journal_type(device, part)),
                    Some((device, part))
                );
            }
        }
        assert_eq!(journal_part("chat.dirac.emoji_usage.device."), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage.part.0.ABC"), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage.part.01.ABC"), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage.part.1."), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage.part.x.ABC"), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage.0"), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage.v1.0f3c2a.0"), None);
        assert_eq!(journal_part("chat.dirac.emoji_usage"), None);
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
        let mut state = State::default();
        assert!(state.legacy_arrived(event_type, content.clone()));
        // Opened with the backup key, not secret storage.
        assert!(state.legacy_for_secret_storage().is_empty());
        let plaintext = decrypt_legacy(&key, event_type, &content).expect("the journal decrypts");
        assert_eq!(read_legacy(&plaintext).ops.len(), 4);
        // Another type's name does not open it.
        assert!(decrypt_legacy(&key, "chat.dirac.emoji_usage.v1.other.0", &content).is_none());
        state.legacy_opened(event_type, plaintext);
        assert_eq!(state.legacy_pending().count(), 0);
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

    /// A v1.9.3 journal as it was before encryption.
    fn legacy_plaintext(floor: Option<(u64, &str)>, ops: &[(&str, u64, &str)]) -> Value {
        json!({
            "floor": floor.map(|(at, id)| json!({ "at": at, "id": id })),
            "operations": ops
                .iter()
                .map(|(id, at, key)| json!({
                    "id": id, "at": at, "target": id, "kind": "message",
                    "emojis": [{ "key": key }],
                }))
                .collect::<Vec<_>>(),
        })
    }

    #[test]
    fn journals_of_v1_9_3_share_their_latest_floor() {
        let mut state = State::default();
        // One journal moved its floor past what another still holds.
        state.legacy_opened(
            "chat.dirac.emoji_usage.v1.a.0",
            legacy_plaintext(Some((100, "$f")), &[("$new", 150, "🚀")]),
        );
        state.legacy_opened(
            "chat.dirac.emoji_usage.v1.b.0",
            legacy_plaintext(None, &[("$old", 50, "🐌"), ("$late", 120, "🦊")]),
        );
        let mut keys = message_keys(&state, 200);
        keys.sort();
        assert_eq!(keys, ["🚀", "🦊"]);
    }

    #[test]
    fn journals_v1_9_3_kept_in_secret_storage_wait_for_it() {
        let mut state = State::default();
        let event_type = "chat.dirac.emoji_usage.v1.c.0";
        // As v1.9.3 wrote it with secret storage, for its default key.
        let sealed = json!({ "encrypted": { "made-up-key-id": {
            "iv": "AAAAAAAAAAAAAAAAAAAAAA==", "ciphertext": "AAAA", "mac": "AAAA",
        }}});
        assert!(state.legacy_arrived(event_type, sealed.clone()));
        assert_eq!(state.legacy_for_secret_storage(), [event_type]);
        assert!(message_keys(&state, 200).is_empty());
        // Secret storage opened it.
        state.legacy_opened(event_type, legacy_plaintext(None, &[("$s", 150, "🐙")]));
        assert!(state.legacy_for_secret_storage().is_empty());
        assert_eq!(message_keys(&state, 200), ["🐙"]);
        // Delivered again as it was, by a sync or the search of the
        // account's data: what secret storage opened stays.
        assert!(!state.legacy_arrived(event_type, sealed.clone()));
        assert!(state.legacy_for_secret_storage().is_empty());
        assert_eq!(message_keys(&state, 200), ["🐙"]);
        // Changed: read again.
        let changed = json!({ "encrypted": { "made-up-key-id": {
            "iv": "BBBBBBBBBBBBBBBBBBBBBB==", "ciphertext": "BBBB", "mac": "BBBB",
        }}});
        assert!(state.legacy_arrived(event_type, changed));
        assert_eq!(state.legacy_for_secret_storage(), [event_type]);
        assert!(message_keys(&state, 200).is_empty());
        // Emptied by v1.9.3, in either form: nothing is kept of it.
        for empty in [json!({}), json!({ "encrypted": {} })] {
            state.legacy_arrived(event_type, empty);
            assert!(state.legacy_sealed.is_empty());
            assert!(state.legacy_open.is_empty());
            assert!(message_keys(&state, 200).is_empty());
        }
    }

    #[test]
    fn recovery_before_the_search_keeps_secret_storage_for_it() {
        let usage = Usage::default();
        // Recovery opened before the account's data was searched: v1.9.3's
        // journals in secret storage may be found yet.
        assert!(usage.wants_secret_storage());
        usage.state.lock().unwrap().discovered = true;
        assert!(!usage.wants_secret_storage());
        usage.state.lock().unwrap().legacy_arrived(
            "chat.dirac.emoji_usage.v1.c.0",
            json!({ "encrypted": { "made-up-key-id": {
                "iv": "AAAAAAAAAAAAAAAAAAAAAA==", "ciphertext": "AAAA", "mac": "AAAA",
            }}}),
        );
        assert!(usage.wants_secret_storage());
    }

    #[test]
    fn the_floor_of_v1_9_3_breaks_ties_as_it_did() {
        let floor = |id: &str| Floor {
            at: 100,
            id: id.to_owned(),
        };
        // Its collation, not bytes: case second, digits before letters,
        // symbols before digits.
        assert_eq!(legacy_order(100, "$B", &floor("$a")), Ordering::Greater);
        assert_eq!(legacy_order(100, "$a", &floor("$A")), Ordering::Less);
        assert_eq!(legacy_order(100, "$ab", &floor("$Aa")), Ordering::Greater);
        assert_eq!(legacy_order(100, "$9", &floor("$a")), Ordering::Less);
        assert_eq!(legacy_order(100, "$_", &floor("$0")), Ordering::Less);
        assert_eq!(legacy_order(100, "$a", &floor("$a")), Ordering::Equal);
        assert_eq!(legacy_order(101, "$0", &floor("$z")), Ordering::Greater);
        assert_eq!(
            legacy_latest([&floor("$B"), &floor("$a"), &floor("$0")]),
            floor("$B")
        );

        // A change v1.9.3 kept at its floor's millisecond counts.
        let mut state = State::default();
        state.legacy_opened(
            "chat.dirac.emoji_usage.v1.a.0",
            json!({
                "floor": { "at": 100, "id": "$a" },
                "operations": [
                    { "id": "$B", "at": 100, "target": "$B", "kind": "message",
                      "emojis": [{ "key": "🚀" }] },
                    { "id": "$0", "at": 100, "target": "$0", "kind": "message",
                      "emojis": [{ "key": "🐌" }] },
                ],
            }),
        );
        assert_eq!(message_keys(&state, 200), ["🚀"]);
        // Also against another journal's floor at that millisecond.
        state.legacy_opened(
            "chat.dirac.emoji_usage.v1.b.0",
            legacy_plaintext(Some((100, "$A")), &[]),
        );
        assert_eq!(message_keys(&state, 200), ["🚀"]);
    }

    #[test]
    fn what_v1_9_3_kept_in_the_browser_counts() {
        use dirac_protocol::timeline::KeptEmojiUsage;
        let usage = Usage::default();
        let event_type = "chat.dirac.emoji_usage.v1.w.0";
        // Written to the account's data before the browser's copy was.
        usage
            .state
            .lock()
            .unwrap()
            .legacy_opened(event_type, legacy_plaintext(None, &[("$sent", 120, "🦊")]));
        // In the browser only: confirmed, never written to the account's
        // data, and the floor it kept.
        let mut kept = legacy_plaintext(None, &[("$sent", 120, "🦊"), ("$unsent", 150, "🐙")]);
        kept["dirty"] = json!(true);
        usage.kept_in_browser(ImportEmojiUsageParams {
            entries: vec![
                KeptEmojiUsage {
                    name: event_type.to_owned(),
                    value: kept,
                },
                KeptEmojiUsage {
                    name: "floor".to_owned(),
                    value: json!({ "floor": { "at": 100, "id": "$f" } }),
                },
                KeptEmojiUsage {
                    name: "reaction:$x".to_owned(),
                    value: json!({ "at": 150 }),
                },
            ],
        });
        let mut state = usage.state.lock().unwrap();
        assert_eq!(state.legacy.len(), 3);
        assert!(state.legacy_for_secret_storage().is_empty());
        let mut keys = message_keys(&state, 200);
        keys.sort();
        assert_eq!(keys, ["🐙", "🦊"]);
        // A journal of the account's data of the same type, delivered again,
        // leaves the browser's copy alone.
        state.legacy_arrived(event_type, json!({}));
        let mut keys = message_keys(&state, 200);
        keys.sort();
        assert_eq!(keys, ["🐙", "🦊"]);
    }
}
