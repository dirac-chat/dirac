//! `event.readers`: who has read an event, for the list a message's menu
//! opens. Read receipts sit on the latest event a user read, so whoever has
//! read an event has a receipt on it or on a later one. The receipts come
//! from the store, where the account's own public and private ones are kept
//! with everyone else's; sending an event counts as reading up to it.

use dirac_protocol::timeline::{Focus, ReadersParams};
use matrix_sdk::{
    deserialized_responses::TimelineEvent,
    ruma::{
        EventId, OwnedEventId, OwnedUserId,
        events::receipt::{ReceiptThread, ReceiptType},
    },
};
use serde::Deserialize;

use super::Active;
use crate::error::{Context, Result};

/// How far back the walk pages to reach an event the store holds.
const PAGES: usize = 20;
const PAGE: u16 = 100;

/// What the walk needs of an event.
#[derive(Deserialize)]
struct Peek {
    event_id: Option<OwnedEventId>,
    sender: Option<OwnedUserId>,
    #[serde(default)]
    content: PeekContent,
}

#[derive(Default, Deserialize)]
struct PeekContent {
    #[serde(rename = "m.relates_to")]
    relates_to: Option<PeekRelation>,
}

#[derive(Deserialize)]
struct PeekRelation {
    rel_type: Option<String>,
    event_id: Option<OwnedEventId>,
}

/// The thread an event replies in, if it is a thread reply.
fn thread_of(peek: &Peek) -> Option<&EventId> {
    let relation = peek.content.relates_to.as_ref()?;
    (relation.rel_type.as_deref() == Some("m.thread"))
        .then_some(relation.event_id.as_deref())
        .flatten()
}

/// The events to look at, newest first, as event ID and sender: those of the
/// room's own timeline (no thread replies), or of one thread (its root and
/// replies), from the newest down to the target. Without the target, all of
/// them.
fn walk(
    events: &[TimelineEvent],
    thread: Option<&EventId>,
    target: &EventId,
) -> Vec<(OwnedEventId, Option<OwnedUserId>)> {
    let mut walked = Vec::new();
    for event in events.iter().rev() {
        let Ok(peek) = event.raw().deserialize_as_unchecked::<Peek>() else {
            continue;
        };
        let Some(id) = peek.event_id.clone() else {
            continue;
        };
        let shown = match thread {
            Some(root) => id == root || thread_of(&peek) == Some(root),
            None => thread_of(&peek).is_none(),
        };
        if !shown {
            continue;
        }
        let reached = id == target;
        walked.push((id, peek.sender));
        if reached {
            break;
        }
    }
    walked
}

impl Active {
    pub(super) async fn event_readers(&self, params: ReadersParams) -> Result<Vec<String>> {
        let room = self.room(&params.room_id)?;
        let target = EventId::parse(&params.event_id)
            .map_err(|e| dirac_protocol::BackendError::bad_request(format!("event ID: {e}")))?;
        let thread = match &params.focus {
            Focus::Thread { root_id } => Some(EventId::parse(root_id).map_err(|e| {
                dirac_protocol::BackendError::bad_request(format!("thread root: {e}"))
            })?),
            _ => None,
        };
        let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
            return Ok(Vec::new());
        };
        let held = |e: matrix_sdk::event_cache::EventCacheError| {
            dirac_protocol::BackendError::internal(format!("reading the room's events: {e}"))
        };
        let mut events = cache.events().await.map_err(held)?;
        // Once no timeline shows the room, the cache keeps only its newest
        // events in memory. An event it has stored was loaded once: page
        // back to it, from the store first.
        let holds = |events: &[TimelineEvent]| {
            events
                .iter()
                .any(|event| event.event_id().is_some_and(|id| id == target))
        };
        if !holds(&events) && cache.find_event(&target).await.ok().flatten().is_some() {
            for _ in 0..PAGES {
                let outcome = cache
                    .pagination()
                    .run_backwards_once(PAGE)
                    .await
                    .map_err(held)?;
                events = cache.events().await.map_err(held)?;
                if outcome.reached_start || holds(&events) {
                    break;
                }
            }
        }
        // A thread's receipts are its own; an unthreaded receipt counts
        // everywhere.
        let receipt_threads = match &thread {
            Some(root) => [
                ReceiptThread::Thread(root.clone()),
                ReceiptThread::Unthreaded,
            ],
            None => [ReceiptThread::Main, ReceiptThread::Unthreaded],
        };
        let mut readers: Vec<String> = Vec::new();
        let mut add = |user: &str| {
            if !readers.iter().any(|known| known == user) {
                readers.push(user.to_owned());
            }
        };
        for (id, sender) in walk(&events, thread.as_deref(), &target) {
            if let Some(sender) = sender {
                add(sender.as_str());
            }
            for receipt_type in [ReceiptType::Read, ReceiptType::ReadPrivate] {
                for receipt_thread in &receipt_threads {
                    let receipts = room
                        .load_event_receipts(receipt_type.clone(), receipt_thread, &id)
                        .await
                        .context("loading read receipts")?;
                    for (user, _) in receipts {
                        add(user.as_str());
                    }
                }
            }
        }
        Ok(readers)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(id: &str, sender: &str, thread: Option<&str>) -> TimelineEvent {
        let mut content = serde_json::json!({ "msgtype": "m.text", "body": id });
        if let Some(root) = thread {
            content["m.relates_to"] =
                serde_json::json!({ "rel_type": "m.thread", "event_id": root });
        }
        TimelineEvent::from_plaintext(
            matrix_sdk::ruma::serde::Raw::new(&serde_json::json!({
                "type": "m.room.message",
                "event_id": id,
                "sender": sender,
                "origin_server_ts": 1,
                "content": content,
            }))
            .unwrap()
            .cast_unchecked(),
        )
    }

    fn ids(walked: &[(OwnedEventId, Option<OwnedUserId>)]) -> Vec<&str> {
        walked.iter().map(|(id, _)| id.as_str()).collect()
    }

    fn id(id: &str) -> OwnedEventId {
        EventId::parse(id).unwrap()
    }

    #[test]
    fn walks_from_the_newest_event_down_to_the_target() {
        let events = [
            event("$a", "@ada:example.org", None),
            event("$b", "@bea:example.org", None),
            event("$c", "@cy:example.org", None),
        ];
        let walked = walk(&events, None, &id("$b"));
        assert_eq!(ids(&walked), ["$c", "$b"]);
        assert_eq!(
            walked[0].1.as_deref().map(|u| u.as_str()),
            Some("@cy:example.org")
        );
    }

    #[test]
    fn an_event_not_held_walks_everything() {
        let events = [
            event("$a", "@ada:example.org", None),
            event("$b", "@bea:example.org", None),
        ];
        assert_eq!(ids(&walk(&events, None, &id("$gone"))), ["$b", "$a"]);
    }

    #[test]
    fn the_room_leaves_thread_replies_out_and_a_thread_has_only_its_own() {
        let events = [
            event("$root", "@ada:example.org", None),
            event("$main", "@bea:example.org", None),
            event("$reply", "@cy:example.org", Some("$root")),
            event("$elsewhere", "@dee:example.org", Some("$other")),
        ];
        assert_eq!(ids(&walk(&events, None, &id("$root"))), ["$main", "$root"]);
        assert_eq!(
            ids(&walk(&events, Some(&id("$root")), &id("$root"))),
            ["$reply", "$root"]
        );
    }
}
