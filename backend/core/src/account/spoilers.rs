//! The hidden parts of a formatted message, found in its HTML as it is
//! written. A parser mends HTML while it reads it, and may end an element
//! before its sender does: a `span` in a paragraph ends where a list or
//! another paragraph starts. What is hidden goes by what the sender wrote.

const HIDES: &str = "data-mx-spoiler";

/// What stands for a hidden part of a message where nothing can uncover it.
pub(super) const SPOILER: &str = "Spoiler";

/// Takes the place of a hidden part in the HTML, until its text is read.
const MARK: char = '\u{F5B01}';

/// Elements whose content is not shown.
const UNSHOWN: &[&str] = &[
    "mx-reply", "noscript", "option", "script", "style", "textarea",
];

/// Elements in which tags are text.
const RAW: &[&str] = &["iframe", "noembed", "noframes", "title", "xmp"];

/// Elements without an end.
const VOID: &[&str] = &["area", "br", "col", "embed", "hr", "img", "input", "wbr"];

/// The HTML with a mark in place of each part it hides; `None` when it hides
/// nothing. A part that never ends hides all that follows.
pub(super) fn marked(html: &str) -> Option<String> {
    if !html.to_ascii_lowercase().contains(HIDES) {
        return None;
    }
    let html = html.replace(MARK, "");
    let mut shown = String::with_capacity(html.len());
    // The element that hides what is read, and how many of its name are open.
    let mut hidden: Option<(String, usize)> = None;
    // The element left out until its end, whatever tags are in it.
    let mut skipped: Option<String> = None;
    let mut rest = html.as_str();
    while let Some(at) = rest.find('<') {
        let shows = hidden.is_none() && skipped.is_none();
        if shows {
            shown.push_str(&rest[..at]);
        }
        rest = &rest[at..];
        let Some(tag) = Tag::read(rest) else {
            let length = other_length(rest);
            // A sign of its own is text; comments and the like are not.
            if shows && length == 1 {
                shown.push_str("&lt;");
            }
            rest = &rest[length..];
            continue;
        };
        let written = &rest[..tag.length];
        rest = &rest[tag.length..];
        if let Some(name) = &skipped {
            if tag.closes && *name == tag.name {
                skipped = None;
            }
            continue;
        }
        let name = tag.name.as_str();
        if !tag.closes && (UNSHOWN.contains(&name) || (hidden.is_some() && RAW.contains(&name))) {
            skipped = Some(tag.name);
            continue;
        }
        if let Some((hiding, open)) = &mut hidden {
            if hiding == name {
                if tag.closes {
                    *open -= 1;
                } else {
                    *open += 1;
                }
                if *open == 0 {
                    hidden = None;
                }
            }
            continue;
        }
        if tag.hides && !tag.closes {
            shown.push(MARK);
            if !VOID.contains(&name) {
                hidden = Some((tag.name, 1));
            }
            continue;
        }
        shown.push_str(written);
    }
    if hidden.is_none() && skipped.is_none() {
        shown.push_str(rest);
    }
    Some(shown)
}

/// The text of marked HTML with "Spoiler" for each mark. Marks side by side
/// are one hidden part, as when some of it is bold.
pub(super) fn named(text: &str) -> String {
    let mut named = String::with_capacity(text.len());
    let mut after_mark = false;
    for c in text.chars() {
        if c != MARK {
            named.push(c);
        } else if !after_mark {
            named.push_str(SPOILER);
        }
        after_mark = c == MARK;
    }
    named
}

/// How much a `<` that starts no tag takes: a comment, a declaration or an
/// end without a name all of it, anything else the sign alone.
fn other_length(html: &str) -> usize {
    let end = if html.starts_with("<!--") {
        "-->"
    } else if ["<!", "<?", "</"]
        .iter()
        .any(|start| html.starts_with(start))
    {
        ">"
    } else {
        return 1;
    };
    html.find(end).map_or(html.len(), |at| at + end.len())
}

struct Tag {
    name: String,
    closes: bool,
    hides: bool,
    length: usize,
}

impl Tag {
    /// The tag that `html` starts with, if it starts with one.
    fn read(html: &str) -> Option<Self> {
        let inner = html.strip_prefix('<')?;
        let closes = inner.starts_with('/');
        let inner = inner.strip_prefix('/').unwrap_or(inner);
        if !inner.starts_with(|first: char| first.is_ascii_alphabetic()) {
            return None;
        }
        let ends_name = |c: char| c.is_ascii_whitespace() || c == '/' || c == '>';
        let name_end = inner.find(ends_name).unwrap_or(inner.len());
        let name = inner[..name_end].to_ascii_lowercase();
        let mut rest = &inner[name_end..];
        let mut hides = false;
        loop {
            rest = rest.trim_start_matches(|c: char| c.is_ascii_whitespace() || c == '/');
            if rest.is_empty() || rest.starts_with('>') {
                break;
            }
            // A sign that stands first is a part of the name.
            let key_end = rest
                .char_indices()
                .skip(1)
                .find(|(_, c)| ends_name(*c) || *c == '=')
                .map_or(rest.len(), |(at, _)| at);
            hides |= rest[..key_end].eq_ignore_ascii_case(HIDES);
            rest = rest[key_end..].trim_ascii_start();
            if let Some(value) = rest.strip_prefix('=') {
                rest = after_value(value.trim_ascii_start());
            }
        }
        Some(Self {
            name,
            closes,
            hides,
            length: html.len() - rest.len() + usize::from(rest.starts_with('>')),
        })
    }
}

/// What follows the value of an attribute that `html` starts with.
fn after_value(html: &str) -> &str {
    for quote in ['"', '\''] {
        if let Some(value) = html.strip_prefix(quote) {
            return value.split_once(quote).map_or("", |(_, rest)| rest);
        }
    }
    let end = html.find(|c: char| c.is_ascii_whitespace() || c == '>');
    &html[end.unwrap_or(html.len())..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hidden_part_ends_where_it_was_written_to() {
        for (html, shown) in [
            ("no <b>spoiler</b>", None),
            ("a <span data-mx-spoiler>b</span> c", Some("a # c")),
            // Its attributes in any form.
            (
                "<SPAN\nclass=x DATA-MX-SPOILER = 'a > b'>c</SPAN >d",
                Some("#d"),
            ),
            (
                "<span title=\"data-mx-spoiler\">a</span>",
                Some("<span title=\"data-mx-spoiler\">a</span>"),
            ),
            ("<span/data-mx-spoiler=\"\">a</span>b", Some("#b")),
            // Others of its name in it, and more after it.
            (
                "<span data-mx-spoiler>a<span>b</span>c</span><span>d</span>",
                Some("#<span>d</span>"),
            ),
            // An end in a value, a comment or a text is none.
            (
                "<span data-mx-spoiler><i title='</span>'>a</i><!-- </span> --><!x </span>b\
                 <title></span></title>c</span>d",
                Some("#d"),
            ),
            // Any element, one without an end as well.
            ("<div data-mx-spoiler>a</div>b", Some("#b")),
            ("<img alt=a data-mx-spoiler>b", Some("#b")),
            // Never closed.
            ("a<span data-mx-spoiler>b<p>c</p>", Some("a#")),
            ("a<span data-mx-spoiler", Some("a#")),
            // Signs of their own.
            (
                "1 < 2 <3 <span data-mx-spoiler>a < b</span>",
                Some("1 &lt; 2 &lt;3 #"),
            ),
        ] {
            let expected = shown.map(|shown| shown.replace('#', &MARK.to_string()));
            assert_eq!(marked(html), expected, "{html}");
        }
    }
}
