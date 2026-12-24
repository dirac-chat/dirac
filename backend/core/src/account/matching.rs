//! Matching events against this device's notification settings: what in an
//! event names the user or matches a keyword, and what the event does by
//! the rules.
//!
//! The settings divide messages in two. An ordinary message does what the
//! room's level says (its own, or the default for its kind of room). A
//! message that names the user (a "special" one) does what the level of the
//! kinds of naming found in it says, or the one level the room sets for them
//! all; that level decides alone, whatever the room's level for ordinary
//! messages. A muted room does nothing.
//!
//! The kinds follow the push rules of the Matrix specification where it has
//! them: a mention of the user or of the room in the event's `m.mentions`
//! (`.m.rule.is_user_mention`, `.m.rule.is_room_mention`), and the legacy
//! ones that read the text: the display name (`.m.rule.contains_display_name`),
//! the user name (`.m.rule.contains_user_name`) and `@room`
//! (`.m.rule.roomnotif`). Keywords are the user's own content rules. Unlike
//! the push rules, a name or `@room` in the text counts whether or not the
//! event has `m.mentions`, and an event without `m.mentions` that links to
//! the user (a pill from an older client) mentions them.
//!
//! An edit names the user only for what it adds: the `m.mentions` of an
//! edit lists only the users it newly mentions, as the specification asks,
//! and a keyword counts when the text before the edit did not have it. Names
//! and `@room` in an edit's text never count, so that fixing a typo does not
//! ring again.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use dirac_protocol::notifications::{KeywordMatch, MatchKind, Matched, MessageLevel, SpecialLevel};
use matrix_sdk::ruma::{
    EventId, OwnedEventId, OwnedRoomId, RoomId, UserId,
    events::room::{member::RoomMemberEventContent, power_levels::RoomPowerLevels},
    html::Html,
};
use serde_json::Value;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use super::{
    members_told::{MembersTold, stored_profile},
    spoilers,
    unread::{RoomKind, Rules, level_of},
};

/// The user, as the text of a message can name them.
#[derive(Clone, Debug)]
pub(crate) struct Me<'a> {
    pub user_id: &'a UserId,
    /// The display name in the room, or the account's.
    pub display_name: Option<&'a str>,
}

/// What an event is, as the rules see it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Traits {
    /// An ordinary message, as opposed to an edit.
    pub message: bool,
    /// The kinds of naming found, in the order of `MatchKind`.
    pub kinds: Vec<MatchKind>,
    /// The keywords found, as the user wrote them.
    pub keywords: Vec<String>,
}

/// What an event does by the rules.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Effect {
    /// Makes the room unread: every message, and every event that names the
    /// user, at whatever level, even `disable`.
    pub unread: bool,
    /// Counted in the room's count, where the room's level counts ordinary
    /// messages or the event is special: every ordinary message, and every
    /// special one whose level is not `disable`.
    pub counted: bool,
    /// A special message whose level is not `disable`: a ping wherever it
    /// is.
    pub special: bool,
    /// The user is to be told: a system notification.
    pub notify: bool,
    pub sound: bool,
    /// The event pings: it is special, or every message pings in the room
    /// (a direct chat that notifies, or a room that notifies with a sound).
    pub ping: bool,
    pub matched: Option<Matched>,
}

/// The kinds of event that make a room unread: what people write to
/// others, and the creation of the room, as in the web client before.
pub(crate) fn unread_type(event_type: &str) -> bool {
    event_type == "m.room.create" || notifying_type(event_type)
}

/// The kinds of event a person writes to others, which can notify.
pub(crate) fn notifying_type(event_type: &str) -> bool {
    matches!(
        event_type,
        "m.room.message" | "m.sticker" | "m.poll.start" | "org.matrix.msc3381.poll.start"
    )
}

/// What an event is, given its type and content. `previous`: the content of
/// the message before this edit, when the event is an edit and it is known.
/// `None` when the event is nothing the rules look at.
pub(crate) fn traits(
    event_type: &str,
    content: &Value,
    previous: Option<&Value>,
    me: &Me<'_>,
    rules: &Rules,
) -> Option<Traits> {
    if !unread_type(event_type) {
        return None;
    }
    if event_type == "m.room.create" {
        // Unread as an ordinary message, with no text to name anyone.
        return Some(Traits {
            message: true,
            ..Traits::default()
        });
    }
    let relation = content.get("m.relates_to");
    let rel_type = relation
        .and_then(|r| r.get("rel_type"))
        .and_then(Value::as_str);
    match rel_type {
        Some("m.annotation" | "m.reference") => return None,
        Some("m.replace") => return edit_traits(event_type, content, previous, me, rules),
        _ => {}
    }

    let text = text_of(content);
    let mut kinds = Vec::new();
    if mentions_user(content, me.user_id) {
        kinds.push(MatchKind::UserMention);
    }
    if me
        .display_name
        .is_some_and(|name| contains(&text, &normalize(name), KeywordMatch::WholeWord))
    {
        kinds.push(MatchKind::DisplayName);
    }
    if contains(
        &text,
        &normalize(me.user_id.localpart()),
        KeywordMatch::WholeWord,
    ) {
        kinds.push(MatchKind::Username);
    }
    if mentions_room(content) {
        kinds.push(MatchKind::RoomMention);
    }
    if contains(&text, "@room", KeywordMatch::WholeWord) {
        kinds.push(MatchKind::AtRoom);
    }
    let keywords = keywords_in(&text, rules);
    if !keywords.is_empty() {
        kinds.push(MatchKind::Keyword);
    }
    Some(Traits {
        message: true,
        kinds,
        keywords,
    })
}

/// What an edit adds that names the user.
fn edit_traits(
    event_type: &str,
    content: &Value,
    previous: Option<&Value>,
    me: &Me<'_>,
    rules: &Rules,
) -> Option<Traits> {
    let replacement = content.get("m.new_content").filter(|c| c.is_object())?;
    if event_type != "m.room.message" {
        return None;
    }
    let mut kinds = Vec::new();
    // The edit's own `m.mentions` lists only who it newly mentions.
    if listed_in_mentions(content, me.user_id) == Some(true) {
        kinds.push(MatchKind::UserMention);
    }
    if mentions_room(content) {
        kinds.push(MatchKind::RoomMention);
    }
    // Without the text before the edit, nothing tells what it added.
    let keywords = match previous {
        Some(previous) => {
            let before: HashSet<String> =
                keywords_in(&text_of(previous), rules).into_iter().collect();
            keywords_in(&text_of(replacement), rules)
                .into_iter()
                .filter(|keyword| !before.contains(keyword))
                .collect()
        }
        None => Vec::new(),
    };
    if !keywords.is_empty() {
        kinds.push(MatchKind::Keyword);
    }
    Some(Traits {
        message: false,
        kinds,
        keywords,
    })
}

/// What of an edit's additions the message still shows in `current`, its
/// latest revision: an edit that names the user stays unread through later
/// edits that fix a typo, and stops counting once a later one takes the
/// naming out again.
pub(crate) fn retained(mut traits: Traits, current: &Value, me: &Me<'_>, rules: &Rules) -> Traits {
    let shown: HashSet<String> = keywords_in(&text_of(current), rules).into_iter().collect();
    traits.keywords.retain(|keyword| shown.contains(keyword));
    let keywords = !traits.keywords.is_empty();
    traits.kinds.retain(|kind| match kind {
        MatchKind::UserMention => mentions_user(current, me.user_id),
        MatchKind::RoomMention => mentions_room(current),
        MatchKind::Keyword => keywords,
        _ => true,
    });
    traits
}

/// What an event does in a room, by the rules. A sender on the account's
/// blocked-mentions list can never trigger special kinds; their message is
/// judged as an ordinary message (and an edit of theirs adds nothing).
pub(crate) fn effect(
    rules: &Rules,
    room_id: &RoomId,
    kind: RoomKind,
    sender: &str,
    traits: &Traits,
) -> Effect {
    let rule = rules.room(room_id.as_str());
    if rule.is_some_and(|rule| rule.muted) {
        return Effect::default();
    }
    let kinds = if rules.is_mention_blocked(sender) {
        Vec::new()
    } else {
        unsuppressed(rule.is_some_and(|rule| rule.suppress_at_room), traits)
    };
    if !kinds.is_empty() {
        let room_level = rule.and_then(|rule| rule.special);
        let level = room_level.unwrap_or_else(|| {
            kinds
                .iter()
                .map(|kind| level_of_kind(rules, *kind))
                .max()
                .unwrap_or(SpecialLevel::Disable)
        });
        let on = level != SpecialLevel::Disable;
        return Effect {
            unread: true,
            counted: on,
            special: on,
            notify: level >= SpecialLevel::NotifySilent,
            sound: level == SpecialLevel::NotifyLoud,
            ping: on,
            matched: shown(rules, room_level, &kinds, traits),
        };
    }
    if !traits.message {
        return Effect::default();
    }
    let level = level_of(rules, room_id.as_str(), kind);
    let notify = matches!(level, MessageLevel::NotifyLoud | MessageLevel::NotifySilent);
    Effect {
        unread: true,
        counted: true,
        special: false,
        notify,
        sound: level == MessageLevel::NotifyLoud,
        // A direct chat is addressed to the user.
        ping: level == MessageLevel::NotifyLoud || (kind.direct && notify),
        matched: None,
    }
}

/// Whether an event tells only those who look into its thread: a reply that
/// answers no message of its own there, unless it names the user as the
/// rules have it. The relation of a sealed event is in the clear.
pub(crate) fn kept_to_thread(content: &Value, effect: &Effect) -> bool {
    in_thread(content) && !effect.special
}

/// Whether an event is a reply in a thread that answers no message of its
/// own there (what it says it answers is for clients without threads).
pub(crate) fn in_thread(content: &Value) -> bool {
    let relation = &content["m.relates_to"];
    relation["rel_type"] == "m.thread" && relation["is_falling_back"] == true
}

/// The level the settings give a kind of naming.
fn level_of_kind(rules: &Rules, kind: MatchKind) -> SpecialLevel {
    let specials = &rules.rules.specials;
    match kind {
        MatchKind::UserMention => specials.user_mention,
        MatchKind::DisplayName => specials.display_name,
        MatchKind::Username => specials.username,
        MatchKind::RoomMention => specials.room_mention,
        MatchKind::AtRoom => specials.at_room,
        MatchKind::Keyword => specials.keyword,
    }
}

/// The kinds of naming that are on in the room (`room_level`, or each
/// kind's own level), and the keywords if those are. A mention of the user
/// by ID always shows, even where it does not notify.
fn shown(
    rules: &Rules,
    room_level: Option<SpecialLevel>,
    kinds: &[MatchKind],
    traits: &Traits,
) -> Option<Matched> {
    let shown: Vec<MatchKind> = kinds
        .iter()
        .copied()
        .filter(|kind| {
            *kind == MatchKind::UserMention
                || room_level.unwrap_or_else(|| level_of_kind(rules, *kind))
                    != SpecialLevel::Disable
        })
        .collect();
    (!shown.is_empty()).then(|| Matched {
        keywords: if shown.contains(&MatchKind::Keyword) {
            traits.keywords.clone()
        } else {
            Vec::new()
        },
        kinds: shown,
    })
}

/// What in an event names the user, as the room's rules show it; `None`
/// where nothing does or the sender is blocked from mentioning the account.
/// A muted room still marks it in its timeline for unblocked senders: muting
/// silences the room, it does not hide what names the user.
pub(crate) fn matched(
    rules: &Rules,
    room_id: &RoomId,
    sender: &str,
    traits: &Traits,
) -> Option<Matched> {
    if rules.is_mention_blocked(sender) {
        return None;
    }
    let rule = rules.room(room_id.as_str());
    let kinds = unsuppressed(rule.is_some_and(|rule| rule.suppress_at_room), traits);
    shown(rules, rule.and_then(|rule| rule.special), &kinds, traits)
}

/// The kinds found, less `@room` where the room suppresses it.
fn unsuppressed(suppress_at_room: bool, traits: &Traits) -> Vec<MatchKind> {
    traits
        .kinds
        .iter()
        .copied()
        .filter(|kind| {
            !(suppress_at_room && matches!(kind, MatchKind::RoomMention | MatchKind::AtRoom))
        })
        .collect()
}

/// The keywords of the rules found in the text, as the user wrote them.
fn keywords_in(text: &str, rules: &Rules) -> Vec<String> {
    rules
        .keywords
        .iter()
        .filter(|(normalized, _)| contains(text, normalized, rules.rules.keyword_match))
        .map(|(_, written)| written.clone())
        .collect()
}

/// The keywords of the settings, normalized for matching, each with the
/// first way the user wrote it; empty ones left out.
pub(crate) fn prepare_keywords(keywords: &[String]) -> Vec<(String, String)> {
    let mut seen = HashSet::new();
    keywords
        .iter()
        .filter_map(|keyword| {
            let normalized = normalize(keyword);
            (!normalized.is_empty() && seen.insert(normalized.clone()))
                .then(|| (normalized, keyword.trim().to_owned()))
        })
        .collect()
}

/// Text in the form it is matched in: composed (NFC), lower case, every run
/// of white space one space, none at either end.
pub(crate) fn normalize(text: &str) -> String {
    let composed: String = text.nfc().collect::<String>().to_lowercase();
    composed
        .split(space)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// White space, as the web's text handling (and so the web client the
/// settings come from) knows it: the Unicode spaces, the line and paragraph
/// separators, and the byte order mark, but not the "next line" control.
fn space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// Whether a character continues a word: a letter, a digit, a combining
/// mark or an underscore.
fn word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || is_combining_mark(c)
}

/// Whether the normalized text holds the normalized query.
pub(crate) fn contains(text: &str, query: &str, mode: KeywordMatch) -> bool {
    if query.is_empty() {
        return false;
    }
    match mode {
        KeywordMatch::Substring => text.contains(query),
        // Every place the query starts counts, overlapping ones too: in
        // "xa+a+a!", "a+a" stands alone at its second place.
        KeywordMatch::WholeWord => text.char_indices().any(|(start, _)| {
            text[start..].starts_with(query) && {
                let before = text[..start].chars().next_back();
                let after = text[start + query.len()..].chars().next();
                !before.is_some_and(word_char) && !after.is_some_and(word_char)
            }
        }),
    }
}

/// Whether the event mentions the user by ID. `m.mentions` decides when the
/// event has it; otherwise a link to the user in the formatted body does
/// (outside quotes of a replied-to message and outside code).
pub(crate) fn mentions_user(content: &Value, user_id: &UserId) -> bool {
    if let Some(listed) = listed_in_mentions(content, user_id) {
        return listed;
    }
    let Some(html) = formatted_body(content) else {
        return false;
    };
    if !html.contains("<a") && !html.contains("<A") {
        return false;
    }
    let html = Html::parse(html);
    links_to(html.children(), user_id, 0)
}

/// Whether `m.mentions` lists the user; `None` when the event has none.
/// Malformed metadata (an array, say) is still metadata: it lists nobody,
/// and the text is not read for links instead.
fn listed_in_mentions(content: &Value, user_id: &UserId) -> Option<bool> {
    let mentions = content
        .get("m.mentions")
        .filter(|m| m.is_object() || m.is_array())?;
    Some(
        mentions
            .get("user_ids")
            .and_then(Value::as_array)
            .is_some_and(|ids| ids.iter().any(|id| id.as_str() == Some(user_id.as_str()))),
    )
}

fn mentions_room(content: &Value) -> bool {
    content
        .get("m.mentions")
        .and_then(|mentions| mentions.get("room"))
        .and_then(Value::as_bool)
        == Some(true)
}

fn links_to(
    nodes: impl Iterator<Item = matrix_sdk::ruma::html::NodeRef>,
    user_id: &UserId,
    depth: usize,
) -> bool {
    if depth >= MAX_TAG_NESTING {
        // The web client drops links this deep, and everything below.
        return false;
    }
    for node in nodes {
        let Some(element) = node.as_element() else {
            continue;
        };
        let name = &*element.name.local;
        if matches!(name, "mx-reply" | "pre" | "code") {
            continue;
        }
        if name == "a"
            && let Some(href) = element
                .attrs
                .borrow()
                .iter()
                .find(|attr| &*attr.name.local == "href")
                .map(|attr| attr.value.to_string())
            && links_to_user(&href) == Some(user_id.to_owned())
        {
            return true;
        }
        if links_to(node.children(), user_id, depth + 1) {
            return true;
        }
    }
    false
}

/// The user a link points at: exactly `https://matrix.to/#/@user:server`,
/// as pills of older clients write it. Nothing else: the web client drops
/// `matrix:` links when it shows a message, so they name nobody.
fn links_to_user(href: &str) -> Option<matrix_sdk::ruma::OwnedUserId> {
    let rest = href
        .strip_prefix("https://matrix.to/#/")
        .or_else(|| href.strip_prefix("http://matrix.to/#/"))?;
    let id = rest.strip_suffix('/').unwrap_or(rest);
    let (local, server) = id.strip_prefix('@')?.split_once(':')?;
    let plain = |part: &str, more: &[char]| {
        !part.is_empty() && !part.chars().any(|c| c.is_whitespace() || more.contains(&c))
    };
    if !plain(local, &[':']) || !plain(server, &['?', '/']) {
        return None;
    }
    matrix_sdk::ruma::OwnedUserId::try_from(id).ok()
}

/// The formatted body of a message, for whoever parses or searches it: none
/// when it is not to be parsed, and then the plain body says what it says.
pub(crate) fn formatted_body(content: &Value) -> Option<&str> {
    (content.get("format").and_then(Value::as_str) == Some("org.matrix.custom.html"))
        .then(|| content.get("formatted_body").and_then(Value::as_str))
        .flatten()
        .filter(|html| matrix_sdk_ui::html::is_parsable(html))
}

/// The text of a message as it reads, normalized: the formatted body as
/// shown (without the quote of a replied-to message, scripts and the like,
/// with the alternative text of images), or else the plain body without a
/// reply's quote.
pub(crate) fn text_of(content: &Value) -> String {
    if let Some(html) = formatted_body(content) {
        let mut shown = Shown::default();
        shown.read(Html::parse(html).children(), 0);
        return normalize(&shown.text);
    }
    let body = content.get("body").and_then(Value::as_str).unwrap_or("");
    normalize(without_reply_quote(body))
}

/// The text of a message with something hidden in it as it reads before that
/// is uncovered: each hidden part reads "Spoiler". `None` for a message that
/// hides nothing: its plain body says no more than it shows. (The plain body
/// of one that does spells the hidden part out, so what the formatted one
/// hides counts whether or not `format` says what that is.)
pub(crate) fn text_with_spoilers_hidden(content: &Value) -> Option<String> {
    let html = spoilers::marked(content.get("formatted_body")?.as_str()?)?;
    if !matrix_sdk_ui::html::is_parsable(&html) {
        // Not to be read, and neither is the plain body.
        return Some(spoilers::SPOILER.to_owned());
    }
    let mut shown = Shown::default();
    shown.read(Html::parse(&html).children(), 0);
    let text = spoilers::named(&shown.text);
    Some(
        text.lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

/// Elements that start and end a line where they are shown.
const BLOCKS: &[&str] = &[
    "blockquote",
    "caption",
    "details",
    "div",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "li",
    "ol",
    "p",
    "pre",
    "summary",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
];

/// How deeply the web client's sanitizer lets elements nest: deeper ones
/// are dropped, though the text in them stays.
const MAX_TAG_NESTING: usize = 100;

/// The text of a formatted message, as it is read.
#[derive(Default)]
struct Shown {
    text: String,
}

impl Shown {
    fn read(&mut self, nodes: impl Iterator<Item = matrix_sdk::ruma::html::NodeRef>, depth: usize) {
        for node in nodes {
            if let Some(text) = node.as_text() {
                self.text.push_str(&text.borrow());
                continue;
            }
            let Some(element) = node.as_element() else {
                continue;
            };
            let name = &*element.name.local;
            // What the web client leaves out when it shows a message; other
            // elements it does not show (`title`, `head`) keep their text.
            if matches!(
                name,
                "mx-reply" | "script" | "style" | "textarea" | "option" | "noscript"
            ) {
                continue;
            }
            let attrs = element.attrs.borrow();
            if depth >= MAX_TAG_NESTING {
                // Dropped by the sanitizer, its text kept.
                self.read(node.children(), depth + 1);
                continue;
            }
            match name {
                "br" => {
                    self.text.push('\n');
                    continue;
                }
                "img" => {
                    let attr = |key: &str| {
                        attrs
                            .iter()
                            .find(|attr| &*attr.name.local == key)
                            .map(|attr| attr.value.to_string())
                    };
                    let alt = attr("alt").unwrap_or_default();
                    match attr("src") {
                        // An image from elsewhere is shown as a link to it, by
                        // its alternative text or else its address.
                        Some(src) if !src.starts_with("mxc://") && alt.is_empty() => {
                            self.text.push_str(&src);
                        }
                        _ => self.text.push_str(&alt),
                    }
                    continue;
                }
                _ => {}
            }
            let block = BLOCKS.contains(&name);
            if block {
                self.text.push('\n');
            }
            self.read(node.children(), depth + 1);
            if block {
                self.text.push('\n');
            }
        }
    }
}

/// A plain body without the quote of the message it replies to: the lines
/// starting with `>` that begin the body, the first naming the sender as
/// `> <@user:server>`, up to the empty line after them. A quote later in a
/// message is the message's own, and so is one whose first line names no
/// sender between `<` and `>`.
pub(crate) fn without_reply_quote(body: &str) -> &str {
    let Some(first) = body.strip_prefix("> <") else {
        return body;
    };
    let first = first.split(['\r', '\n']).next().unwrap_or("");
    if first.find('>').is_none_or(|end| end == 0) {
        return body;
    }
    let mut rest = body;
    loop {
        let (line, after) = match rest.split_once('\n') {
            Some(split) => split,
            None => return body,
        };
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            return after;
        }
        if !line.starts_with('>') {
            return body;
        }
        rest = after;
    }
}

/// How many events' traits are kept at most. They are kept so that an
/// unread message is not matched again every time its room is counted.
const TRAITS_KEPT: usize = 20_000;

/// What events were found to be, and the account's display names in its
/// rooms, as the rules read them. A name is looked up once and kept until a
/// sync brings a new member event of the account for the room: one the
/// matcher has not seen yet, since a homeserver may send a room's state
/// again with every update of the room.
pub(crate) struct Matcher {
    /// The account's display name in each room, where it has one of its own.
    names: Mutex<HashMap<OwnedRoomId, Option<String>>>,
    /// What the timelines told of the rooms' members, the account included,
    /// and the stored ones lack.
    pub members_told: Arc<MembersTold>,
    /// The account's own display name, which rooms without one of their own
    /// go by.
    global: Mutex<Option<String>>,
    /// Changes whenever a name the rules read in every room may have
    /// changed.
    renamed: tokio::sync::watch::Sender<u64>,
    /// Changes whenever the name or the power levels of a single room may
    /// have changed. That room's own sync update has it counted again; an
    /// open timeline looks whether its marks changed.
    refreshed: tokio::sync::watch::Sender<u64>,
    /// By event: what the traits depend on besides the event, and the
    /// traits.
    traits: Mutex<HashMap<OwnedEventId, (u64, Option<Traits>)>>,
    /// The power levels of each room looked at, kept until a sync brings new
    /// ones: who may end a poll someone else made.
    powers: Mutex<HashMap<OwnedRoomId, Option<Arc<RoomPowerLevels>>>>,
    /// The state events of the account's member, the power levels and the
    /// creation that syncs brought.
    seen: Mutex<HashSet<OwnedEventId>>,
}

/// The name the rules read: the account's name in the room, unless it has
/// none there (or only its user ID), and then its own display name.
fn chosen_name(in_room: Option<&str>, user_id: &UserId, global: &Option<String>) -> Option<String> {
    in_room
        .filter(|name| !blank(name) && *name != user_id.as_str())
        .map(str::to_owned)
        .or_else(|| global.clone())
}

/// Whether a name is only white space as the web client tells it.
fn blank(name: &str) -> bool {
    js_trim(name).is_empty()
}

/// A string without white space at either end, as the web client's `trim`
/// has it: U+FEFF is white space there and U+0085 is not, unlike in Rust.
fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
}

impl Default for Matcher {
    fn default() -> Self {
        Self {
            names: Mutex::default(),
            members_told: Arc::default(),
            powers: Mutex::default(),
            global: Mutex::default(),
            renamed: tokio::sync::watch::channel(0).0,
            refreshed: tokio::sync::watch::channel(0).0,
            traits: Mutex::default(),
            seen: Mutex::default(),
        }
    }
}

impl Matcher {
    /// The display name the rules read in the room: the account's name in
    /// the room, unless it has none there (or only its user ID), and then
    /// its own display name.
    pub async fn name(&self, room: &matrix_sdk::Room) -> Option<String> {
        let name = self.name_in_room(room).await;
        chosen_name(
            name.as_deref(),
            room.own_user_id(),
            &self.global.lock().unwrap(),
        )
    }

    /// Whether the account's own display name, which rooms without a name
    /// of their own for it go by, is known.
    pub fn global_name_known(&self) -> bool {
        self.global.lock().unwrap().is_some()
    }

    /// The account's name in the room, where it has one of its own there.
    pub async fn name_in_room(&self, room: &matrix_sdk::Room) -> Option<String> {
        let forgotten = *self.refreshed.borrow();
        let known = self.names.lock().unwrap().get(room.room_id()).cloned();
        match known {
            Some(name) => name,
            None => {
                // The account's member event and its profile alone: the member
                // as a whole also reads the room's display names and its
                // power levels.
                let user_id = room.own_user_id();
                let member = room
                    .get_state_event_static_for_key::<RoomMemberEventContent, _>(user_id)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|raw| raw.deserialize().ok());
                let stored = member.as_ref().and_then(|m| m.event_id());
                let stored = stored.map(|id| id.as_str());
                let told = self.members_told.name(room.room_id(), user_id, stored);
                let name = match told {
                    Some(name) => name,
                    // The profile can be newer than the event.
                    None => match stored_profile(room, user_id).await {
                        Some(profile) => profile.content.displayname,
                        None => member
                            .as_ref()
                            .and_then(|m| m.displayname_value().map(str::to_owned)),
                    },
                };
                let name = name.as_deref();
                let name = chosen_name(name, user_id, &None);
                let mut names = self.names.lock().unwrap();
                // Not one read before a new one came.
                if *self.refreshed.borrow() == forgotten {
                    names.insert(room.room_id().to_owned(), name.clone());
                }
                name
            }
        }
    }

    pub fn forget_name(&self, room_id: &RoomId) {
        let mut names = self.names.lock().unwrap();
        names.remove(room_id);
        self.refreshed.send_modify(|n| *n += 1);
    }

    pub fn forget_names(&self) {
        self.names.lock().unwrap().clear();
        self.powers.lock().unwrap().clear();
        self.renamed.send_modify(|n| *n += 1);
    }

    /// The room's power levels, looked up when not known; `None` while its
    /// state has not arrived. A room without a power levels event has the
    /// defaults of the specification (its creators above everyone in room
    /// version 12): its state has arrived once its creation is known.
    pub async fn power(&self, room: &matrix_sdk::Room) -> Option<Arc<RoomPowerLevels>> {
        if let Some(power) = self.powers.lock().unwrap().get(room.room_id()) {
            return power.clone();
        }
        let power = match room.power_levels().await {
            Ok(power) => Some(power),
            Err(_) if room.creators().is_some() => Some(room.power_levels_or_default().await),
            Err(_) => None,
        };
        let power = power.map(Arc::new);
        self.powers
            .lock()
            .unwrap()
            .insert(room.room_id().to_owned(), power.clone());
        power
    }

    /// Whether a sync brings a state event the matcher has not seen yet,
    /// which it then has: an event without an ID always counts as new.
    pub fn first_seen(&self, event_id: Option<OwnedEventId>) -> bool {
        match event_id {
            Some(event_id) => self.seen.lock().unwrap().insert(event_id),
            None => true,
        }
    }

    /// Tests: whether the room's name is known.
    #[cfg(test)]
    pub fn knows(&self, room_id: &RoomId) -> bool {
        self.names.lock().unwrap().contains_key(room_id)
    }

    /// Tests: whether the room's power levels are known.
    #[cfg(test)]
    pub fn knows_power(&self, room_id: &RoomId) -> bool {
        self.powers.lock().unwrap().contains_key(room_id)
    }

    pub fn forget_power(&self, room_id: &RoomId) {
        self.powers.lock().unwrap().remove(room_id);
        self.refreshed.send_modify(|n| *n += 1);
    }

    /// Takes in the account's own display name.
    pub fn set_global_name(&self, name: Option<String>) {
        let name = name.filter(|name| !blank(name));
        let mut global = self.global.lock().unwrap();
        if *global != name {
            *global = name;
            drop(global);
            self.renamed.send_modify(|n| *n += 1);
        }
    }

    /// Changes whenever a name the rules read in every room may have
    /// changed.
    pub fn renamed(&self) -> tokio::sync::watch::Receiver<u64> {
        self.renamed.subscribe()
    }

    /// Changes whenever the name or the power levels of one room may have
    /// changed.
    pub fn refreshed(&self) -> tokio::sync::watch::Receiver<u64> {
        self.refreshed.subscribe()
    }

    /// The traits of an event, worked out with `find` unless they are kept
    /// for the same `key`.
    pub fn traits(
        &self,
        event_id: &EventId,
        key: u64,
        find: impl FnOnce() -> Option<Traits>,
    ) -> Option<Traits> {
        if let Some(traits) = self.known(event_id, key) {
            return traits;
        }
        let traits = find();
        self.keep(event_id, key, traits.clone());
        traits
    }

    /// The traits kept for an event, if they were found with the same `key`.
    pub fn known(&self, event_id: &EventId, key: u64) -> Option<Option<Traits>> {
        match self.traits.lock().unwrap().get(event_id) {
            Some((kept, traits)) if *kept == key => Some(traits.clone()),
            _ => None,
        }
    }

    pub fn keep(&self, event_id: &EventId, key: u64, traits: Option<Traits>) {
        let mut kept = self.traits.lock().unwrap();
        if kept.len() >= TRAITS_KEPT {
            kept.clear();
        }
        kept.insert(event_id.to_owned(), (key, traits));
    }
}

#[cfg(test)]
mod tests {
    use dirac_protocol::notifications::{RoomUnreadRule, SpecialLevels, UnreadRules};
    use matrix_sdk::ruma::{room_id, user_id};
    use serde_json::json;

    use super::*;

    const ROOM: RoomKind = RoomKind {
        direct: false,
        encrypted: false,
    };
    const DM: RoomKind = RoomKind {
        direct: true,
        encrypted: true,
    };

    fn me() -> Me<'static> {
        Me {
            user_id: user_id!("@ada:example.org"),
            display_name: Some("Ada Lovelace"),
        }
    }

    fn rules(keywords: &[&str]) -> Rules {
        Rules::new(UnreadRules {
            keywords: keywords.iter().map(|k| (*k).to_owned()).collect(),
            ..UnreadRules::default()
        })
    }

    fn text(body: &str) -> Value {
        json!({ "msgtype": "m.text", "body": body })
    }

    fn kinds(content: &Value, rules: &Rules) -> Vec<MatchKind> {
        traits("m.room.message", content, None, &me(), rules)
            .unwrap()
            .kinds
    }

    #[test]
    fn names_and_keywords_are_found_as_whole_words() {
        let rules = rules(&["Engine", "café"]);
        assert_eq!(
            kinds(&text("Ask ada lovelace about the ENGINE"), &rules),
            vec![
                MatchKind::DisplayName,
                MatchKind::Username,
                MatchKind::Keyword
            ]
        );
        // Inside a longer word, nothing.
        assert!(kinds(&text("engines and adas"), &rules).is_empty());
        assert_eq!(kinds(&text("@ada: hi"), &rules), vec![MatchKind::Username]);
        // Composed and decomposed forms are the same word.
        assert_eq!(
            kinds(&text("un cafe\u{301} noir"), &rules),
            vec![MatchKind::Keyword]
        );
        // A combining mark after the word makes it another word.
        assert!(kinds(&text("engine\u{301}"), &rules).is_empty());
        let anywhere = Rules::new(UnreadRules {
            keywords: vec!["gin".to_owned()],
            keyword_match: KeywordMatch::Substring,
            ..UnreadRules::default()
        });
        let found = traits("m.room.message", &text("engines"), None, &me(), &anywhere).unwrap();
        assert_eq!(found.keywords, vec!["gin".to_owned()]);
    }

    #[test]
    fn mentions_come_from_m_mentions_or_a_link() {
        let rules = rules(&[]);
        let listed = json!({
            "msgtype": "m.text",
            "body": "hello",
            "m.mentions": { "user_ids": ["@ada:example.org"], "room": true },
        });
        assert_eq!(
            kinds(&listed, &rules),
            vec![MatchKind::UserMention, MatchKind::RoomMention]
        );
        let pill = json!({
            "msgtype": "m.text",
            "body": "hi there",
            "format": "org.matrix.custom.html",
            "formatted_body": "<a href=\"https://matrix.to/#/@ada:example.org\">someone</a> hi",
        });
        assert_eq!(kinds(&pill, &rules), vec![MatchKind::UserMention]);
        // `m.mentions` decides when it is there.
        let mut unlisted = pill.clone();
        unlisted["m.mentions"] = json!({});
        assert!(kinds(&unlisted, &rules).is_empty());
        // A link in the quote of a replied-to message or in code is not one.
        let quoted = json!({
            "msgtype": "m.text",
            "body": "> <@bob:example.org> hi\n\nhello",
            "format": "org.matrix.custom.html",
            "formatted_body": "<mx-reply><a href=\"https://matrix.to/#/@ada:example.org\">x</a></mx-reply>hello <code><a href=\"matrix:u/ada:example.org\">y</a></code>",
        });
        assert!(kinds(&quoted, &rules).is_empty());
        assert_eq!(kinds(&text("@room look"), &rules), vec![MatchKind::AtRoom]);
    }

    #[test]
    fn the_text_is_what_the_message_shows() {
        let html = json!({
            "msgtype": "m.text",
            "body": "ignored",
            "format": "org.matrix.custom.html",
            "formatted_body": "<mx-reply>Ada Lovelace said</mx-reply><p>Hello<br>World</p><img alt=\"Engine\" src=\"mxc://x/y\"> <a href=\"https://example.org/ada\">link</a>",
        });
        assert_eq!(text_of(&html), "hello world engine link");
        assert_eq!(
            text_of(&text(
                "> <@bob:example.org> Ada?\n> more\n\nNo  names\there"
            )),
            "no names here"
        );
        // A quote of the message's own stays.
        assert_eq!(text_of(&text("look:\n> Ada")), "look: > ada");
    }

    #[test]
    fn a_message_of_too_many_elements_is_read_by_its_plain_body() {
        for html in ["<div>".repeat(12_000), "<p><b>word</p>".repeat(4_000)] {
            let message = json!({
                "msgtype": "m.text",
                "body": "the engine, Ada Lovelace",
                "format": "org.matrix.custom.html",
                "formatted_body": format!("{html}<a href=\"https://matrix.to/#/@ada:example.org\">x</a>"),
            });
            assert_eq!(text_of(&message), "the engine, ada lovelace");
            assert_eq!(
                kinds(&message, &rules(&["engine"])),
                kinds(&text("the engine, Ada Lovelace"), &rules(&["engine"]))
            );
        }
    }

    #[test]
    fn an_edit_names_the_user_only_for_what_it_adds() {
        let rules = rules(&["engine"]);
        let edit = json!({
            "msgtype": "m.text",
            "body": "* the engine, Ada Lovelace",
            "m.new_content": { "msgtype": "m.text", "body": "the engine, Ada Lovelace" },
            "m.relates_to": { "rel_type": "m.replace", "event_id": "$original" },
        });
        let before = text("the motor, Ada Lovelace");
        let found = traits("m.room.message", &edit, Some(&before), &me(), &rules).unwrap();
        assert_eq!(found.kinds, vec![MatchKind::Keyword]);
        assert!(!found.message);
        // The keyword was there before: nothing new.
        let had = text("the engine");
        let found = traits("m.room.message", &edit, Some(&had), &me(), &rules).unwrap();
        assert!(found.kinds.is_empty());
        // The text before is not known: nothing to compare with.
        let found = traits("m.room.message", &edit, None, &me(), &rules).unwrap();
        assert!(found.kinds.is_empty());
        // A mention the edit adds is in its own `m.mentions`.
        let mut mention = edit.clone();
        mention["m.mentions"] = json!({ "user_ids": ["@ada:example.org"] });
        let found = traits("m.room.message", &mention, Some(&had), &me(), &rules).unwrap();
        assert_eq!(found.kinds, vec![MatchKind::UserMention]);
    }

    #[test]
    fn reactions_and_other_events_are_not_looked_at() {
        let rules = rules(&[]);
        let reaction = json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$x", "key": "ada" } });
        assert!(traits("m.reaction", &reaction, None, &me(), &rules).is_none());
        assert!(traits("m.room.message", &reaction, None, &me(), &rules).is_none());
        assert!(traits("m.room.topic", &text("ada"), None, &me(), &rules).is_none());
    }

    fn found(kinds: &[MatchKind]) -> Traits {
        Traits {
            message: true,
            kinds: kinds.to_vec(),
            keywords: if kinds.contains(&MatchKind::Keyword) {
                vec!["engine".to_owned()]
            } else {
                Vec::new()
            },
        }
    }

    #[test]
    fn a_special_message_does_what_its_kinds_say() {
        let room_id = room_id!("!room:example.org");
        let rules = Rules::new(UnreadRules {
            specials: SpecialLevels {
                keyword: SpecialLevel::ShowPing,
                at_room: SpecialLevel::Disable,
                ..SpecialLevels::default()
            },
            ..UnreadRules::default()
        });
        // A keyword shows as a ping without a notification.
        let effect = effect(
            &rules,
            room_id,
            ROOM,
            "@bob:example.org",
            &found(&[MatchKind::Keyword]),
        );
        assert_eq!(
            (effect.counted, effect.special, effect.notify, effect.sound),
            (true, true, false, false)
        );
        assert_eq!(
            effect.matched,
            Some(Matched {
                kinds: vec![MatchKind::Keyword],
                keywords: vec!["engine".to_owned()],
            })
        );
        // The loudest kind found decides.
        let both = super::effect(
            &rules,
            room_id,
            ROOM,
            "@bob:example.org",
            &found(&[MatchKind::DisplayName, MatchKind::Keyword]),
        );
        assert!(both.notify && both.sound);
        // A kind turned off leaves the message unread only, even in a room
        // where every message notifies, and not a ping.
        let off = super::effect(
            &rules,
            room_id,
            DM,
            "@bob:example.org",
            &found(&[MatchKind::AtRoom]),
        );
        assert_eq!(
            off,
            Effect {
                unread: true,
                ..Effect::default()
            }
        );
    }

    #[test]
    fn a_room_sets_its_own_levels() {
        let room_id = room_id!("!room:example.org");
        let rule = |special, suppress_at_room, muted| {
            Rules::new(UnreadRules {
                rooms: vec![RoomUnreadRule {
                    room_id: room_id.to_string(),
                    level: Some(MessageLevel::NotifySilent),
                    special,
                    suppress_at_room,
                    muted,
                }],
                ..UnreadRules::default()
            })
        };
        // One level for every kind.
        let quiet = rule(Some(SpecialLevel::ShowPing), false, false);
        let effect = effect(
            &quiet,
            room_id,
            ROOM,
            "@bob:example.org",
            &found(&[MatchKind::UserMention]),
        );
        assert!(effect.special && !effect.notify);
        // "Suppress @room": an @room alone is an ordinary message here.
        let suppressed = rule(None, true, false);
        let effect = super::effect(
            &suppressed,
            room_id,
            ROOM,
            "@bob:example.org",
            &found(&[MatchKind::AtRoom, MatchKind::RoomMention]),
        );
        assert_eq!(
            (effect.counted, effect.special, effect.notify, effect.ping),
            (true, false, true, false)
        );
        // A muted room does nothing.
        let muted = rule(None, false, true);
        assert_eq!(
            super::effect(
                &muted,
                room_id,
                ROOM,
                "@bob:example.org",
                &found(&[MatchKind::UserMention])
            ),
            Effect::default()
        );
    }

    #[test]
    fn an_ordinary_message_does_what_the_room_level_says() {
        let room_id = room_id!("!room:example.org");
        let rules = Rules::default();
        // Every message in a direct chat notifies and pings.
        let effect = effect(&rules, room_id, DM, "@bob:example.org", &found(&[]));
        assert_eq!(
            (effect.counted, effect.notify, effect.sound, effect.ping),
            (true, true, true, true)
        );
        // In a room, by default, it only makes the room unread.
        let effect = super::effect(&rules, room_id, ROOM, "@bob:example.org", &found(&[]));
        assert_eq!(
            (effect.counted, effect.notify, effect.ping),
            (true, false, false)
        );
        // An edit that adds nothing does nothing.
        let edit = Traits::default();
        assert_eq!(
            super::effect(&rules, room_id, DM, "@bob:example.org", &edit),
            Effect::default()
        );
    }

    #[test]
    fn blocked_sender_never_triggers_mentions_and_keeps_ordinary_message_parity() {
        use std::collections::BTreeSet;
        let room_id = room_id!("!room:example.org");
        let blocked_sender = "@noisy:example.org";
        let allowed_sender = "@friend:example.org";
        let blocked: Arc<BTreeSet<String>> = Arc::new([blocked_sender.to_owned()].into());
        let all_kinds = Traits {
            message: true,
            kinds: vec![
                MatchKind::UserMention,
                MatchKind::DisplayName,
                MatchKind::Username,
                MatchKind::RoomMention,
                MatchKind::AtRoom,
                MatchKind::Keyword,
            ],
            keywords: vec!["urgent".to_owned()],
        };
        let rules = Rules::new_with_blocked(
            UnreadRules {
                keywords: vec!["urgent".to_owned()],
                ..UnreadRules::default()
            },
            blocked.clone(),
        );
        // In a default ShowUnread room: blocked sender is an ordinary message
        // (unread only, never special, no notify/sound/ping/matched), while
        // an allowed sender still pings.
        let from_blocked = effect(&rules, room_id, ROOM, blocked_sender, &all_kinds);
        let ordinary = effect(&rules, room_id, ROOM, allowed_sender, &found(&[]));
        assert_eq!(from_blocked, ordinary);
        assert!(!from_blocked.special && !from_blocked.notify && !from_blocked.ping);
        assert!(from_blocked.matched.is_none());
        assert!(matched(&rules, room_id, blocked_sender, &all_kinds).is_none());

        let from_allowed = effect(&rules, room_id, ROOM, allowed_sender, &all_kinds);
        assert!(from_allowed.special && from_allowed.notify && from_allowed.ping);
        assert!(from_allowed.matched.is_some());
        assert!(matched(&rules, room_id, allowed_sender, &all_kinds).is_some());

        // In a NotifyLoud DM: blocked sender still notifies like an ordinary
        // message (parity), without `special` or `matched`.
        let dm_blocked = effect(&rules, room_id, DM, blocked_sender, &all_kinds);
        let dm_ordinary = effect(&rules, room_id, DM, allowed_sender, &found(&[]));
        assert_eq!(dm_blocked, dm_ordinary);
        assert!(!dm_blocked.special && dm_blocked.matched.is_none() && dm_blocked.notify);

        // An edit by a blocked sender that adds mentions does nothing at all.
        let edit_mention = Traits {
            message: false,
            kinds: vec![
                MatchKind::UserMention,
                MatchKind::RoomMention,
                MatchKind::Keyword,
            ],
            keywords: vec!["urgent".to_owned()],
        };
        assert_eq!(
            effect(&rules, room_id, DM, blocked_sender, &edit_mention),
            Effect::default()
        );
        assert!(effect(&rules, room_id, ROOM, allowed_sender, &edit_mention).special);

        // Even when UserMention is normally always shown in matched(), a
        // blocked sender never gets a timeline highlight.
        let disabled = Rules::new_with_blocked(
            UnreadRules {
                specials: SpecialLevels {
                    user_mention: SpecialLevel::Disable,
                    ..SpecialLevels::default()
                },
                ..UnreadRules::default()
            },
            blocked,
        );
        assert!(
            matched(
                &disabled,
                room_id,
                allowed_sender,
                &found(&[MatchKind::UserMention])
            )
            .is_some()
        );
        assert!(
            matched(
                &disabled,
                room_id,
                blocked_sender,
                &found(&[MatchKind::UserMention])
            )
            .is_none()
        );
    }

    /// The cases the matcher was compared on with the web client before it
    /// (v1.9.2), each with what that client did, but for a thread's reply
    /// that names the user, which it kept quiet: whether the event is looked
    /// at, the kinds of naming found, and what the event does by the rules
    /// (unread, notification, sound, ping, and the mark in the timeline).
    #[test]
    fn the_corpus_reads_as_the_web_client_read_it() {
        let cases: Vec<Value> = serde_json::from_str(include_str!("matching_corpus.json")).unwrap();
        assert_eq!(cases.len(), 93);
        let room_id = room_id!("!corpus:example.org");
        let mut wrong = Vec::new();
        for case in &cases {
            let flag = |key: &str| case[key].as_bool().unwrap_or(false);
            let mut raw = UnreadRules {
                rooms: vec![RoomUnreadRule {
                    room_id: room_id.to_string(),
                    level: None,
                    special: None,
                    suppress_at_room: flag("suppress"),
                    muted: flag("muted"),
                }],
                keyword_match: if case["mode"] == "substring" {
                    KeywordMatch::Substring
                } else {
                    KeywordMatch::WholeWord
                },
                keywords: serde_json::from_value(case["keywords"].clone()).unwrap(),
                ..UnreadRules::default()
            };
            if flag("disabled") {
                raw.specials.user_mention = SpecialLevel::Disable;
            }
            let rules = Rules::new(raw);
            // Without a name in the room, the account's own one.
            let global = case["globalDisplay"].as_str().map(str::to_owned);
            let name = chosen_name(case["display"].as_str(), user_id!("@reader:test"), &global);
            let me = Me {
                user_id: user_id!("@reader:test"),
                display_name: name.as_deref(),
            };
            let event_type = case["kind"].as_str().unwrap();
            let content = &case["content"];
            let previous = case["previous"].as_object().map(|_| &case["previous"]);
            let judged = |t: &Traits| effect(&rules, room_id, ROOM, "@sender:test", t);
            let found = traits(event_type, content, previous, &me, &rules)
                .filter(|t| !kept_to_thread(content, &judged(t)));
            let effect = found.as_ref().map(judged).unwrap_or_default();
            let mut kinds: Vec<Value> = match &found {
                Some(t) if !flag("muted") => unsuppressed(flag("suppress"), t)
                    .into_iter()
                    .map(|kind| serde_json::to_value(kind).unwrap())
                    .collect(),
                _ => Vec::new(),
            };
            kinds.sort_by(|a, b| a.as_str().cmp(&b.as_str()));
            // The timeline marks what the message shows: an edit's new text.
            let shown = content.get("m.new_content").unwrap_or(content);
            let highlight = traits(event_type, shown, None, &me, &rules)
                .is_some_and(|t| matched(&rules, room_id, "@sender:test", &t).is_some());
            let got = json!({
                "eligible": found.is_some(),
                "kinds": kinds,
                "unread": effect.unread,
                "notify": effect.notify,
                "sound": effect.sound,
                "ping": effect.ping,
                "highlight": highlight,
            });
            if got != case["expected"] {
                wrong.push(format!(
                    "{}: expected {}, got {got}",
                    case["name"], case["expected"]
                ));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[test]
    fn a_room_without_a_name_of_its_own_reads_the_accounts_name() {
        let user_id = user_id!("@ada:example.org");
        let global = Some("Ada".to_owned());
        assert_eq!(
            chosen_name(Some("Countess"), user_id, &global),
            Some("Countess".to_owned())
        );
        assert_eq!(chosen_name(None, user_id, &global), global);
        assert_eq!(chosen_name(Some(" "), user_id, &global), global);
        assert_eq!(
            chosen_name(Some("@ada:example.org"), user_id, &global),
            global
        );
        assert_eq!(chosen_name(None, user_id, &None), None);
    }
}
