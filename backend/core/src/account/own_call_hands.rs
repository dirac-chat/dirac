//! Raised hands and reactions in a call this device is in by itself
//! (`own_call`), as other clients send them: a raised hand is an `m.reaction`
//! to the membership of whoever raises it, taken back when it goes down; a
//! reaction is an event of its own that refers to that membership.

use std::collections::HashMap;

use serde_json::{Value, json};

pub(super) const REACTION: &str = "m.reaction";
pub(super) const CALL_REACTION: &str = "io.element.call.reaction";
pub(super) const REDACTION: &str = "m.room.redaction";

const HAND: &str = "\u{1F590}\u{FE0F}";
/// The longest thing that is shown as a reaction: an emoji of several parts.
const EMOJI_CHARS: usize = 16;

struct Hand {
    sender: String,
    membership: String,
    since: u64,
}

/// A reaction, by the membership of whoever sent it.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct Reaction {
    pub(super) sender: String,
    pub(super) membership: String,
    pub(super) emoji: String,
}

/// What the room's events said of hands.
#[derive(Default)]
pub(super) struct Hands {
    /// By the event that raised it.
    raised: HashMap<String, Hand>,
}

impl Hands {
    /// Takes in an event of the room; what it is a reaction with, if it is one.
    pub(super) fn heard(&mut self, event: &Value) -> Option<Reaction> {
        let text = |at: &str| event.pointer(at).and_then(Value::as_str);
        match text("/type")? {
            REACTION if text("/content/m.relates_to/key") == Some(HAND) => {
                self.raised.insert(
                    text("/event_id")?.to_owned(),
                    Hand {
                        sender: text("/sender")?.to_owned(),
                        membership: text("/content/m.relates_to/event_id")?.to_owned(),
                        since: event.get("origin_server_ts").and_then(Value::as_u64)?,
                    },
                );
                None
            }
            REDACTION => {
                let gone = text("/redacts").or_else(|| text("/content/redacts"))?;
                self.raised.remove(gone);
                None
            }
            CALL_REACTION => {
                let emoji = text("/content/emoji")?;
                (!emoji.is_empty() && emoji.chars().count() <= EMOJI_CHARS).then_some(Reaction {
                    sender: text("/sender")?.to_owned(),
                    membership: text("/content/m.relates_to/event_id")?.to_owned(),
                    emoji: emoji.to_owned(),
                })
            }
            _ => None,
        }
    }

    /// Since when `user` has had a hand up in the stay in the call that
    /// `membership` is of. Somebody else's reaction to it is no hand of theirs.
    pub(super) fn since(&self, user: &str, membership: &str) -> Option<u64> {
        (self.raised.values())
            .filter(|hand| hand.sender == user && hand.membership == membership)
            .map(|hand| hand.since)
            .min()
    }
}

pub(super) fn raise(membership: &str) -> Value {
    json!({ "type": REACTION, "content": { "m.relates_to": {
        "rel_type": "m.annotation", "event_id": membership, "key": HAND,
    } } })
}

pub(super) fn lower(event: &str) -> Value {
    json!({ "type": REDACTION, "content": { "redacts": event } })
}

pub(super) fn react(membership: &str, emoji: &str, name: &str) -> Value {
    json!({ "type": CALL_REACTION, "content": {
        "emoji": emoji, "name": name,
        "m.relates_to": { "rel_type": "m.reference", "event_id": membership },
    } })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sent(mut event: Value, id: &str, sender: &str) -> Value {
        event["event_id"] = id.into();
        event["sender"] = sender.into();
        event["origin_server_ts"] = 5.into();
        event
    }

    #[test]
    fn a_hand_is_up_until_it_is_taken_back() {
        let mut hands = Hands::default();
        hands.heard(&sent(raise("$in"), "$hand", "@a:x"));
        assert_eq!(hands.since("@a:x", "$in"), Some(5));
        // Nobody raises somebody else's, and a new stay begins without one.
        assert_eq!(hands.since("@b:x", "$in"), None);
        assert_eq!(hands.since("@a:x", "$again"), None);
        hands.heard(&sent(lower("$hand"), "$down", "@a:x"));
        assert_eq!(hands.since("@a:x", "$in"), None);
    }

    #[test]
    fn another_reaction_to_a_membership_is_no_hand() {
        let mut hands = Hands::default();
        let mut thumb = sent(raise("$in"), "$thumb", "@a:x");
        thumb["content"]["m.relates_to"]["key"] = "👍".into();
        assert_eq!(hands.heard(&thumb), None);
        assert_eq!(hands.since("@a:x", "$in"), None);
    }

    #[test]
    fn a_reaction_is_an_emoji_and_not_a_text() {
        let mut hands = Hands::default();
        let of = |emoji| sent(react("$in", emoji, "x"), "$r", "@a:x");
        let heard = hands.heard(&of("👩‍👩‍👧‍👦")).unwrap();
        assert_eq!(
            (heard.membership.as_str(), heard.emoji.as_str()),
            ("$in", "👩‍👩‍👧‍👦")
        );
        assert_eq!(hands.heard(&of("")), None);
        assert_eq!(hands.heard(&of("a long text in place of an emoji")), None);
    }
}
