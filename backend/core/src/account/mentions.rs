//! Recent mentions: a room's history looked through for the messages of
//! others that mention the user.
//!
//! A page comes straight from the homeserver (`/messages`, decrypted where
//! this device has the keys) and touches no timeline. The UI walks back
//! through the history page by page and keeps what was found.
//!
//! A message mentions the user as it reads now: with its latest edit, which
//! the homeserver bundles with it or which the same page holds. Its
//! `m.mentions` names the user, or, without `m.mentions`, it links to them.
//! On request the user's display name in the room and their user name
//! count as well, where the text has them as whole words. Edits are not
//! listed apart from what they edit.
//!
//! An edit or a deletion in the page whose message is older than the page is
//! applied to that message too: a message edited to mention the user is
//! listed, and one deleted or edited not to is reported gone, so that what an
//! earlier look found stays true.

use std::collections::{HashMap, HashSet};

use dirac_protocol::{
    notifications::KeywordMatch,
    timeline::{EventItem, Mentions, MentionsParams},
};
use futures_util::{StreamExt, future, stream};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    room::MessagesOptions,
    ruma::{OwnedEventId, UserId, serde::Raw},
};
use serde_json::Value;

use super::{Active, matching};
use crate::{
    error::{Context, Result},
    util::{clamp_u32, raw_value},
};

/// The most events a page asks the homeserver for.
const PAGE_LIMIT: u32 = 1000;

/// How many mentions are made into items at once.
const ITEMS_AT_ONCE: usize = 8;

const ENCRYPTED: &str = "m.room.encrypted";

/// The relation an event's content has: its type and the event it names.
fn relation(content: &Value) -> Option<(&str, &str)> {
    let relation = content.get("m.relates_to")?;
    Some((
        relation.get("rel_type")?.as_str()?,
        relation.get("event_id")?.as_str()?,
    ))
}

/// The event a redaction removes.
fn redacted_by(event: &Value) -> Option<&str> {
    if event["type"] != "m.room.redaction" {
        return None;
    }
    event["content"]["redacts"]
        .as_str()
        .or_else(|| event["redacts"].as_str())
}

/// Whether content mentions the user: by ID, or, among `names`, by a name
/// written as a whole word.
fn mentions_me(content: &Value, user_id: &UserId, names: &[String]) -> bool {
    if matching::mentions_user(content, user_id) {
        return true;
    }
    if names.is_empty() {
        return false;
    }
    let text = matching::text_of(content);
    names.iter().any(|name| {
        let name = matching::normalize(name);
        !name.is_empty() && matching::contains(&text, &name, KeywordMatch::WholeWord)
    })
}

/// What an edit makes a message say: its `m.new_content`, if the edit is
/// one, by the message's own sender.
pub(super) fn new_content<'a>(edit: &'a Value, sender: &str, target: &str) -> Option<&'a Value> {
    if edit["sender"].as_str() != Some(sender) {
        return None;
    }
    match relation(edit.get("content")?) {
        Some(("m.replace", edited)) if edited == target => edit.pointer("/content/m.new_content"),
        _ => None,
    }
}

impl Active {
    /// The latest edit the homeserver bundled with an event, readable.
    pub(super) async fn bundled_edit(&self, room: &Room, event: &Value) -> Option<Value> {
        let edit = event.pointer("/unsigned/m.relations/m.replace")?;
        if edit["type"] != ENCRYPTED {
            return Some(edit.clone());
        }
        let raw: Raw<Value> = Raw::new(edit).ok()?;
        let decrypted = room
            .decrypt_event(raw.cast_ref_unchecked(), None)
            .await
            .ok()?;
        raw_value(decrypted.raw()).filter(|edit| edit["type"] != ENCRYPTED)
    }

    pub(super) async fn mentions(&self, params: MentionsParams) -> Result<Mentions> {
        let room = self.room(&params.room_id)?;
        let mut options = MessagesOptions::backward();
        options.from = params.from;
        options.limit = params.limit.clamp(1, PAGE_LIMIT).into();
        let messages = room
            .messages(options)
            .await
            .context("loading the room's history")?;

        let names = if params.names {
            let mut names: Vec<String> =
                self.chases.matcher.name(&room).await.into_iter().collect();
            names.push(self.user_id.localpart().to_owned());
            names
        } else {
            Vec::new()
        };

        // The events of the page short of `until`, newest first.
        let mut page: Vec<(Value, TimelineEvent)> = Vec::new();
        let mut reached = false;
        let mut undecryptable = 0;
        let newest = messages
            .chunk
            .first()
            .and_then(|event| event.event_id())
            .map(ToString::to_string);
        for event in messages.chunk {
            if params.until.is_some()
                && event.event_id().map(|id| id.as_str()) == params.until.as_deref()
            {
                reached = true;
                break;
            }
            match raw_value(event.raw()) {
                Some(raw) => {
                    if raw["type"] == ENCRYPTED {
                        undecryptable += 1;
                    }
                    page.push((raw, event));
                }
                None => continue,
            }
        }
        // The room's first event: there is nothing before it, whatever the
        // homeserver says.
        let at_start = page.iter().any(|(raw, _)| raw["type"] == "m.room.create");
        let scanned = clamp_u32(page.len());
        let oldest_ts = page
            .iter()
            .filter_map(|(raw, _)| raw["origin_server_ts"].as_u64())
            .min();

        // Edits the page holds, by the event they edit: the newest one of
        // each, which comes first.
        let mut edits: HashMap<&str, &Value> = HashMap::new();
        for (raw, _) in &page {
            if let Some(content) = raw.get("content")
                && let Some(("m.replace", target)) = relation(content)
            {
                edits.entry(target).or_insert(raw);
            }
        }

        let in_page: HashSet<String> = page
            .iter()
            .filter_map(|(_, event)| event.event_id().map(|id| id.to_string()))
            .collect();
        let mut gone: Vec<String> = page
            .iter()
            .filter_map(|(raw, _)| redacted_by(raw))
            .filter(|target| !in_page.contains(*target))
            .map(str::to_owned)
            .collect();
        // Messages older than the page that one of its edits changes.
        let mut outside: Vec<(OwnedEventId, Value)> = Vec::new();
        for (target, edit) in &edits {
            if in_page.contains(*target) || gone.iter().any(|id| id == target) {
                continue;
            }
            let Ok(target_id) = OwnedEventId::try_from(*target) else {
                continue;
            };
            outside.push((target_id, (*edit).clone()));
        }

        let mut found: Vec<(Option<Value>, bool, OwnedEventId)> = Vec::new();
        for (raw, event) in &page {
            let Some(event_id) = event.event_id() else {
                continue;
            };
            let Some(sender) = raw["sender"].as_str() else {
                continue;
            };
            let event_type = raw["type"].as_str().unwrap_or_default();
            if sender == self.user_id.as_str() || !matching::notifying_type(event_type) {
                continue;
            }
            // Removed: nothing is left to mention anyone.
            let Some(content) = raw
                .get("content")
                .filter(|c| c.as_object().is_some_and(|c| !c.is_empty()))
            else {
                continue;
            };
            if matches!(
                relation(content),
                Some(("m.replace" | "m.annotation" | "m.reference", _))
            ) {
                continue;
            }
            let bundled = self.bundled_edit(&room, raw).await;
            let edit = bundled
                .as_ref()
                .and_then(|edit| new_content(edit, sender, event_id.as_str()))
                .or_else(|| {
                    edits
                        .get(event_id.as_str())
                        .and_then(|edit| new_content(edit, sender, event_id.as_str()))
                })
                .cloned();
            if mentions_me(edit.as_ref().unwrap_or(content), &self.user_id, &names) {
                let edited = edit.is_some();
                found.push((edit, edited, event_id.to_owned()));
            }
        }

        let mut loaded: Vec<(TimelineEvent, Value)> = Vec::new();
        for (target_id, edit) in outside {
            let Ok(event) = room.load_or_fetch_event(&target_id, None).await else {
                continue;
            };
            let Some(raw) = raw_value(event.raw()) else {
                continue;
            };
            let Some(sender) = raw["sender"].as_str() else {
                continue;
            };
            if sender == self.user_id.as_str()
                || !matching::notifying_type(raw["type"].as_str().unwrap_or_default())
            {
                continue;
            }
            if raw["content"].as_object().is_none_or(|c| c.is_empty()) {
                // Deleted since.
                gone.push(target_id.to_string());
                continue;
            }
            // The latest edit, which the homeserver may bundle with it, else
            // the one in the page.
            let bundled = self.bundled_edit(&room, &raw).await;
            let new = bundled
                .as_ref()
                .and_then(|edit| new_content(edit, sender, target_id.as_str()))
                .or_else(|| new_content(&edit, sender, target_id.as_str()))
                .cloned();
            let Some(new) = new else {
                continue;
            };
            if mentions_me(&new, &self.user_id, &names) {
                loaded.push((event, new));
            } else {
                gone.push(target_id.to_string());
            }
        }

        let mut by_id: HashMap<OwnedEventId, TimelineEvent> = page
            .into_iter()
            .filter_map(|(_, event)| Some((event.event_id()?.to_owned(), event)))
            .collect();
        let shown: Vec<_> = found
            .into_iter()
            .filter_map(|(edit, edited, event_id)| Some((by_id.remove(&event_id)?, edit, edited)))
            .chain(
                loaded
                    .into_iter()
                    .map(|(event, new)| (event, Some(new), true)),
            )
            .collect();
        // A sender's profile, and a reply's message when it is not cached,
        // may each be a request: a few at a time, in order.
        let mentions: Vec<EventItem> = stream::iter(shown)
            .map(|(event, edit, edited)| self.loose_item(&room, event, edit, edited))
            .buffered(ITEMS_AT_ONCE)
            .filter_map(future::ready)
            .collect()
            .await;

        Ok(Mentions {
            mentions,
            scanned,
            undecryptable,
            newest,
            oldest_ts,
            end: if reached || at_start || scanned == 0 {
                None
            } else {
                messages.end
            },
            reached,
            gone,
        })
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::user_id;
    use serde_json::json;

    use super::*;

    #[test]
    fn a_mention_is_by_id_or_by_a_name_on_request() {
        let me = user_id!("@ann:example.org");
        let pill = json!({
            "msgtype": "m.text",
            "body": "Ann: look",
            "format": "org.matrix.custom.html",
            "formatted_body": "<a href=\"https://matrix.to/#/@ann:example.org\">Ann</a>: look",
        });
        assert!(mentions_me(&pill, me, &[]));
        // `m.mentions` decides where an event has it.
        let listed = json!({ "body": "hello", "m.mentions": { "user_ids": ["@ann:example.org"] } });
        assert!(mentions_me(&listed, me, &[]));
        let unlisted = json!({ "body": "ann, hello", "m.mentions": {} });
        assert!(!mentions_me(&unlisted, me, &[]));

        let names = vec!["Annie Doe".to_owned(), "ann".to_owned()];
        assert!(mentions_me(&unlisted, me, &names));
        assert!(mentions_me(&json!({ "body": "ask annie doe" }), me, &names));
        // Whole words only.
        assert!(!mentions_me(
            &json!({ "body": "annual report" }),
            me,
            &names
        ));
        // Not in the quote of the message replied to.
        let quoted = json!({ "body": "> <@bob:example.org> ann said so\n\nright" });
        assert!(!mentions_me(&quoted, me, &names));
    }

    #[test]
    fn a_redaction_names_what_it_removes() {
        let new = json!({ "type": "m.room.redaction", "content": { "redacts": "$a" } });
        assert_eq!(redacted_by(&new), Some("$a"));
        let old = json!({ "type": "m.room.redaction", "redacts": "$b", "content": {} });
        assert_eq!(redacted_by(&old), Some("$b"));
        let message = json!({ "type": "m.room.message", "content": { "redacts": "$c" } });
        assert_eq!(redacted_by(&message), None);
    }

    #[test]
    fn only_an_edit_by_the_sender_of_its_target_counts() {
        let edit = json!({
            "sender": "@bob:example.org",
            "content": {
                "body": "* hi Ann",
                "m.new_content": { "body": "hi Ann" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": "$target" },
            },
        });
        assert_eq!(
            new_content(&edit, "@bob:example.org", "$target"),
            Some(&json!({ "body": "hi Ann" }))
        );
        assert_eq!(new_content(&edit, "@eve:example.org", "$target"), None);
        assert_eq!(new_content(&edit, "@bob:example.org", "$other"), None);
    }
}
