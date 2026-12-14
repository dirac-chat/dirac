//! What a notification says about a message, on every platform, where the
//! user lets it show what the message says.

use dirac_protocol::notifications::Notification;
use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

/// How much of a message a notification shows at most.
const MAX_CHARS: usize = 600;

/// The line a notification shows for the message: its text, or what kind of
/// message it is. Nothing of one whose sender the timeline would warn about.
pub(crate) fn message_text(notification: &Notification) -> String {
    if notification.shield.is_some() {
        return "New message".to_owned();
    }
    let content = &notification.content;
    // An edit shows what it changed the message to.
    let content = content.get("m.new_content").unwrap_or(content);
    let body = content
        .get("body")
        .and_then(Value::as_str)
        .map(without_reply_quote)
        .filter(|body| !body.trim().is_empty());
    let text = match notification.event_type.as_str() {
        "m.room.encrypted" => "Encrypted message".to_owned(),
        "m.sticker" => "Sent a sticker".to_owned(),
        "m.poll.start" | "org.matrix.msc3381.poll.start" => match poll_question(content) {
            Some(question) => format!("Poll: {question}"),
            None => "Started a poll".to_owned(),
        },
        _ => match content.get("msgtype").and_then(Value::as_str) {
            Some("m.image") => "Sent an image".to_owned(),
            Some("m.video") => "Sent a video".to_owned(),
            Some("m.audio") if content.get("org.matrix.msc3245.voice").is_some() => {
                "Sent a voice message".to_owned()
            }
            Some("m.audio") => "Sent an audio file".to_owned(),
            Some("m.file") => "Sent a file".to_owned(),
            Some("m.location") => "Shared a location".to_owned(),
            Some("m.emote") => match body {
                Some(body) => format!("* {body}"),
                None => "New message".to_owned(),
            },
            _ => body.unwrap_or_else(|| "New message".to_owned()),
        },
    };
    shortened(text.trim())
}

/// The question of a poll, in either form of the event.
fn poll_question(content: &Value) -> Option<String> {
    let start = content
        .get("m.poll.start")
        .or_else(|| content.get("org.matrix.msc3381.poll.start"))
        .or_else(|| content.get("m.poll"))?;
    let question = start.get("question")?;
    let text = question
        .get("m.text")
        .and_then(|text| match text {
            Value::String(text) => Some(text.clone()),
            Value::Array(parts) => parts
                .iter()
                .find_map(|part| part.get("body").and_then(Value::as_str))
                .map(str::to_owned),
            _ => None,
        })
        .or_else(|| {
            question
                .get("org.matrix.msc1767.text")
                .or_else(|| question.get("body"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })?;
    let text = text.trim().to_owned();
    (!text.is_empty()).then_some(text)
}

/// The body without the quotation of the message it replies to, which
/// older clients put in front of a reply's own text.
fn without_reply_quote(body: &str) -> String {
    let mut lines = body.lines().peekable();
    if !lines.peek().is_some_and(|line| line.starts_with('>')) {
        return body.to_owned();
    }
    let mut quoted = true;
    let mut kept = Vec::new();
    for line in lines {
        if quoted {
            if line.starts_with('>') {
                continue;
            }
            quoted = false;
            if line.is_empty() {
                continue;
            }
        }
        kept.push(line);
    }
    if kept.is_empty() {
        return body.to_owned();
    }
    kept.join("\n")
}

fn shortened(text: &str) -> String {
    cut_text(text, MAX_CHARS)
}

/// `text`, or as much of its start as `max` characters hold, with an
/// ellipsis: never with half of what shows as one (an emoji with its skin
/// tone, a letter with its accents).
pub fn cut_text(text: &str, max: usize) -> String {
    let Some((limit, _)) = text.char_indices().nth(max) else {
        return text.to_owned();
    };
    let at = text
        .grapheme_indices(true)
        .map(|(at, _)| at)
        .take_while(|at| *at <= limit)
        .last()
        // One that is longer than all of it.
        .filter(|at| *at > 0)
        .unwrap_or(limit);
    format!("{}…", text[..at].trim_end())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn message(event_type: &str, content: Value) -> Notification {
        Notification {
            room_id: "!room:example.org".into(),
            event_id: "$event".into(),
            sender: "@ana:example.org".into(),
            sender_name: Some("Ana".into()),
            event_type: event_type.into(),
            content,
            sound: true,
            highlight: false,
            matched: None,
            ts: None,
            shield: None,
            seq: None,
            room_name: None,
            text: String::new(),
        }
    }

    #[test]
    fn a_message_shows_its_text_and_other_kinds_what_they_are() {
        let text = |content| message_text(&message("m.room.message", content));
        assert_eq!(
            text(json!({"msgtype": "m.text", "body": "Lunch at noon?"})),
            "Lunch at noon?"
        );
        assert_eq!(
            text(json!({"msgtype": "m.notice", "body": "Build passed"})),
            "Build passed"
        );
        assert_eq!(
            text(json!({"msgtype": "m.emote", "body": "waves"})),
            "* waves"
        );
        assert_eq!(
            text(json!({"msgtype": "m.image", "body": "IMG_0042.jpg"})),
            "Sent an image"
        );
        assert_eq!(
            text(json!({"msgtype": "m.file", "body": "report.pdf"})),
            "Sent a file"
        );
        assert_eq!(
            text(json!({"msgtype": "m.audio", "body": "Voice", "org.matrix.msc3245.voice": {}})),
            "Sent a voice message"
        );
        assert_eq!(
            text(json!({"msgtype": "m.text", "body": "  "})),
            "New message"
        );
        assert_eq!(text(json!({})), "New message");
        assert_eq!(
            message_text(&message("m.room.encrypted", json!({"ciphertext": "x"}))),
            "Encrypted message"
        );
        assert_eq!(
            message_text(&message("m.sticker", json!({"body": "cat"}))),
            "Sent a sticker"
        );
        assert_eq!(
            message_text(&message(
                "org.matrix.msc3381.poll.start",
                json!({"org.matrix.msc3381.poll.start": {"question": {"org.matrix.msc1767.text": "Pizza or tacos?"}}})
            )),
            "Poll: Pizza or tacos?"
        );
    }

    #[test]
    fn an_edit_shows_its_new_text() {
        let edit = json!({
            "msgtype": "m.text",
            "body": "* hello @ana",
            "m.new_content": {"msgtype": "m.text", "body": "hello @ana"},
        });
        assert_eq!(message_text(&message("m.room.message", edit)), "hello @ana");
    }

    #[test]
    fn a_reply_shows_its_own_text_without_the_quote() {
        let reply = json!({
            "msgtype": "m.text",
            "body": "> <@bo:example.org> where are you?\n> second line\n\nOn my way",
        });
        assert_eq!(message_text(&message("m.room.message", reply)), "On my way");
        // A message that is all quote keeps it.
        let quote = json!({"msgtype": "m.text", "body": "> just a quote"});
        assert_eq!(
            message_text(&message("m.room.message", quote)),
            "> just a quote"
        );
    }

    #[test]
    fn a_long_message_is_cut_on_a_character_boundary() {
        let long = "é".repeat(MAX_CHARS + 10);
        let shown = message_text(&message(
            "m.room.message",
            json!({"msgtype": "m.text", "body": long}),
        ));
        assert_eq!(shown.chars().count(), MAX_CHARS + 1);
        assert!(shown.ends_with('…'));
    }

    #[test]
    fn a_cut_never_parts_what_shows_as_one_character() {
        // A family of three, joined; a wave with a skin tone; an accent of
        // its own.
        for one in ["👩‍👧‍👦", "👋🏽", "e\u{301}"] {
            let text = format!("abc{one}def");
            assert_eq!(cut_text(&text, 4), "abc…", "{one}");
            assert_eq!(
                cut_text(&text, 3 + one.chars().count()),
                format!("abc{one}…"),
                "{one}"
            );
            assert_eq!(cut_text(&text, text.chars().count()), text);
        }
        assert_eq!(cut_text("one two", 4), "one…");
        // What alone is too long is cut all the same.
        let tall = format!("e{}", "\u{301}".repeat(50));
        assert_eq!(cut_text(&tall, 10).chars().count(), 11);
    }

    #[test]
    fn a_message_the_timeline_warns_about_says_nothing_of_itself() {
        let mut shielded = message("m.room.message", json!({"msgtype": "m.text", "body": "Hi"}));
        shielded.shield = Some(dirac_protocol::timeline::Shield::Unsigned);
        assert_eq!(message_text(&shielded), "New message");
    }
}
