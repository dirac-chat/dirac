//! Which timeline of a room an event lives in: the room's own, a thread's,
//! or neither. A thread reply lives in its thread. A relation (an edit, a
//! reaction, a reference) and a redaction live where the event they relate
//! to lives, as far as that event is known. A relation whose event is not
//! known lives in a thread when it relates to a known thread's root, and in
//! no timeline otherwise, since nothing says where it belongs. Everything
//! else, a reply quoting a thread reply included, lives in the room's own
//! timeline. Marking a room read goes by this, so that a reaction to a
//! thread reply is not taken for the room's latest event.

use std::collections::{HashMap, HashSet};

use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::OwnedEventId};
use serde::Deserialize;

/// Where an event lives.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Lives {
    /// In the room's own timeline.
    Main,
    /// In the thread with this root.
    Thread(OwnedEventId),
    /// In no timeline known here.
    Nowhere,
}

/// What placing an event needs to know of it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Links {
    /// The root of the thread it replies in.
    pub thread: Option<OwnedEventId>,
    /// The event it relates to by a relation other than a thread, or the
    /// event it redacts.
    pub parent: Option<OwnedEventId>,
    /// It is a redaction: one whose event is not known lives in the room's
    /// own timeline, as any other event that is not a relation.
    pub redaction: bool,
}

#[derive(Deserialize)]
struct Shape {
    #[serde(rename = "type", default)]
    kind: String,
    #[serde(default)]
    redacts: Option<String>,
    #[serde(default)]
    content: ShapeContent,
}

#[derive(Default, Deserialize)]
struct ShapeContent {
    #[serde(rename = "m.relates_to", default)]
    relates_to: Option<ShapeRelation>,
    #[serde(default)]
    redacts: Option<String>,
}

#[derive(Deserialize)]
struct ShapeRelation {
    #[serde(default)]
    rel_type: Option<String>,
    #[serde(default)]
    event_id: Option<String>,
}

impl Links {
    /// From an event's type and content, as a room holds or sends it. The
    /// relation of an encrypted event is in the clear.
    pub(crate) fn of_content(kind: &str, content: &serde_json::Value) -> Self {
        Self::of_json(&serde_json::json!({ "type": kind, "content": content }))
    }

    /// From an event as the room's event cache holds it.
    pub(crate) fn of_event(event: &TimelineEvent) -> Self {
        event
            .raw()
            .deserialize_as_unchecked::<serde_json::Value>()
            .map(|json| Self::of_json(&json))
            .unwrap_or(Self {
                thread: None,
                parent: None,
                redaction: false,
            })
    }

    fn of_json(json: &serde_json::Value) -> Self {
        let Ok(shape) = Shape::deserialize(json) else {
            return Self {
                thread: None,
                parent: None,
                redaction: false,
            };
        };
        let id = |id: Option<&str>| id.and_then(|id| OwnedEventId::try_from(id).ok());
        let relation = shape.content.relates_to.as_ref();
        let rel_type = relation.and_then(|r| r.rel_type.as_deref());
        let target = id(relation.and_then(|r| r.event_id.as_deref()));
        if shape.kind == "m.room.redaction" {
            return Self {
                thread: None,
                parent: id(shape
                    .content
                    .redacts
                    .as_deref()
                    .or(shape.redacts.as_deref())),
                redaction: true,
            };
        }
        match rel_type {
            Some("m.thread") => Self {
                thread: target,
                parent: None,
                redaction: false,
            },
            Some(_) => Self {
                thread: None,
                parent: target,
                redaction: false,
            },
            None => Self {
                thread: None,
                parent: None,
                redaction: false,
            },
        }
    }
}

/// How many relations are followed from one event, at most: a redaction of a
/// reaction to an edit of a thread reply takes three.
pub(crate) const MOST_LINKS: usize = 16;

/// Places events among those known here: `known` maps each event held to
/// what links it. Relations are followed to the event they relate to, a
/// chain of them included, up to [`MOST_LINKS`]; a longer one places
/// nothing, nor does a loop, which a homeserver should never serve.
pub(crate) struct Placer<'a> {
    known: &'a HashMap<OwnedEventId, Links>,
    roots: HashSet<OwnedEventId>,
}

impl<'a> Placer<'a> {
    pub(crate) fn new(known: &'a HashMap<OwnedEventId, Links>) -> Self {
        let roots = known
            .values()
            .filter_map(|links| links.thread.clone())
            .collect();
        Self { known, roots }
    }

    /// Where an event with these links lives.
    pub(crate) fn place(&self, links: &Links) -> Lives {
        let mut links = links;
        let mut seen: HashSet<&OwnedEventId> = HashSet::new();
        loop {
            if let Some(root) = &links.thread {
                return Lives::Thread(root.clone());
            }
            let Some(parent) = &links.parent else {
                return Lives::Main;
            };
            match self.known.get(parent) {
                Some(next) => {
                    if seen.len() >= MOST_LINKS || !seen.insert(parent) {
                        return Lives::Nowhere;
                    }
                    links = next;
                }
                // A redaction of something not known is no relation.
                None if links.redaction => return Lives::Main,
                // A relation to a thread's root lives where the root does,
                // in the room's own timeline.
                None if self.roots.contains(parent) => return Lives::Main,
                None => return Lives::Nowhere,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::owned_event_id;
    use serde_json::json;

    use super::*;

    fn known(events: &[(&str, serde_json::Value)]) -> HashMap<OwnedEventId, Links> {
        events
            .iter()
            .map(|(id, json)| (OwnedEventId::try_from(*id).unwrap(), Links::of_json(json)))
            .collect()
    }

    fn message() -> serde_json::Value {
        json!({ "type": "m.room.message", "content": { "body": "hi" } })
    }

    fn reply_in(root: &str) -> serde_json::Value {
        json!({ "type": "m.room.message", "content": {
            "body": "in thread",
            "m.relates_to": { "rel_type": "m.thread", "event_id": root },
        } })
    }

    fn reaction_to(target: &str) -> serde_json::Value {
        json!({ "type": "m.reaction", "content": {
            "m.relates_to": { "rel_type": "m.annotation", "event_id": target, "key": "x" },
        } })
    }

    #[test]
    fn relations_live_where_their_event_does() {
        let known = known(&[
            ("$root", message()),
            ("$reply", reply_in("$root")),
            ("$reaction", reaction_to("$reply")),
            (
                "$edit",
                json!({ "type": "m.room.message", "content": {
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$reply" },
                } }),
            ),
            ("$on_reaction", reaction_to("$reaction")),
            ("$on_root", reaction_to("$root")),
            (
                "$redaction",
                json!({ "type": "m.room.redaction", "redacts": "$reply", "content": {} }),
            ),
            (
                "$redaction11",
                json!({ "type": "m.room.redaction", "content": { "redacts": "$reply" } }),
            ),
            (
                "$quote",
                json!({ "type": "m.room.message", "content": {
                    "m.relates_to": { "m.in_reply_to": { "event_id": "$reply" } },
                } }),
            ),
        ]);
        let placer = Placer::new(&known);
        let at = |id: &str| placer.place(&known[&OwnedEventId::try_from(id).unwrap()]);
        let thread = Lives::Thread(owned_event_id!("$root"));
        assert_eq!(at("$root"), Lives::Main);
        assert_eq!(at("$reply"), thread);
        assert_eq!(at("$reaction"), thread);
        assert_eq!(at("$edit"), thread);
        assert_eq!(at("$on_reaction"), thread);
        assert_eq!(at("$on_root"), Lives::Main);
        assert_eq!(at("$redaction"), thread);
        assert_eq!(at("$redaction11"), thread);
        assert_eq!(at("$quote"), Lives::Main);
    }

    #[test]
    fn a_relation_to_an_unknown_event_lives_nowhere() {
        let known = known(&[
            ("$reply", reply_in("$root")),
            ("$lost", reaction_to("$gone")),
            ("$on_root", reaction_to("$root")),
            (
                "$redaction",
                json!({ "type": "m.room.redaction", "redacts": "$gone", "content": {} }),
            ),
            ("$a", reaction_to("$b")),
            ("$b", reaction_to("$a")),
        ]);
        let placer = Placer::new(&known);
        let at = |id: &str| placer.place(&known[&OwnedEventId::try_from(id).unwrap()]);
        assert_eq!(at("$lost"), Lives::Nowhere);
        // The root is not held, but a thread of it is.
        assert_eq!(at("$on_root"), Lives::Main);
        assert_eq!(at("$redaction"), Lives::Main);
        assert_eq!(at("$a"), Lives::Nowhere);
    }

    #[test]
    fn relations_are_followed_so_far_and_no_further() {
        let chain: Vec<(String, serde_json::Value)> = (0..100)
            .map(|n| match n {
                0 => ("$0".to_owned(), message()),
                n => (format!("${n}"), reaction_to(&format!("${}", n - 1))),
            })
            .collect();
        let chain: Vec<_> = (chain.iter())
            .map(|(id, json)| (id.as_str(), json.clone()))
            .collect();
        let known = known(&chain);
        let placer = Placer::new(&known);
        let at = |id: &str| placer.place(&known[&OwnedEventId::try_from(id).unwrap()]);
        assert_eq!(at("$3"), Lives::Main);
        assert_eq!(at("$16"), Lives::Main);
        assert_eq!(at("$17"), Lives::Nowhere);
        assert_eq!(at("$99"), Lives::Nowhere);
    }

    #[test]
    fn content_sent_from_here_is_placed_too() {
        let known = known(&[("$root", message()), ("$reply", reply_in("$root"))]);
        let placer = Placer::new(&known);
        let content = |json: serde_json::Value| Links::of_content("m.reaction", &json["content"]);
        assert_eq!(
            placer.place(&content(reaction_to("$reply"))),
            Lives::Thread(owned_event_id!("$root"))
        );
        assert_eq!(
            placer.place(&Links::of_content(
                "m.room.message",
                &reply_in("$root")["content"]
            )),
            Lives::Thread(owned_event_id!("$root"))
        );
        assert_eq!(placer.place(&content(message())), Lives::Main);
    }
}
