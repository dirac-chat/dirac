//! Links in messages whose homeserver previews and preview pictures can be
//! fetched ahead of opening the room.

use std::collections::HashSet;

use matrix_sdk::ruma::{
    OwnedMxcUri,
    events::room::message::{MessageType, Relation, RoomMessageEventContent},
};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// One UTC day in milliseconds: preview lookups are bucketed by day so cards
/// and the pre-fetch ask the homeserver with the same `ts`.
pub(crate) const DAY_MS: u64 = 24 * 60 * 60 * 1000;

/// Normal card preview thumbnail size (`scale`, matching the card's request).
pub(crate) const CARD_THUMBNAIL: (u32, u32) = (256, 256);

/// Still picture size for a link preview carrying a video (`scale`).
pub(crate) const VIDEO_POSTER_THUMBNAIL: (u32, u32) = (1280, 1280);

/// Cap on distinct URLs taken from a single message.
const MAX_URLS_PER_MESSAGE: usize = 8;

/// Rounds `ts_ms` down to its UTC day boundary in milliseconds.
pub(crate) fn preview_day(ts_ms: u64) -> u64 {
    (ts_ms / DAY_MS) * DAY_MS
}

/// Key under which a cached `/preview_url` response body is kept in the
/// pre-fetch store. Hashing the URL avoids storing the raw URL in the index
/// column and cannot collide with `mxc://` addresses.
pub(crate) fn preview_store_key(url: &str, day: u64) -> String {
    let digest = Sha256::digest(url.as_bytes());
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("preview:{day}:{hex}")
}

/// Flight key for an in-flight `/preview_url` lookup.
pub(crate) fn preview_flight_key(account: &str, store_key: &str) -> String {
    format!("{account}\n{store_key}\npreview")
}

/// Whether `path` names a Matrix `preview_url` endpoint.
pub(crate) fn is_preview_url_path(path: &str) -> bool {
    matches!(
        path.trim_end_matches('/'),
        "/_matrix/client/v1/media/preview_url"
            | "/_matrix/media/v3/preview_url"
            | "/_matrix/media/r0/preview_url"
    )
}

/// What the pre-fetch should download for the `og:image` in a homeserver's
/// preview JSON.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PreviewImagePlan {
    pub mxc: OwnedMxcUri,
    /// Homeserver `scale` thumbnail size to fetch into `Pool::Thumb`, if any.
    pub thumbnail: Option<(u32, u32)>,
    /// Whether the card or viewer also reads the full `Format::File`.
    pub full: bool,
    /// Declared `og:image:size` from the preview JSON, if positive.
    pub declared_size: Option<u64>,
}

/// Extracts the previewable links from a room message, honoring edits,
/// stripping reply fallbacks, and omitting spoilered links, `matrix.to` links,
/// and X/Twitter links (whose cards do not ask the homeserver by default).
pub(crate) fn urls_of_message(content: &RoomMessageEventContent) -> Vec<String> {
    let msgtype = match &content.relates_to {
        Some(Relation::Replacement(rep)) => &rep.new_content.msgtype,
        _ => &content.msgtype,
    };
    let (body, formatted) = match msgtype {
        MessageType::Text(text) => (
            Some(text.body.as_str()),
            text.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        MessageType::Emote(emote) => (
            Some(emote.body.as_str()),
            emote.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        MessageType::Notice(notice) => (
            Some(notice.body.as_str()),
            notice.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        MessageType::Image(image) if caption_present(image.filename.as_deref(), &image.body) => (
            Some(image.body.as_str()),
            image.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        MessageType::Video(video) if caption_present(video.filename.as_deref(), &video.body) => (
            Some(video.body.as_str()),
            video.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        MessageType::Audio(audio) if caption_present(audio.filename.as_deref(), &audio.body) => (
            Some(audio.body.as_str()),
            audio.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        MessageType::File(file) if caption_present(file.filename.as_deref(), &file.body) => (
            Some(file.body.as_str()),
            file.formatted.as_ref().map(|f| f.body.as_str()),
        ),
        _ => return Vec::new(),
    };
    let Some(body) = body else {
        return Vec::new();
    };
    let trimmed_body = strip_reply_fallback(body);
    let candidates = scan_http_urls(trimmed_body);
    if candidates.is_empty() {
        return Vec::new();
    }
    let spoilered = formatted
        .map(strip_mx_reply)
        .map(spoilered_urls)
        .unwrap_or_default();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for url in candidates {
        if out.len() >= MAX_URLS_PER_MESSAGE {
            break;
        }
        if spoilered.contains(&url) || is_matrix_to(&url) || is_twitter_link(&url) {
            continue;
        }
        if seen.insert(url.clone()) {
            out.push(url);
        }
    }
    out
}

fn caption_present(filename: Option<&str>, body: &str) -> bool {
    filename.is_some_and(|name| !name.is_empty() && name != body)
}

/// Strips a Matrix plain-text reply fallback (`> <...> ...\n> ...\n\n`).
fn strip_reply_fallback(body: &str) -> &str {
    let Some(rest) = body.strip_prefix("> <") else {
        return body;
    };
    let Some(close) = rest.find("> ") else {
        return body;
    };
    // The sender line itself cannot span a newline.
    if rest[..close].contains('\n') {
        return body;
    }
    let mut pos = 0;
    let bytes = body.as_bytes();
    while pos < bytes.len() {
        let line_end = body[pos..].find('\n').map_or(bytes.len(), |i| pos + i);
        let line = &body[pos..line_end];
        if line.starts_with('>') {
            if line_end == bytes.len() {
                return body;
            }
            pos = line_end + 1;
            continue;
        }
        if line.is_empty() {
            let after = if line_end < bytes.len() {
                line_end + 1
            } else {
                bytes.len()
            };
            return &body[after..];
        }
        return body;
    }
    body
}

/// Strips the `<mx-reply>...</mx-reply>` prefix from HTML formatted bodies.
fn strip_mx_reply(formatted: &str) -> &str {
    const CLOSE: &str = "</mx-reply>";
    match formatted.rfind(CLOSE) {
        Some(index) => &formatted[index + CLOSE.len()..],
        None => formatted,
    }
}

/// Finds `http://` and `https://` URLs in plain text, trimming trailing
/// sentence punctuation and unmatched closing brackets.
fn scan_http_urls(text: &str) -> Vec<String> {
    let mut urls = Vec::new();
    // Up to where the text was read. It is gone through once, however many
    // URLs it holds.
    let mut cursor = 0;
    for (start, _) in text.match_indices("http") {
        let tail = &text[start..];
        if start < cursor || !(tail.starts_with("https://") || tail.starts_with("http://")) {
            continue;
        }
        let end_rel = tail
            .find(|c: char| c.is_whitespace() || c == ')' || c == '<' || c == '>' || c == '"')
            .unwrap_or(tail.len());
        let raw = &tail[..end_rel];
        let trimmed = raw.trim_end_matches(|c: char| {
            matches!(
                c,
                '.' | ',' | ':' | ';' | '!' | '/' | '?' | '(' | ')' | '[' | ']'
            ) || c.is_whitespace()
        });
        if let Ok(parsed) = url::Url::parse(trimmed)
            && matches!(parsed.scheme(), "http" | "https")
            && parsed.host_str().is_some_and(|h| !h.is_empty())
        {
            urls.push(trimmed.to_owned());
        }
        cursor = start + end_rel;
    }
    urls
}

/// Collects every URL appearing inside a `<span ... data-mx-spoiler ...>`
/// element in `formatted`, from both anchor `href` attributes and visible text.
/// Fails closed if a spoiler span is never closed.
fn spoilered_urls(formatted: &str) -> HashSet<String> {
    let mut out = HashSet::new();
    if !contains_ascii_ignore_case(formatted, "data-mx-spoiler") {
        return out;
    }
    let mut spoiler_depth: usize = 0;
    let mut pos = 0;
    let bytes = formatted.as_bytes();
    while pos < bytes.len() {
        if bytes[pos] == b'<' {
            let Some(close_rel) = formatted[pos..].find('>') else {
                // Malformed unclosed tag while inside a spoiler: collect the rest.
                if spoiler_depth > 0 {
                    for url in scan_http_urls(&formatted[pos..]) {
                        out.insert(url);
                    }
                }
                break;
            };
            let tag = &formatted[pos + 1..pos + close_rel];
            let trimmed = tag.trim();
            if let Some(closing) = trimmed.strip_prefix('/') {
                let name = tag_name(closing);
                if name.eq_ignore_ascii_case("span") && spoiler_depth > 0 {
                    spoiler_depth -= 1;
                }
            } else {
                let self_closing = trimmed.ends_with('/');
                let name = tag_name(trimmed);
                let attrs = trimmed[name.len()..].trim_end_matches('/');
                if name.eq_ignore_ascii_case("span") && !self_closing {
                    if spoiler_depth > 0 || has_spoiler_attr(attrs) {
                        spoiler_depth += 1;
                    }
                } else if spoiler_depth > 0
                    && name.eq_ignore_ascii_case("a")
                    && let Some(href) = extract_href(attrs)
                {
                    for url in scan_http_urls(&href) {
                        out.insert(url);
                    }
                    if !href.is_empty() {
                        out.insert(href);
                    }
                }
            }
            pos += close_rel + 1;
        } else {
            let next_lt = formatted[pos..].find('<').unwrap_or(formatted.len() - pos);
            if spoiler_depth > 0 {
                let text = &formatted[pos..pos + next_lt];
                for url in scan_http_urls(text) {
                    out.insert(url);
                }
            }
            pos += next_lt;
        }
    }
    out
}

fn tag_name(tag: &str) -> &str {
    let end = tag
        .find(|c: char| c.is_whitespace() || c == '/')
        .unwrap_or(tag.len());
    &tag[..end]
}

fn contains_ascii_ignore_case(haystack: &str, needle: &str) -> bool {
    let needle = needle.as_bytes();
    if needle.is_empty() {
        return true;
    }
    haystack
        .as_bytes()
        .windows(needle.len())
        .any(|w| w.eq_ignore_ascii_case(needle))
}

fn has_spoiler_attr(attrs: &str) -> bool {
    let bytes = attrs.as_bytes();
    let needle = b"data-mx-spoiler";
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if bytes[i..i + needle.len()].eq_ignore_ascii_case(needle) {
            let before_ok = i == 0 || bytes[i - 1].is_ascii_whitespace();
            let after = bytes.get(i + needle.len()).copied();
            let after_ok = after.is_none_or(|b| b.is_ascii_whitespace() || b == b'=');
            if before_ok && after_ok {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn extract_href(attrs: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i + 4 <= bytes.len() {
        if bytes[i..i + 4].eq_ignore_ascii_case(b"href")
            && (i == 0 || bytes[i - 1].is_ascii_whitespace())
        {
            let mut j = i + 4;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            if j < bytes.len() && bytes[j] == b'=' {
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= bytes.len() {
                    return None;
                }
                let raw = if bytes[j] == b'"' || bytes[j] == b'\'' {
                    let quote = bytes[j];
                    let start = j + 1;
                    let end = attrs[start..]
                        .find(quote as char)
                        .map_or(attrs.len(), |k| start + k);
                    &attrs[start..end]
                } else {
                    let start = j;
                    let end = attrs[start..]
                        .find(char::is_whitespace)
                        .map_or(attrs.len(), |k| start + k);
                    &attrs[start..end]
                };
                return Some(unescape_basic_html(raw));
            }
        }
        i += 1;
    }
    None
}

fn unescape_basic_html(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
}

fn is_matrix_to(url: &str) -> bool {
    url::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.eq_ignore_ascii_case("matrix.to")))
        .unwrap_or(false)
}

/// X/Twitter links are resolved directly by the card without calling the
/// homeserver's `/preview_url`, so the pre-fetch does not ask the homeserver
/// about them either.
fn is_twitter_link(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.to_ascii_lowercase();
    const EXACT: &[&str] = &[
        "x.com",
        "www.x.com",
        "mobile.x.com",
        "m.x.com",
        "twitter.com",
        "www.twitter.com",
        "mobile.twitter.com",
        "m.twitter.com",
    ];
    if EXACT.contains(&host.as_str()) {
        return true;
    }
    const EMBED_DOMAINS: &[&str] = &[
        "fxtwitter.com",
        "fixupx.com",
        "twittpr.com",
        "vxtwitter.com",
        "fixvx.com",
        "xfixup.com",
        "pxtwitter.com",
        "xeezz.com",
        "twitterez.com",
    ];
    EMBED_DOMAINS
        .iter()
        .any(|d| host == *d || host.ends_with(&format!(".{d}")))
}

/// Decides what image format(s) to pre-fetch from a homeserver's
/// `/_matrix/client/v1/media/preview_url` response JSON, matching the exact
/// requests the link-preview card and its image viewer make.
pub(crate) fn preview_image_plan(url: &str, answer: &Value) -> Option<PreviewImagePlan> {
    let og_image = answer
        .get("og:image")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let mxc = OwnedMxcUri::from(og_image);
    if !mxc.is_valid() {
        return None;
    }
    let declared_size = positive_u64(answer.get("og:image:size"));
    let has_video = ["og:video", "og:video:url"]
        .into_iter()
        .filter_map(|k| answer.get(k).and_then(Value::as_str))
        .any(is_web_url);
    if has_video {
        return Some(PreviewImagePlan {
            mxc,
            thumbnail: Some(VIDEO_POSTER_THUMBNAIL),
            full: false,
            declared_size,
        });
    }
    let description = preview_text(
        answer,
        &["og:description", "twitter:description", "description"],
    );
    let title = preview_text(answer, &["og:title", "twitter:title", "title"]);
    let useful_title = title
        .as_deref()
        .is_some_and(|t| normalize_url_like(t) != normalize_url_like(url));
    let image_type = answer
        .get("og:image:type")
        .and_then(Value::as_str)
        .is_some_and(|t| t.starts_with("image/"));
    let is_image_only =
        description.is_none() && !useful_title && (image_type || is_image_extension_url(url));
    if is_image_only {
        Some(PreviewImagePlan {
            mxc,
            thumbnail: None,
            full: true,
            declared_size,
        })
    } else {
        Some(PreviewImagePlan {
            mxc,
            thumbnail: Some(CARD_THUMBNAIL),
            full: true,
            declared_size,
        })
    }
}

fn positive_u64(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(n) => n.as_u64().filter(|v| *v > 0),
        Value::String(s) => s.trim().parse::<u64>().ok().filter(|v| *v > 0),
        _ => None,
    }
}

fn is_web_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    let candidate = if trimmed.starts_with("//") {
        format!("https:{trimmed}")
    } else {
        trimmed.to_owned()
    };
    url::Url::parse(&candidate)
        .ok()
        .is_some_and(|u| matches!(u.scheme(), "http" | "https"))
}

fn preview_text(answer: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .filter_map(|k| answer.get(*k).and_then(Value::as_str))
        .map(str::trim)
        .find(|s| !s.is_empty() && !is_placeholder(s))
        .map(str::to_owned)
}

fn is_placeholder(value: &str) -> bool {
    if !value.contains('{') || !value.contains('}') {
        return false;
    }
    let mut outside = String::new();
    let mut in_brace = false;
    for ch in value.chars() {
        match ch {
            '{' => in_brace = true,
            '}' if in_brace => in_brace = false,
            _ if !in_brace => outside.push(ch),
            _ => {}
        }
    }
    outside.chars().all(|c| {
        c.is_whitespace()
            || matches!(
                c,
                '.' | ','
                    | '!'
                    | '?'
                    | '('
                    | ')'
                    | '['
                    | ']'
                    | '{'
                    | '}'
                    | '-'
                    | '_'
                    | '/'
                    | '\\'
                    | '|'
                    | ':'
                    | ';'
                    | '\''
                    | '"'
                    | '+'
                    | '='
                    | '*'
                    | '`'
                    | '~'
            )
    })
}

fn normalize_url_like(value: &str) -> String {
    let decoded = percent_encoding::percent_decode_str(value).decode_utf8_lossy();
    let lower = decoded.trim().to_ascii_lowercase();
    let without_scheme = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .unwrap_or(&lower);
    let without_www = without_scheme
        .strip_prefix("www.")
        .unwrap_or(without_scheme);
    without_www.trim_end_matches('/').to_owned()
}

fn is_image_extension_url(url: &str) -> bool {
    let path = url.split('?').next().unwrap_or(url);
    let lower = path.to_ascii_lowercase();
    [
        ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".avif", ".bmp",
    ]
    .iter()
    .any(|ext| lower.ends_with(ext))
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::events::room::message::{
        ImageMessageEventContent, ReplacementMetadata, RoomMessageEventContent,
    };
    use serde_json::json;

    use super::*;

    #[test]
    fn extracts_plain_urls_and_skips_matrix_to_twitter_and_reply_fallbacks() {
        let msg = RoomMessageEventContent::text_plain(
            "> <@alice:example.org> see https://quoted.example/old\n\nCheck https://example.org/post., https://matrix.to/#/#room:example.org and https://x.com/user/status/123 and https://example.org/post",
        );
        assert_eq!(urls_of_message(&msg), vec!["https://example.org/post"]);
    }

    /// A text is read once, however many URLs it holds.
    #[test]
    fn a_long_text_is_read_quickly() {
        assert_eq!(
            scan_http_urls("http (https://a.org)http://b.org"),
            ["https://a.org", "http://b.org"]
        );
        let text = "http://a.org/x ".repeat(50_000);
        let started = std::time::Instant::now();
        assert_eq!(scan_http_urls(&text).len(), 50_000);
        let took = started.elapsed();
        assert!(took < std::time::Duration::from_secs(5), "{took:?}");
    }

    #[test]
    fn skips_spoilered_links_in_formatted_body() {
        let mut msg = RoomMessageEventContent::text_html(
            "secret https://secret.example/a and public https://public.example/b",
            r#"secret <span data-mx-spoiler="plot"><a href="https://secret.example/a">https://secret.example/a</a></span> and public <a href="https://public.example/b">https://public.example/b</a>"#,
        );
        assert_eq!(urls_of_message(&msg), vec!["https://public.example/b"]);

        // Reply fallback containing a spoiler does not hide a link in the reply body.
        msg = RoomMessageEventContent::text_html(
            "> <@a:x> https://quoted.example/q\n\nhttps://reply.example/r",
            r#"<mx-reply><span data-mx-spoiler>https://quoted.example/q</span></mx-reply>https://reply.example/r"#,
        );
        assert_eq!(urls_of_message(&msg), vec!["https://reply.example/r"]);

        // Nested span inside a spoiler still hides links until the outer spoiler closes.
        msg = RoomMessageEventContent::text_html(
            "https://hidden.example/1 https://shown.example/2",
            r#"<span data-mx-spoiler><span>x</span> https://hidden.example/1</span> https://shown.example/2"#,
        );
        assert_eq!(urls_of_message(&msg), vec!["https://shown.example/2"]);
    }

    #[test]
    fn extracts_urls_from_captions_and_edits() {
        let mut image = ImageMessageEventContent::plain(
            "look at https://example.org/caption".to_owned(),
            "mxc://example.org/img".into(),
        );
        image.filename = Some("photo.png".to_owned());
        let msg = RoomMessageEventContent::new(MessageType::Image(image));
        assert_eq!(urls_of_message(&msg), vec!["https://example.org/caption"]);

        // No caption when filename equals body.
        let mut plain_img =
            ImageMessageEventContent::plain("photo.png".to_owned(), "mxc://example.org/img".into());
        plain_img.filename = Some("photo.png".to_owned());
        let msg = RoomMessageEventContent::new(MessageType::Image(plain_img));
        assert!(urls_of_message(&msg).is_empty());

        // Edit uses new_content.
        let replacement = RoomMessageEventContent::text_plain("https://edited.example/link")
            .make_replacement(ReplacementMetadata::new("$orig".try_into().unwrap(), None));
        assert_eq!(
            urls_of_message(&replacement),
            vec!["https://edited.example/link"]
        );

        // Unclosed spoiler fails closed.
        let unclosed = RoomMessageEventContent::text_html(
            "https://secret.example/unclosed",
            "<span data-mx-spoiler>https://secret.example/unclosed",
        );
        assert!(urls_of_message(&unclosed).is_empty());
    }

    #[test]
    fn plans_exact_card_image_sizes() {
        // Regular article card: 256x256 thumbnail + full file for viewer.
        let article = json!({
            "og:title": "An Article",
            "og:description": "Summary",
            "og:image": "mxc://example.org/thumb1",
            "og:image:type": "image/jpeg",
            "og:image:size": 45000
        });
        assert_eq!(
            preview_image_plan("https://example.org/article", &article),
            Some(PreviewImagePlan {
                mxc: "mxc://example.org/thumb1".into(),
                thumbnail: Some(CARD_THUMBNAIL),
                full: true,
                declared_size: Some(45000),
            })
        );

        // Direct image link / image-only preview: full file only.
        let image_only = json!({
            "og:image": "mxc://example.org/photo1",
            "og:image:type": "image/png",
            "og:image:width": 800,
            "og:image:height": 600
        });
        assert_eq!(
            preview_image_plan("https://example.org/photo.png", &image_only),
            Some(PreviewImagePlan {
                mxc: "mxc://example.org/photo1".into(),
                thumbnail: None,
                full: true,
                declared_size: None,
            })
        );

        // Video link preview: 1280x1280 still poster.
        let video = json!({
            "og:title": "Clip",
            "og:video": "https://cdn.example.org/clip.mp4",
            "og:image": "mxc://example.org/poster1"
        });
        assert_eq!(
            preview_image_plan("https://example.org/clip", &video),
            Some(PreviewImagePlan {
                mxc: "mxc://example.org/poster1".into(),
                thumbnail: Some(VIDEO_POSTER_THUMBNAIL),
                full: false,
                declared_size: None,
            })
        );

        // Non-mxc og:image is ignored.
        let external = json!({
            "og:title": "External",
            "og:image": "https://cdn.example.org/pic.jpg"
        });
        assert_eq!(
            preview_image_plan("https://example.org/ext", &external),
            None
        );
    }

    #[test]
    fn preview_key_buckets_by_utc_day() {
        let day1 = preview_day(1_700_000_000_000);
        assert_eq!(day1 % DAY_MS, 0);
        assert_eq!(
            preview_store_key("https://example.org/a", day1),
            preview_store_key("https://example.org/a", day1)
        );
        assert_ne!(
            preview_store_key("https://example.org/a", day1),
            preview_store_key("https://example.org/a", day1 + DAY_MS)
        );
        assert!(is_preview_url_path("/_matrix/client/v1/media/preview_url"));
        assert!(!is_preview_url_path(
            "/_matrix/client/v1/media/download/a/b"
        ));
    }
}
