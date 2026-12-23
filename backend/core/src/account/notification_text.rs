//! What a notification says about a message, on every platform, where the
//! user lets it show what the message says.

use dirac_protocol::notifications::Notification;
use serde_json::Value;
use unicode_segmentation::UnicodeSegmentation;

use super::matching::text_with_spoilers_hidden;

/// How much of a message a notification shows at most.
const MAX_CHARS: usize = 600;

/// The line a notification shows for the message: its text, or what kind of
/// message it is. Nothing of one whose sender the timeline would warn about,
/// and "Spoiler" for what the sender hid in it.
pub(crate) fn message_text(notification: &Notification) -> String {
    if notification.shield.is_some() {
        return "New message".to_owned();
    }
    let content = &notification.content;
    // An edit shows what it changed the message to.
    let content = content.get("m.new_content").unwrap_or(content);
    let body = text_with_spoilers_hidden(content)
        .or_else(|| {
            let body = content.get("body").and_then(Value::as_str)?;
            Some(without_reply_quote(body))
        })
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

    /// A message with a formatted body, as clients send one.
    fn formatted(msgtype: &str, body: &str, html: &str) -> Value {
        json!({
            "msgtype": msgtype, "body": body,
            "format": "org.matrix.custom.html", "formatted_body": html,
        })
    }

    #[test]
    fn what_a_message_hides_reads_spoiler() {
        let text = |content| message_text(&message("m.room.message", content));
        for (body, html, shown) in [
            // Dirac, typed between bars and marked in the editor.
            (
                "The end: ||Rosebud is a sled|| wow",
                r#"The end: <span data-md="||" data-mx-spoiler>Rosebud is a sled</span> wow"#,
                "The end: Spoiler wow",
            ),
            (
                "The end: Rosebud is a sled",
                "The end: <span data-mx-spoiler>Rosebud </span><strong>\
                 <span data-mx-spoiler>is a sled</span></strong>",
                "The end: Spoiler",
            ),
            // Element's `/spoiler`, and a spoiler with a reason.
            (
                "Rosebud is a sled",
                "<span data-mx-spoiler>Rosebud is a sled</span>",
                "Spoiler",
            ),
            (
                "Rosebud is a sled, sorry",
                r#"<span data-mx-spoiler="ending">Rosebud <em>is</em> a sled</span>, sorry"#,
                "Spoiler, sorry",
            ),
            // Two in a message of several lines, one of them never closed.
            (
                "First: a\n\nSecond: b",
                "<p>First: <SPAN DATA-MX-SPOILER>a</SPAN></p>\n<p>Second: <span data-mx-spoiler>b",
                "First: Spoiler\nSecond: Spoiler",
            ),
        ] {
            assert_eq!(text(formatted("m.text", body, html)), shown, "{html}");
        }
        let html = "is <span data-mx-spoiler>the sled</span>";
        assert_eq!(
            text(formatted("m.emote", "is the sled", html)),
            "* is Spoiler"
        );
        // Without one, the plain body stays as it was written.
        assert_eq!(
            text(formatted(
                "m.text",
                "**No** spoiler",
                "<strong>No</strong> spoiler"
            )),
            "**No** spoiler"
        );
    }

    #[test]
    fn a_spoiler_reads_so_wherever_it_starts_and_ends() {
        let text =
            |html| message_text(&message("m.room.message", formatted("m.text", "all", html)));
        for (html, shown) in [
            // Over paragraphs, a rule, code, items of a list and cells.
            (
                "<p>So: <span data-mx-spoiler>a<p>b</p><pre>c</pre><hr>d</span> e</p>",
                "So: Spoiler e",
            ),
            (
                "<ul><li><span data-mx-spoiler>a</li><li>b</span></li><li>c</li></ul>",
                "Spoiler\nc",
            ),
            (
                "<table><tr><td><span data-mx-spoiler>a</td><td>b</span></td><td>c</td></tr></table>",
                "Spoiler\nc",
            ),
            // In a link and with one in it, and in code.
            (
                "<a href='https://example.org'><span data-mx-spoiler>a \
                 <a href='https://example.com'>b</a> c</span></a> d",
                "Spoiler d",
            ),
            (
                "<pre><code>a <span data-mx-spoiler>b\nc</span></code></pre>",
                "a Spoiler",
            ),
            // The rest of the text as it reads.
            (
                "1 &lt; 2 &amp; <img src='mxc://example.org/a' alt=':cat:'> \
                 <span data-mx-spoiler='the &quot;end&quot;'>a</span>",
                "1 < 2 & :cat: Spoiler",
            ),
            // Never closed: all that follows.
            ("<p>a <span data-mx-spoiler>b</p><p>c</p>", "a Spoiler"),
        ] {
            assert_eq!(text(html), shown, "{html}");
        }
        // Without a word on its format, and with more tags than are read.
        let mut unnamed = formatted("m.text", "It is a", "It is <span data-mx-spoiler>a</span>");
        unnamed.as_object_mut().unwrap().remove("format");
        assert_eq!(
            message_text(&message("m.room.message", unnamed)),
            "It is Spoiler"
        );
        let many = format!("<span data-mx-spoiler>a</span>{}", "<b>".repeat(100_000));
        assert_eq!(text(&many), "Spoiler");
    }

    #[test]
    fn a_spoiler_in_an_edit_or_a_reply_is_hidden() {
        let text = |content| message_text(&message("m.room.message", content));
        let new = formatted(
            "m.text",
            "It is the sled",
            "It is <span data-mx-spoiler>the sled</span>",
        );
        let mut edit = formatted(
            "m.text",
            "* It is the sled",
            "* It is <span data-mx-spoiler>the sled</span>",
        );
        edit["m.new_content"] = new;
        assert_eq!(text(edit), "It is Spoiler");

        let quote = "<mx-reply><blockquote><a href=\"https://matrix.to/#/!r:example.org/$e\">In \
             reply to</a> @bo:example.org<br><span data-mx-spoiler>the sled</span></blockquote>\
             </mx-reply>";
        let body = "> <@bo:example.org> the sled\n\nWho told you?";
        // In what it replies to only, and in its own text as well.
        assert_eq!(
            text(formatted("m.text", body, &format!("{quote}Who told you?"))),
            "Who told you?"
        );
        assert_eq!(
            text(formatted(
                "m.text",
                body,
                &format!("{quote}Who <span data-mx-spoiler>told you</span>?")
            )),
            "Who Spoiler?"
        );
        // Nothing of its own: not what it quotes.
        assert_eq!(
            text(formatted("m.text", "> <@bo:example.org> the sled", quote)),
            "New message"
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
