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

use std::collections::HashMap;

use dirac_protocol::{
    notifications::KeywordMatch,
    timeline::{Mentions, MentionsParams},
};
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

const ENCRYPTED: &str = "m.room.encrypted";

/// The relation an event's content has: its type and the event it names.
fn relation(content: &Value) -> Option<(&str, &str)> {
    let relation = content.get("m.relates_to")?;
    Some((
        relation.get("rel_type")?.as_str()?,
        relation.get("event_id")?.as_str()?,
    ))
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
fn new_content<'a>(edit: &'a Value, sender: &str, target: &str) -> Option<&'a Value> {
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
    async fn bundled_edit(&self, room: &Room, event: &Value) -> Option<Value> {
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

        let mut by_id: HashMap<OwnedEventId, TimelineEvent> = page
            .into_iter()
            .filter_map(|(_, event)| Some((event.event_id()?.to_owned(), event)))
            .collect();
        let mut mentions = Vec::with_capacity(found.len());
        for (edit, edited, event_id) in found {
            let Some(event) = by_id.remove(&event_id) else {
                continue;
            };
            if let Some(item) = self.loose_item(&room, event, edit, edited).await {
                mentions.push(item);
            }
        }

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
