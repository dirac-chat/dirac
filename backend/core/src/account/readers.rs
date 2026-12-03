//! The `readers` stream: who has read an event, for the list a message's menu
//! opens. Read receipts sit on the latest event a user read, so whoever has
//! read an event has a receipt on it or on a later one, and sending an event
//! counts as reading up to it.
//!
//! The list comes from the timeline the event belongs to, as the app holds it
//! already: the room's live timeline, or a thread's own. Each item carries the
//! receipts the timeline placed on it (everyone's but the account's own, whose
//! place the timeline tells apart), so nothing is read from the store or asked
//! of the homeserver. An event the timeline does not hold, such as one far
//! back that a link opened, counts everyone in the timeline, who have all read
//! past it.
//!
//! The room's timeline leaves thread replies out, and with them a receipt
//! that names no thread but sits on a reply (Continuwuity drops the thread of
//! every receipt, and some clients send none). As before the move to the new
//! engine, such a receipt counts in the room by time: the replies the room's
//! cache holds that are no older than the event are looked up for theirs.

use std::time::Duration;

use dirac_protocol::timeline::{Focus, ReadersParams};
use futures_util::{FutureExt, StreamExt, stream};
use matrix_sdk::{
    Room,
    deserialized_responses::TimelineEvent,
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedUserId, UserId,
        events::receipt::{ReceiptThread, ReceiptType, SyncReceiptEvent},
    },
    sleep::sleep,
};
use matrix_sdk_ui::timeline::TimelineItem;
use serde::Deserialize;

use super::Active;
use crate::{conn::Emitter, error::Result, util::boxed};

/// How many of a timeline's newest events the walk looks at, at most.
const LIMIT: usize = 10_000;
/// How long changes to the timeline gather before the list is worked out
/// again, so that a burst of them costs one walk.
const SETTLE: Duration = Duration::from_millis(250);

/// What the walk needs of one event of the timeline.
struct Seen<'a> {
    event_id: Option<&'a EventId>,
    sender: &'a UserId,
    timestamp: MilliSecondsSinceUnixEpoch,
    receipts: Vec<(&'a UserId, &'a ReceiptThread)>,
}

/// The events of a timeline's items (oldest first), newest first.
fn seen<'a>(
    items: impl DoubleEndedIterator<Item = &'a std::sync::Arc<TimelineItem>>,
) -> impl Iterator<Item = Seen<'a>> {
    items.rev().filter_map(|item| {
        let event = item.as_event()?;
        Some(Seen {
            event_id: event.event_id(),
            sender: event.sender(),
            timestamp: event.timestamp(),
            receipts: event
                .read_receipts()
                .iter()
                .map(|(user, receipt)| (&**user, &receipt.thread))
                .collect(),
        })
    })
}

/// Whether a receipt counts in the room (`thread` is `None`) or in one
/// thread. As before the move to the new engine, a receipt that names no
/// thread counts in the room.
fn counts(receipt: &ReceiptThread, thread: Option<&EventId>) -> bool {
    match (receipt, thread) {
        (ReceiptThread::Main | ReceiptThread::Unthreaded, None) => true,
        (ReceiptThread::Thread(root), Some(thread)) => root == thread,
        _ => false,
    }
}

/// Everyone who has read the target or anything after it: the senders and
/// the receipts of the events from the newest down to the target, and the
/// account if its own receipt is among them. Without the target, everyone in
/// the events walked. Never more than `limit` events.
fn collect<'a>(
    newest_first: impl Iterator<Item = Seen<'a>>,
    target: &EventId,
    thread: Option<&EventId>,
    own: &'a UserId,
    own_at: Option<&EventId>,
    limit: usize,
) -> Vec<String> {
    let mut readers: Vec<&UserId> = Vec::new();
    let mut add = |user: &'a UserId| {
        if !readers.contains(&user) {
            readers.push(user);
        }
    };
    for seen in newest_first.take(limit) {
        add(seen.sender);
        for (user, receipt) in seen.receipts {
            if counts(receipt, thread) {
                add(user);
            }
        }
        if own_at.is_some() && seen.event_id == own_at {
            add(own);
        }
        if seen.event_id == Some(target) {
            break;
        }
    }
    readers.into_iter().map(|user| user.to_string()).collect()
}

/// From when on a thread reply counts in the room: the target's time, or
/// without the target, the time of the oldest event the walk looks at.
fn counted_since<'a>(
    newest_first: impl Iterator<Item = Seen<'a>>,
    target: &EventId,
    limit: usize,
) -> Option<MilliSecondsSinceUnixEpoch> {
    let mut since = None;
    for seen in newest_first.take(limit) {
        since = Some(seen.timestamp);
        if seen.event_id == Some(target) {
            break;
        }
    }
    since
}

/// The thread replies among `events` (newest first) that are no older than
/// `since`, looking at no more than `limit` events.
fn replies_since<'a>(
    events: impl Iterator<
        Item = (
            &'a EventId,
            Option<OwnedEventId>,
            MilliSecondsSinceUnixEpoch,
        ),
    >,
    since: MilliSecondsSinceUnixEpoch,
    limit: usize,
) -> Vec<OwnedEventId> {
    events
        .take(limit)
        .filter(|(_, thread, timestamp)| thread.is_some() && *timestamp >= since)
        .map(|(event_id, _, _)| event_id.to_owned())
        .collect()
}

/// Whoever has a receipt without a thread on a thread reply the room's cache
/// holds from `since` on.
async fn read_on_replies(room: &Room, since: MilliSecondsSinceUnixEpoch) -> Vec<OwnedUserId> {
    let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
        return Vec::new();
    };
    let mut held = Vec::new();
    let _ = cache
        .rfind_map_event_in_memory_by(|event| {
            if let (Some(event_id), Some(peek)) = (event.event_id(), peek(event))
                && let Some(timestamp) = peek.origin_server_ts
            {
                held.push((event_id.to_owned(), peek.thread(), timestamp));
            }
            (held.len() >= LIMIT).then_some(())
        })
        .await;
    let replies = replies_since(
        held.iter()
            .map(|(id, thread, ts)| (&**id, thread.clone(), *ts)),
        since,
        LIMIT,
    );
    let mut readers: Vec<OwnedUserId> = Vec::new();
    for reply in replies {
        let Ok(receipts) = room
            .load_event_receipts(ReceiptType::Read, &ReceiptThread::Unthreaded, &reply)
            .await
        else {
            continue;
        };
        for (user, _) in receipts {
            if !readers.contains(&user) {
                readers.push(user);
            }
        }
    }
    readers
}

/// What deciding an event's thread and time needs of it.
#[derive(Deserialize)]
struct Peek {
    #[serde(default)]
    content: PeekContent,
    origin_server_ts: Option<MilliSecondsSinceUnixEpoch>,
}

impl Peek {
    /// The thread the event replies in.
    fn thread(self) -> Option<OwnedEventId> {
        let relation = self.content.relates_to?;
        (relation.rel_type.as_deref() == Some("m.thread"))
            .then_some(relation.event_id)
            .flatten()
    }
}

fn peek(event: &TimelineEvent) -> Option<Peek> {
    event.raw().deserialize_as_unchecked::<Peek>().ok()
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

/// The thread an event replies in, from the event itself.
fn thread_of(event: &TimelineEvent) -> Option<OwnedEventId> {
    peek(event)?.thread()
}

impl Active {
    /// The thread the target belongs to, if any: the one shown, or the one a
    /// link opened the target in.
    async fn readers_thread(
        &self,
        params: &ReadersParams,
        target: &EventId,
    ) -> Result<Option<OwnedEventId>> {
        match &params.focus {
            Focus::Thread { root_id } => Ok(Some(EventId::parse(root_id).map_err(|e| {
                dirac_protocol::BackendError::bad_request(format!("thread root: {e}"))
            })?)),
            Focus::Event { .. } => {
                // The timeline the link opened shows the target already.
                if let Some(shown) = self.timelines.built(&params.room_id, &params.focus).await {
                    let items = shown.items().await;
                    if let Some(event) = items
                        .iter()
                        .filter_map(|item| item.as_event())
                        .find(|event| event.event_id() == Some(target))
                    {
                        return Ok(event.content().thread_root());
                    }
                }
                let room = self.room(&params.room_id)?;
                let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
                    return Ok(None);
                };
                Ok(cache
                    .find_event(target)
                    .await
                    .ok()
                    .flatten()
                    .and_then(|event| thread_of(&event)))
            }
            Focus::Live | Focus::Pinned => Ok(None),
        }
    }

    pub(super) async fn readers_stream(
        &self,
        params: ReadersParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let target = EventId::parse(&params.event_id)
            .map_err(|e| dirac_protocol::BackendError::bad_request(format!("event ID: {e}")))?;
        let thread = self.readers_thread(&params, &target).await?;
        let focus = match &thread {
            Some(root) => Focus::Thread {
                root_id: root.to_string(),
            },
            None => Focus::Live,
        };
        let timeline = self.timeline(&params.room_id, &focus, None).await?;
        let own = room.own_user_id().to_owned();
        let (_, items) = timeline.subscribe().await;
        let own_moved = timeline.subscribe_own_user_read_receipts_changed().await;
        // Receipts the timeline does not place (those on thread replies, in
        // the room) arrive here.
        let (receipt_arrived, receipts) = tokio::sync::mpsc::unbounded_channel::<()>();
        let handle =
            room.client()
                .add_room_event_handler(room.room_id(), move |_: SyncReceiptEvent| {
                    let _ = receipt_arrived.send(());
                    async {}
                });
        let _guard = room.client().event_handler_drop_guard(handle);
        let receipts = stream::unfold(receipts, |mut receipts| async move {
            receipts.recv().await.map(|()| ((), receipts))
        });
        let mut changes = stream::select(
            stream::select(boxed(items.map(|_| ())), boxed(own_moved)),
            boxed(receipts),
        );
        let mut last: Option<Vec<String>> = None;
        loop {
            let items = timeline.items().await;
            let own_at = timeline
                .latest_user_read_receipt_timeline_event_id(&own)
                .await;
            let mut readers = collect(
                seen(items.iter()),
                &target,
                thread.as_deref(),
                &own,
                own_at.as_deref(),
                LIMIT,
            );
            if thread.is_none()
                && let Some(since) = counted_since(seen(items.iter()), &target, LIMIT)
            {
                for user in read_on_replies(&room, since).await {
                    let user = user.to_string();
                    if !readers.contains(&user) {
                        readers.push(user);
                    }
                }
            }
            if last.as_ref() != Some(&readers) {
                emitter.snap(&readers);
                last = Some(readers);
            }
            if changes.next().await.is_none() {
                return Ok(());
            }
            // Let a burst of changes settle, then take them all at once.
            sleep(SETTLE).await;
            while let Some(Some(())) = changes.next().now_or_never() {}
        }
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{event_id, user_id};

    use super::*;

    const MAIN: ReceiptThread = ReceiptThread::Main;
    const UNTHREADED: ReceiptThread = ReceiptThread::Unthreaded;

    fn ev<'a>(
        event_id: &'a EventId,
        sender: &'a UserId,
        receipts: &[(&'a UserId, &'a ReceiptThread)],
    ) -> Seen<'a> {
        at(event_id, sender, receipts, 0)
    }

    fn at<'a>(
        event_id: &'a EventId,
        sender: &'a UserId,
        receipts: &[(&'a UserId, &'a ReceiptThread)],
        ms: u32,
    ) -> Seen<'a> {
        Seen {
            event_id: Some(event_id),
            sender,
            timestamp: MilliSecondsSinceUnixEpoch(ms.into()),
            receipts: receipts.to_vec(),
        }
    }

    #[test]
    fn a_thread_reply_counts_in_the_room_from_the_target_s_time_on() {
        let ada = user_id!("@ada:x.org");
        let events = || {
            [
                at(event_id!("$c"), ada, &[], 30),
                at(event_id!("$b"), ada, &[], 20),
                at(event_id!("$a"), ada, &[], 10),
            ]
        };
        let ms = |ms: u32| MilliSecondsSinceUnixEpoch(ms.into());
        assert_eq!(
            counted_since(events().into_iter(), event_id!("$b"), LIMIT),
            Some(ms(20))
        );
        // Without the target, from the oldest event looked at.
        assert_eq!(
            counted_since(events().into_iter(), event_id!("$gone"), LIMIT),
            Some(ms(10))
        );
        assert_eq!(
            counted_since(events().into_iter(), event_id!("$gone"), 2),
            Some(ms(20))
        );

        let root = || Some(event_id!("$root").to_owned());
        let held = || {
            [
                (event_id!("$late"), root(), ms(25)),
                (event_id!("$main"), None, ms(24)),
                (event_id!("$same"), root(), ms(20)),
                (event_id!("$early"), root(), ms(15)),
            ]
        };
        assert_eq!(
            replies_since(held().into_iter(), ms(20), LIMIT),
            [event_id!("$late").to_owned(), event_id!("$same").to_owned()]
        );
        assert_eq!(
            replies_since(held().into_iter(), ms(20), 1),
            [event_id!("$late").to_owned()]
        );
    }

    #[test]
    fn walks_from_the_newest_event_down_to_the_target() {
        let events = [
            ev(
                event_id!("$c"),
                user_id!("@cy:x.org"),
                &[(user_id!("@dee:x.org"), &MAIN)],
            ),
            ev(
                event_id!("$b"),
                user_id!("@bea:x.org"),
                &[(user_id!("@eve:x.org"), &UNTHREADED)],
            ),
            ev(
                event_id!("$a"),
                user_id!("@ada:x.org"),
                &[(user_id!("@fay:x.org"), &MAIN)],
            ),
        ];
        let own = user_id!("@me:x.org");
        assert_eq!(
            collect(events.into_iter(), event_id!("$b"), None, own, None, LIMIT),
            ["@cy:x.org", "@dee:x.org", "@bea:x.org", "@eve:x.org"]
        );
    }

    #[test]
    fn the_account_counts_where_its_own_receipt_is_and_not_below() {
        let own = user_id!("@me:x.org");
        let events = || {
            [
                ev(event_id!("$c"), user_id!("@cy:x.org"), &[]),
                ev(event_id!("$b"), user_id!("@bea:x.org"), &[]),
                ev(event_id!("$a"), user_id!("@ada:x.org"), &[]),
            ]
        };
        let found =
            |target, own_at| collect(events().into_iter(), target, None, own, own_at, LIMIT);
        assert!(found(event_id!("$b"), Some(event_id!("$c"))).contains(&own.to_string()));
        assert!(found(event_id!("$b"), Some(event_id!("$b"))).contains(&own.to_string()));
        assert!(!found(event_id!("$b"), Some(event_id!("$a"))).contains(&own.to_string()));
        assert!(!found(event_id!("$b"), None).contains(&own.to_string()));
    }

    #[test]
    fn an_event_not_held_counts_the_whole_timeline_up_to_the_limit() {
        let own = user_id!("@me:x.org");
        let events = || {
            [
                ev(event_id!("$b"), user_id!("@bea:x.org"), &[]),
                ev(event_id!("$a"), user_id!("@ada:x.org"), &[]),
            ]
        };
        assert_eq!(
            collect(
                events().into_iter(),
                event_id!("$gone"),
                None,
                own,
                None,
                LIMIT
            ),
            ["@bea:x.org", "@ada:x.org"]
        );
        assert_eq!(
            collect(events().into_iter(), event_id!("$gone"), None, own, None, 1),
            ["@bea:x.org"]
        );
    }

    #[test]
    fn a_thread_counts_its_own_receipts_and_the_room_the_rest() {
        let root = event_id!("$root");
        let in_thread = ReceiptThread::Thread(root.to_owned());
        let elsewhere = ReceiptThread::Thread(event_id!("$other").to_owned());
        let own = user_id!("@me:x.org");
        let events = || {
            [ev(
                event_id!("$a"),
                user_id!("@ada:x.org"),
                &[
                    (user_id!("@main:x.org"), &MAIN),
                    (user_id!("@none:x.org"), &UNTHREADED),
                    (user_id!("@thread:x.org"), &in_thread),
                    (user_id!("@other:x.org"), &elsewhere),
                ],
            )]
        };
        assert_eq!(
            collect(
                events().into_iter(),
                event_id!("$a"),
                None,
                own,
                None,
                LIMIT
            ),
            ["@ada:x.org", "@main:x.org", "@none:x.org"]
        );
        assert_eq!(
            collect(
                events().into_iter(),
                event_id!("$a"),
                Some(root),
                own,
                None,
                LIMIT
            ),
            ["@ada:x.org", "@thread:x.org"]
        );
    }

    #[test]
    fn a_reply_in_a_thread_belongs_to_that_thread() {
        let event = |content: serde_json::Value| {
            TimelineEvent::from_plaintext(
                matrix_sdk::ruma::serde::Raw::new(&serde_json::json!({
                    "type": "m.room.message",
                    "event_id": "$e",
                    "sender": "@ada:x.org",
                    "origin_server_ts": 1,
                    "content": content,
                }))
                .unwrap()
                .cast_unchecked(),
            )
        };
        assert_eq!(
            thread_of(&event(serde_json::json!({
                "body": "r",
                "m.relates_to": { "rel_type": "m.thread", "event_id": "$root" },
            }))),
            Some(event_id!("$root").to_owned())
        );
        assert_eq!(thread_of(&event(serde_json::json!({ "body": "m" }))), None);
        // Its time comes from the event, which the cache may not have noted.
        assert_eq!(
            peek(&event(serde_json::json!({ "body": "m" }))).and_then(|p| p.origin_server_ts),
            Some(MilliSecondsSinceUnixEpoch(1u32.into()))
        );
    }
}
