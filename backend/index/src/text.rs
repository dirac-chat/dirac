//! How text becomes words for the full-text index, and how what the user
//! typed becomes a query over them.
//!
//! SQLite's `unicode61` tokenizer splits text at spaces and punctuation and,
//! with `remove_diacritics 2`, finds "café" for "cafe" and the other way
//! round. Before it sees the text, this module:
//!
//! - puts it in Unicode's composed form and in lower case, so that case
//!   never matters, whatever the script;
//! - makes every character of a script written without spaces between its
//!   words (Chinese, Japanese, Korean, Thai, Lao, Khmer, Myanmar...) a word
//!   of its own, combining marks staying with their character. A query for
//!   a run of such characters asks for them in a row, so that a word is
//!   found inside a sentence without knowing where its words begin;
//! - sets symbols outside ASCII (emoji) apart, so that one never glues two
//!   words together.
//!
//! Each word the user typed must be in the message: as a whole word, or for
//! a word with punctuation inside or with spaceless characters, as a phrase
//! of its parts.

use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

/// The FTS5 table's tokenizer: the text it gets went through [`normalize`].
pub const TOKENIZER: &str = "unicode61 remove_diacritics 2";

/// Whether a character belongs to a script that does not separate its words
/// with spaces, or whose words are best matched by their parts.
pub fn spaceless(c: char) -> bool {
    matches!(c as u32,
        // Thai, Lao
        0x0E00..=0x0EFF
        // Myanmar
        | 0x1000..=0x109F
        // Hangul Jamo
        | 0x1100..=0x11FF
        // Khmer, Khmer Symbols
        | 0x1780..=0x17FF | 0x19E0..=0x19FF
        // CJK Radicals, Kangxi, Ideographic Description, CJK Symbols and
        // Punctuation, Hiragana, Katakana, Bopomofo, Hangul Compatibility
        // Jamo, Kanbun, Bopomofo Extended, CJK Strokes, Katakana Phonetic
        // Extensions, Enclosed CJK, CJK Compatibility, CJK Extension A
        | 0x2E80..=0x4DBF
        // CJK Unified Ideographs, Yi
        | 0x4E00..=0xA4CF
        // Myanmar Extended-B, Myanmar Extended-A
        | 0xA9E0..=0xA9FF | 0xAA60..=0xAA7F
        // Hangul Jamo Extended-A, Hangul Syllables, Jamo Extended-B
        | 0xA960..=0xA97F | 0xAC00..=0xD7FF
        // CJK Compatibility Ideographs
        | 0xF900..=0xFAFF
        // Halfwidth Katakana and Hangul
        | 0xFF66..=0xFFDC
        // Kana Supplement and Extended, Small Kana
        | 0x1AFF0..=0x1B16F
        // CJK Extensions B and later, Compatibility Supplement
        | 0x20000..=0x3FFFF
    )
}

/// A character outside ASCII that is no letter, digit or mark: an emoji, a
/// symbol, punctuation of another script.
fn symbol(c: char) -> bool {
    !c.is_ascii() && !c.is_alphanumeric() && !is_combining_mark(c) && !c.is_whitespace()
}

/// The text as the index takes it, words separated by single spaces.
pub fn normalize(text: &str) -> String {
    // Lower case can make a sequence that composes further (Greek). A
    // final sigma is a sigma: upper case has only the one.
    let lower: String = text
        .nfc()
        .flat_map(char::to_lowercase)
        .map(|c| if c == 'ς' { 'σ' } else { c })
        .nfc()
        .collect();
    let mut out = String::with_capacity(lower.len() + 8);
    // Whether the last character put out began or continues a spaceless
    // word, which a following combining mark stays with.
    let mut in_spaceless = false;
    for c in lower.chars() {
        if is_combining_mark(c) {
            out.push(c);
            continue;
        }
        if spaceless(c) || symbol(c) {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            out.push(c);
            in_spaceless = true;
            continue;
        }
        if c.is_whitespace() {
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            in_spaceless = false;
            continue;
        }
        if in_spaceless {
            out.push(' ');
            in_spaceless = false;
        }
        out.push(c);
    }
    let trimmed = out.trim_end().len();
    out.truncate(trimmed);
    out
}

/// Whether the tokenizer finds a word in normalized text: a letter, digit or
/// combining mark outside ASCII, or an ASCII letter or digit.
fn has_word(text: &str) -> bool {
    text.chars().any(|c| {
        if c.is_ascii() {
            c.is_ascii_alphanumeric()
        } else {
            !c.is_whitespace() && !symbol(c)
        }
    })
}

/// The FTS5 query for what the user typed: every word, each a phrase of its
/// parts. `None` when nothing typed is a word the index can hold (only
/// punctuation, say): such a search finds nothing.
pub fn query(terms: &str) -> Option<String> {
    let phrases: Vec<String> = terms
        .split_whitespace()
        .map(normalize)
        .filter(|word| has_word(word))
        .map(|word| format!("\"{}\"", word.replace('"', "\"\"")))
        .collect();
    if phrases.is_empty() {
        None
    } else {
        Some(phrases.join(" "))
    }
}

/// Whether a character belongs to a script that writes vowels as signs beside
/// the consonants: the scripts of South and Southeast Asia, Tibetan. The
/// tokenizer takes most of their signs for the space between two words, so
/// that the word index tells "का" from neither "की" nor "क".
fn signs_vowels(c: char) -> bool {
    matches!(c as u32,
        // Devanagari to Sinhala, Thai, Lao, Tibetan, Myanmar
        0x0900..=0x109F
        // Philippine scripts, Khmer
        | 0x1700..=0x17FF
        // Buginese, Tai Tham, Balinese to Vedic extensions
        | 0x1A00..=0x1CFF
        // Syloti Nagri; Saurashtra to Meetei Mayek
        | 0xA800..=0xA82F | 0xA880..=0xABFF
        // Brahmi and the scripts after it
        | 0x11000..=0x11FFF
    )
}

/// Whether a combining mark of such a script is a vowel sign (or a consonant
/// written as a sign). The other marks tell no words apart here, being left
/// out, added or mistyped too often: a nasal sound or a breath after the
/// vowel, a tone, a silent letter, a missing vowel, the dot below.
fn vowel_sign(c: char) -> bool {
    let at = c as u32;
    c.is_alphabetic()
        && !matches!(at,
            // The nasal signs and visarga of Devanagari to Sinhala, whose
            // blocks have them at the same places; tippi and addak
            0x0900..=0x0DFF if at & 0x7F <= 3 || matches!(at, 0x0A70 | 0x0A71))
        // Thai, Tibetan, Myanmar, Khmer
        && !matches!(at, 0x0E3A | 0x0E4D | 0x0F7E | 0x0F7F | 0x1036 | 0x1038 | 0x17C6 | 0x17C7)
}

/// The text by which words in such scripts are held against each other: each
/// letter with its vowel signs, in one order however they were typed, and
/// nothing else. What stands between two letters (punctuation, characters
/// that are not seen, other scripts) says nothing: the word index has looked
/// at that already, and takes it for the space between two words.
fn compared(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut signs: Vec<char> = Vec::new();
    for c in text.chars().filter(|&c| signs_vowels(c)).nfc() {
        if !is_combining_mark(c) {
            if c.is_alphanumeric() {
                signs.sort_unstable();
                signs.dedup();
                out.extend(signs.drain(..));
                out.push(c);
            }
        } else if vowel_sign(c) && !out.is_empty() {
            match c {
                // One Khmer sign looks the same as two typed after another.
                '\u{17BE}' => signs.extend(['\u{17C1}', '\u{17B8}']),
                '\u{17C4}' => signs.extend(['\u{17C1}', '\u{17B6}']),
                // Written for each other: the open o of foreign words in
                // Hindi and Gujarati, the long i and u of Bengali.
                '\u{0949}' => signs.push('\u{093E}'),
                '\u{0AC9}' => signs.push('\u{0ACB}'),
                '\u{09C0}' => signs.push('\u{09BF}'),
                '\u{09C2}' => signs.push('\u{09C1}'),
                c => signs.push(c),
            }
        }
    }
    signs.sort_unstable();
    signs.dedup();
    out.extend(signs);
    out
}

/// What a message must say of the user's words with their vowel signs
/// ([`says_marked`]), which [`query`] asks nothing of.
pub fn marked_runs(terms: &str) -> Vec<String> {
    let mut runs: Vec<String> = terms
        .split_whitespace()
        .map(compared)
        .filter(|run| run.chars().any(is_combining_mark))
        .collect();
    runs.sort();
    runs.dedup();
    runs
}

/// Whether `text` says `run`, one of [`marked_runs`].
pub fn says_marked(text: &str, run: &str) -> bool {
    compared(text).contains(run)
}

/// Whether the user typed any word at all (as opposed to nothing).
pub fn has_terms(terms: &str) -> bool {
    !terms.trim().is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn case_and_composition_are_evened_out() {
        assert_eq!(normalize("Hello WORLD"), "hello world");
        // A decomposed é becomes the composed one.
        assert_eq!(normalize("Cafe\u{301}"), "caf\u{e9}");
        assert_eq!(normalize("ΣΊΣΥΦΟΣ"), normalize("σίσυφος"));
        assert_eq!(normalize("  a \n\t b  "), "a b");
    }

    #[test]
    fn spaceless_scripts_are_split_into_characters() {
        assert_eq!(normalize("東京都に行く"), "東 京 都 に 行 く");
        assert_eq!(normalize("hello世界again"), "hello 世 界 again");
        assert_eq!(normalize("학교에서"), "학 교 에 서");
        // Thai: the marks stay with their consonants.
        assert_eq!(normalize("สวัสดี"), "ส วั ส ดี");
    }

    #[test]
    fn symbols_stand_apart() {
        assert_eq!(normalize("go🚀now"), "go 🚀 now");
        assert_eq!(normalize("a—b"), "a — b");
    }

    #[test]
    fn only_words_with_vowel_signs_are_looked_at_again() {
        assert!(marked_runs("cafe\u{301} привет 東京 한국 שָׁלוֹם שلام کتاب").is_empty());
        assert!(marked_runs("कल ห").is_empty(), "no sign in them");
        assert_eq!(marked_runs("का,की का x"), ["का", "काकी"]);
        assert!(marked_runs("ไม่ ์").is_empty(), "a tone, and a sign alone");
        assert!(says_marked("एक चीज", &marked_runs("चीज़")[0]));
        assert!(says_marked("एक चीज़", &marked_runs("चीज़")[0]));
        assert!(!says_marked("एक चाज", &marked_runs("चीज़")[0]));
    }

    #[test]
    fn every_word_is_a_phrase() {
        assert_eq!(query("Hello world").unwrap(), "\"hello\" \"world\"");
        assert_eq!(query("東京").unwrap(), "\"東 京\"");
        assert_eq!(query("don't").unwrap(), "\"don't\"");
        assert_eq!(query("say \"hi\"").unwrap(), "\"say\" \"\"\"hi\"\"\"");
        assert_eq!(query("AND OR NOT").unwrap(), "\"and\" \"or\" \"not\"");
        assert_eq!(query("  ...  ??? "), None);
        assert_eq!(query(""), None);
        assert!(query("🚀").is_none());
    }
}
