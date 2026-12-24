//! What the index takes from an event, read from the event as the Matrix
//! specification defines it.

use dirac_index::model::{Body, Change, Edit, Message, MessageKind, Reaction, Sealed};
use matrix_sdk::ruma::UserId;
use serde_json::Value;
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::account::matching::{formatted_body, mentions_user, text_of, without_reply_quote};

pub(super) const ENCRYPTED: &str = "m.room.encrypted";
const MESSAGE: &str = "m.room.message";
const STICKER: &str = "m.sticker";
const REACTION: &str = "m.reaction";
const REDACTION: &str = "m.room.redaction";
/// A poll's start, under its stable name and the one from before.
const POLL_START: [&str; 2] = ["m.poll.start", "org.matrix.msc3381.poll.start"];
/// The part of a poll's start that holds the poll: `m.poll` in the stable
/// event, the event type's own name in the one from before.
const POLL_BLOCK: [&str; 2] = ["m.poll", "org.matrix.msc3381.poll.start"];
/// Text in extensible events, under its stable name and the one from before.
const TEXT_KEYS: [&str; 2] = ["m.text", "org.matrix.msc1767.text"];

fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// An event's ID, time and sender, without which the index takes nothing.
struct Envelope<'a> {
    event_id: &'a str,
    sender: &'a str,
    ts: u64,
    event_type: &'a str,
}

fn envelope(event: &Value) -> Option<Envelope<'_>> {
    Some(Envelope {
        event_id: str_of(event, "event_id")?,
        sender: str_of(event, "sender").unwrap_or(""),
        ts: event.get("origin_server_ts").and_then(Value::as_u64)?,
        event_type: str_of(event, "type")?,
    })
}

/// Whether the homeserver handed the event over redacted.
fn is_redacted(event: &Value) -> bool {
    event
        .get("unsigned")
        .and_then(|u| u.get("redacted_because"))
        .is_some_and(|r| !r.is_null())
}

/// The event a redaction removes: in its content from room version 11 on,
/// at its top level before.
fn redacted_by(event: &Value) -> Option<&str> {
    event
        .get("content")
        .and_then(|c| str_of(c, "redacts"))
        .or_else(|| str_of(event, "redacts"))
}

/// The text of an extensible event's part: its `m.text` (the first
/// representation, which is plain text unless it says otherwise) or its
/// `body`.
fn text_part(value: &Value) -> Option<String> {
    for key in TEXT_KEYS {
        match value.get(key) {
            Some(Value::String(text)) => return Some(text.clone()),
            Some(Value::Array(list)) => {
                let plain = list
                    .iter()
                    .find(|r| str_of(r, "mimetype").is_none_or(|m| m == "text/plain"))
                    .or_else(|| list.first());
                if let Some(text) = plain.and_then(|r| str_of(r, "body")) {
                    return Some(text.to_owned());
                }
            }
            _ => {}
        }
    }
    str_of(value, "body").map(str::to_owned)
}

/// A poll's question and answers.
fn poll_texts(content: &Value) -> Vec<String> {
    let Some(poll) = POLL_BLOCK.iter().find_map(|key| content.get(*key)) else {
        return Vec::new();
    };
    let mut texts = Vec::new();
    if let Some(question) = poll.get("question").and_then(text_part) {
        texts.push(question);
    }
    if let Some(answers) = poll.get("answers").and_then(Value::as_array) {
        texts.extend(answers.iter().filter_map(text_part));
    }
    texts
}

/// The words of a text as the index has them: what is between them (spaces,
/// punctuation, Markdown's signs) and their case say nothing.
fn words(text: &str) -> impl Iterator<Item = String> + '_ {
    text.split(|c: char| !c.is_alphanumeric() && !is_combining_mark(c))
        .filter(|word| !word.is_empty())
        .map(|word| word.nfc().flat_map(char::to_lowercase).nfc().collect())
}

/// Punctuation of Chinese and Japanese, which is written right after an
/// address, without a space. In an address it stands percent-encoded.
const WIDE_PUNCTUATION: [char; 24] = [
    '。', '，', '、', '；', '：', '！', '？', '（', '）', '「', '」', '『', '』', '【', '】', '《',
    '》', '〈', '〉', '“', '”', '‘', '’', '…',
];

/// Where a word in Chinese, Japanese, Korean, Thai and the like begins that
/// follows the host of `address` without a space ("https://a.org谢谢"). Not
/// where it can be of the host: at the start of a part of it ("a.中国"), or
/// where the host goes on in ASCII after it ("www.a中文.com").
fn word_after_host(address: &str) -> Option<usize> {
    let from = address.find("://")? + 3;
    let host = &address[from..];
    let host = &host[..host.find(['/', '?', '#']).unwrap_or(host.len())];
    host.char_indices()
        .filter(|&(_, c)| dirac_index::text::spaceless(c))
        .map(|(at, _)| at)
        .find(|&at| {
            let (before, word) = host.split_at(at);
            let ended = before
                .ends_with(|c: char| c.is_ascii() && !matches!(c, '.' | '-' | '_' | '@'))
                && before.contains(['.', ':']);
            let goes_on = word
                .split('.')
                .skip(1)
                .any(|part| part.starts_with(|c: char| c.is_ascii_alphanumeric()));
            ended && !goes_on
        })
        .map(|at| from + at)
}

/// The web addresses in a text: each `http://` or `https://` up to white
/// space or a character an address does not end in where it is written. In
/// scripts written without spaces it can follow a letter.
fn links_in(text: &str) -> Vec<url::Url> {
    let mut links = Vec::new();
    let mut rest = text;
    while let Some(start) = ["https://", "http://"]
        .iter()
        .filter_map(|scheme| {
            rest.match_indices(scheme)
                .map(|(i, _)| i)
                .find(|&i| i == 0 || !rest[..i].ends_with(|c: char| c.is_ascii_alphanumeric()))
        })
        .min()
    {
        let tail = &rest[start..];
        let end = tail
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(c, '<' | '>' | '"' | '`')
                    || WIDE_PUNCTUATION.contains(&c)
            })
            .unwrap_or(tail.len());
        let end = word_after_host(&tail[..end]).unwrap_or(end);
        let candidate = tail[..end].trim_end_matches([
            '.', ',', ';', ':', '!', '?', '\'', ')', ']', '}', '*', '_', '~',
        ]);
        if let Ok(url) = url::Url::parse(candidate)
            && url.host_str().is_some()
        {
            links.push(url);
        }
        rest = &tail[end.max(1)..];
    }
    links
}

/// What a message (or an edit's new content) says.
fn body_of(content: &Value, poll: bool, me: &UserId) -> Body {
    let mut parts: Vec<String> = Vec::new();
    let polls = if poll {
        poll_texts(content)
    } else {
        Vec::new()
    };
    parts.extend(polls.iter().cloned());
    // As it reads: the formatted body as shown, or else the plain one.
    let shown = text_of(content);
    let plain = str_of(content, "body").map(without_reply_quote);
    if !shown.is_empty() {
        parts.push(shown.clone());
    }
    // The plain body too where it says something else (a client can put
    // different text in each), not the same words again: they would take
    // their room twice, and the last with the first read as a word that
    // nobody wrote.
    if formatted_body(content).is_some()
        && let Some(plain) = plain
        && !plain.trim().is_empty()
        && !words(plain).eq(words(&shown))
    {
        parts.push(plain.to_owned());
    }
    // A file's name, where the body is a caption.
    let filename = str_of(content, "filename").filter(|f| Some(*f) != str_of(content, "body"));
    if let Some(filename) = filename {
        parts.push(filename.to_owned());
    }

    // Links count only where the user wrote them: in the plain text, not
    // in the formatted body, where mentions and replies link too.
    let mut link_texts: Vec<&str> = polls.iter().map(String::as_str).collect();
    link_texts.extend(plain);
    link_texts.extend(str_of(content, "filename"));
    let links: Vec<url::Url> = link_texts.into_iter().flat_map(links_in).collect();
    let mut domains: Vec<String> = links
        .iter()
        .filter_map(|url| url.host_str().map(str::to_lowercase))
        .collect();
    domains.sort();
    domains.dedup();

    let mentions = content.get("m.mentions");
    let mut mentioned: Vec<String> = mentions
        .and_then(|m| m.get("user_ids"))
        .and_then(Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    mentioned.sort();
    mentioned.dedup();
    let mentions_room = mentions
        .and_then(|m| m.get("room"))
        .and_then(Value::as_bool)
        == Some(true);
    let raw_body = str_of(content, "body").unwrap_or("");
    let mentions_me = mentions_user(content, me)
        || raw_body.contains(me.as_str())
        || formatted_body(content).is_some_and(|html| html.contains(me.as_str()));

    Body {
        content: content.clone(),
        text: parts.join("\n"),
        msgtype: str_of(content, "msgtype").map(str::to_owned),
        mentioned,
        mentions_me,
        mentions_room,
        has_url: !links.is_empty(),
        domains,
    }
}

/// What a readable event changes in the index; `None` for an event the
/// index does not take.
pub(super) fn change_of(room_id: &str, event: &Value, me: &UserId) -> Option<Change> {
    let envelope = envelope(event)?;
    if is_redacted(event) {
        return Some(Change::Redaction {
            room_id: room_id.to_owned(),
            event_id: envelope.event_id.to_owned(),
        });
    }
    let content = event.get("content").filter(|c| c.is_object())?;
    let relation = content.get("m.relates_to");
    let rel_type = relation.and_then(|r| str_of(r, "rel_type"));
    let related = relation.and_then(|r| str_of(r, "event_id"));
    match envelope.event_type {
        REDACTION => Some(Change::Redaction {
            room_id: room_id.to_owned(),
            event_id: redacted_by(event)?.to_owned(),
        }),
        REACTION => {
            if rel_type != Some("m.annotation") {
                return None;
            }
            let key: String = relation.and_then(|r| str_of(r, "key"))?.nfc().collect();
            Some(Change::Reaction(Reaction {
                event_id: envelope.event_id.to_owned(),
                room_id: room_id.to_owned(),
                target: related?.to_owned(),
                sender: envelope.sender.to_owned(),
                ts: envelope.ts,
                shortcode: str_of(content, "shortcode")
                    .filter(|s| !s.trim().is_empty())
                    .map(|s| s.trim().trim_matches(':').to_owned()),
                key,
            }))
        }
        MESSAGE | STICKER | "m.poll.start" | "org.matrix.msc3381.poll.start" => {
            let poll = POLL_START.contains(&envelope.event_type);
            if rel_type == Some("m.replace") {
                let new_content = content.get("m.new_content").filter(|c| c.is_object())?;
                return Some(Change::Edit(Edit {
                    event_id: envelope.event_id.to_owned(),
                    room_id: room_id.to_owned(),
                    target: related?.to_owned(),
                    sender: envelope.sender.to_owned(),
                    ts: envelope.ts,
                    body: body_of(new_content, poll, me),
                }));
            }
            let kind = if poll {
                MessageKind::Poll
            } else if envelope.event_type == STICKER {
                MessageKind::Sticker
            } else {
                MessageKind::Message
            };
            let thread_root = (rel_type == Some("m.thread"))
                .then_some(related)
                .flatten()
                .map(str::to_owned);
            let reply_to = relation
                .and_then(|r| r.get("m.in_reply_to"))
                .and_then(|r| str_of(r, "event_id"))
                .map(str::to_owned);
            Some(Change::Message(Message {
                event_id: envelope.event_id.to_owned(),
                room_id: room_id.to_owned(),
                sender: envelope.sender.to_owned(),
                ts: envelope.ts,
                event_type: envelope.event_type.to_owned(),
                kind,
                thread_root,
                reply_to,
                body: body_of(content, poll, me),
            }))
        }
        _ => None,
    }
}

/// The redaction a redacted copy of an event stands for: the homeserver
/// handed it over redacted, whatever its type, sealed or not.
pub(super) fn redacted_copy(room_id: &str, event: &Value) -> Option<Change> {
    let envelope = envelope(event)?;
    is_redacted(event).then(|| Change::Redaction {
        room_id: room_id.to_owned(),
        event_id: envelope.event_id.to_owned(),
    })
}

/// An event this device cannot read yet, to keep until its key arrives;
/// `None` for one that was redacted (it changes nothing) or lacks what a
/// retry needs.
pub(super) fn sealed_of(room_id: &str, event: &Value) -> Option<Sealed> {
    let envelope = envelope(event)?;
    if envelope.event_type != ENCRYPTED || is_redacted(event) {
        return None;
    }
    let session_id = event.get("content").and_then(|c| str_of(c, "session_id"))?;
    Some(Sealed {
        event_id: envelope.event_id.to_owned(),
        room_id: room_id.to_owned(),
        session_id: session_id.to_owned(),
        ts: envelope.ts,
        raw: event.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::user_id;
    use serde_json::json;

    use super::*;

    fn event(kind: &str, content: Value) -> Value {
        json!({
            "event_id": "$e",
            "sender": "@bob:example.org",
            "origin_server_ts": 10,
            "type": kind,
            "content": content,
        })
    }

    fn me() -> &'static UserId {
        user_id!("@me:example.org")
    }

    #[test]
    fn a_message_with_html_a_reply_and_links() {
        let change = change_of(
            "!r",
            &event(
                MESSAGE,
                json!({
                    "msgtype": "m.text",
                    "body": "> <@a:example.org> old\n\nsee https://Docs.Example.com/x, ok",
                    "format": "org.matrix.custom.html",
                    "formatted_body": "<mx-reply>old</mx-reply>see <a href=\"https://matrix.to/#/@me:example.org\">Me</a>",
                    "m.relates_to": { "m.in_reply_to": { "event_id": "$parent" } },
                }),
            ),
            me(),
        );
        let Some(Change::Message(message)) = change else {
            panic!("a message");
        };
        assert_eq!(message.reply_to.as_deref(), Some("$parent"));
        assert!(message.body.mentions_me);
        assert!(message.body.has_url);
        assert_eq!(message.body.domains, ["docs.example.com"]);
        assert!(!message.body.text.contains("old"));
        assert!(message.body.text.contains("me"));
        assert!(message.body.text.contains("https://Docs.Example.com/x"));
    }

    #[test]
    fn a_file_is_found_by_caption_and_name() {
        let Some(Change::Message(message)) = change_of(
            "!r",
            &event(
                MESSAGE,
                json!({ "msgtype": "m.image", "body": "our cat", "filename": "IMG_0042.jpg" }),
            ),
            me(),
        ) else {
            panic!("a message");
        };
        assert_eq!(message.body.text, "our cat\nIMG_0042.jpg");
        assert_eq!(message.body.msgtype.as_deref(), Some("m.image"));
        assert!(!message.body.has_url);
    }

    #[test]
    fn edits_reactions_redactions_and_polls() {
        let edit = change_of(
            "!r",
            &event(
                MESSAGE,
                json!({
                    "body": "* fixed",
                    "m.new_content": { "msgtype": "m.text", "body": "fixed" },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$orig" },
                }),
            ),
            me(),
        );
        let Some(Change::Edit(edit)) = edit else {
            panic!("an edit");
        };
        assert_eq!(edit.target, "$orig");
        assert_eq!(edit.body.text, "fixed");

        let reaction = change_of(
            "!r",
            &event(
                REACTION,
                json!({
                    "shortcode": ":blobcat:",
                    "m.relates_to": { "rel_type": "m.annotation", "event_id": "$t", "key": "mxc://x/y" },
                }),
            ),
            me(),
        );
        let Some(Change::Reaction(reaction)) = reaction else {
            panic!("a reaction");
        };
        assert_eq!(reaction.shortcode.as_deref(), Some("blobcat"));

        let mut gone = event(MESSAGE, json!({}));
        gone["unsigned"] = json!({ "redacted_because": { "type": REDACTION } });
        assert!(matches!(
            change_of("!r", &gone, me()),
            Some(Change::Redaction { event_id, .. }) if event_id == "$e"
        ));
        assert!(matches!(
            change_of("!r", &event(REDACTION, json!({ "redacts": "$x" })), me()),
            Some(Change::Redaction { event_id, .. }) if event_id == "$x"
        ));
        // The homeserver's redacted copy of an event this device could not
        // read removes what the index has of it.
        let mut sealed_gone = event(ENCRYPTED, json!({}));
        sealed_gone["unsigned"] = json!({ "redacted_because": { "type": REDACTION } });
        assert_eq!(sealed_of("!r", &sealed_gone), None);
        assert!(matches!(
            redacted_copy("!r", &sealed_gone),
            Some(Change::Redaction { event_id, .. }) if event_id == "$e"
        ));

        let Some(Change::Message(poll)) = change_of(
            "!r",
            &event(
                "m.poll.start",
                json!({
                    "m.poll": {
                        "question": { "m.text": [{ "body": "Lunch where?" }] },
                        "answers": [{ "m.id": "a", "m.text": [{ "body": "Tacos" }] }],
                    },
                    "m.text": [{ "body": "Lunch where? (a poll)" }],
                }),
            ),
            me(),
        ) else {
            panic!("a poll");
        };
        assert_eq!(poll.kind, MessageKind::Poll);
        // The question and answers, from the poll itself.
        assert!(
            poll.body.text.contains("Lunch where?\nTacos"),
            "{}",
            poll.body.text
        );
        assert!(change_of("!r", &event("m.room.member", json!({})), me()).is_none());
    }

    #[test]
    fn links_are_cut_where_they_end() {
        let hosts = |text: &str| -> Vec<String> {
            links_in(text)
                .iter()
                .map(|u| u.host_str().unwrap().to_owned())
                .collect()
        };
        assert_eq!(hosts("(see https://a.org/x)."), ["a.org"]);
        assert_eq!(hosts("xhttps://b.org http://c.org"), ["c.org"]);
        assert!(hosts("https:// nothing").is_empty());
        // Chinese and Japanese put no space between an address and what
        // comes after it.
        assert_eq!(hosts("请看https://a.org。谢谢"), ["a.org"]);
        assert_eq!(
            hosts("（https://b.org）、https://c.org/x，再见"),
            ["b.org", "c.org"]
        );
        assert_eq!(
            hosts("https://münchen.example/ü"),
            ["xn--mnchen-3ya.example"]
        );
        // Nor between an address and a word.
        for text in [
            "请看https://a.org谢谢",
            "请看https://a.org:8443谢谢",
            "ดูhttps://a.orgนะครับ",
            "https://a.org에서 봐",
            "https://a.org,谢谢.再见",
            "https://a.org/x谢谢",
        ] {
            assert_eq!(hosts(text), ["a.org"], "{text}");
        }
        assert_eq!(
            hosts("https://a.org和https://b.org都行"),
            ["a.org", "b.org"]
        );
        // A host with such letters stays whole.
        assert_eq!(
            hosts("https://例え.jp https://a.中国 https://www.a中文.com/x"),
            ["xn--r8jz45g.jp", "a.xn--fiqs8s", "www.xn--a-lq6a406e.com"]
        );
    }

    /// What a message says is in the index once, whether or not it has a
    /// formatted body: twice in a row, "好你" would be found in "你好".
    #[test]
    fn a_formatted_message_is_not_indexed_twice() {
        let text = |plain: &str, html: &str| {
            let content = json!({
                "msgtype": "m.text", "body": plain,
                "format": "org.matrix.custom.html", "formatted_body": html,
            });
            body_of(&content, false, me()).text
        };
        assert_eq!(text("**你好**", "<strong>你好</strong>"), "你好");
        assert_eq!(
            text("Hello *World*!", "<p>Hello <em>World</em>!</p>"),
            "hello world!"
        );
        // Something else in it is found too.
        assert_eq!(
            text(
                "see [here](https://a.org)",
                "see <a href=\"https://a.org\">here</a>"
            ),
            "see here\nsee [here](https://a.org)"
        );
    }
}
