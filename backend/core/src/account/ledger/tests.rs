//! Counts, events and receipts delivered in the orders that made earlier
//! counts step back, through the SDK's own handling of sync responses and
//! pages of history, against a mocked homeserver. Each test asserts that the
//! counts a room publishes never go down without a read, a redaction or a
//! change of the rules in between, and never show more than is unread.

use std::{sync::Arc, time::Duration};

use dirac_protocol::notifications::UnreadRules;
use matrix_sdk::{
    Client, ThreadingSupport,
    config::SyncSettings,
    event_cache::PaginationStatus,
    ruma::{OwnedRoomId, owned_room_id},
    test_utils::mocks::MatrixMockServer,
};
use serde_json::{Value, json};

use super::{Book, Counting, Driver, Hold, drive};
use crate::account::unread::{self, Counts, Rules, Unknown};

const FRIEND: &str = "@friend:example.org";
const OTHER: &str = "@other:example.org";

/// Why a count may be lower than the one before it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Why {
    /// Nothing that takes anything back: only new messages, counts from the
    /// homeserver, pages of history.
    Nothing,
    /// The room or a thread was read.
    Read,
    /// A message was redacted.
    Redacted,
    /// The homeserver lowered its count, where it stands in, or the room
    /// became exact below the homeserver's count it showed.
    Server,
}

/// A room on a mocked homeserver, the account's client syncing it, and the
/// book counting it.
struct Lab {
    server: MatrixMockServer,
    client: Client,
    room_id: OwnedRoomId,
    book: Arc<Book>,
    rules: Arc<Rules>,
    pos: u32,
    ts: u64,
    /// Every count published, with why it may be lower than the one before.
    published: Vec<(Counts, Why)>,
    why: Why,
    /// The last count was raised to the homeserver's.
    floored: bool,
}

impl Lab {
    /// A group room the account has joined, with two others in it.
    async fn new() -> Self {
        Self::with_join(true).await
    }

    /// `new`; `held`: whether the device holds the account's own join,
    /// which reads what came before it.
    async fn with_join(held: bool) -> Self {
        // A server of the test's own, not one of wiremock's pool: the pool
        // keeps each server's thread (named after the test that started
        // it) running for the next test, after this one ended.
        let server = MatrixMockServer::from_server(
            matrix_sdk::test_utils::wiremock::MockServer::builder()
                .start()
                .await,
        );
        let client = server
            .client_builder()
            .on_builder(|builder| {
                builder.with_threading_support(ThreadingSupport::Enabled {
                    with_subscriptions: false,
                })
            })
            .build()
            .await;
        assert!(client.event_cache().is_some(), "the event cache is on");
        let mut lab = Lab {
            server,
            client,
            room_id: owned_room_id!("!room:example.org"),
            book: Arc::new({
                let mut book = Book::default();
                // Failed fetches are tried again at once.
                book.chases.retry = Duration::from_millis(1);
                // Pages go at once.
                book.chases.pacer =
                    Arc::new(super::Pacer::new(Duration::ZERO, book.chases.ended.clone()));
                book
            }),
            rules: Arc::new(Rules::new(UnreadRules::default())),
            pos: 0,
            ts: 1_000,
            published: Vec::new(),
            why: Why::Nothing,
            floored: false,
        };
        let room = lab.joined_room(held);
        lab.apply(room).await;
        lab
    }

    /// A group room the account has joined, as a sync brings it first.
    fn joined_room(&self, held: bool) -> Value {
        let me = self.me();
        let state = vec![
            json!({
                "type": "m.room.create", "state_key": "", "sender": FRIEND,
                "event_id": "$create", "origin_server_ts": 1,
                "content": { "creator": FRIEND, "room_version": "10" },
            }),
            json!({
                "type": "m.room.power_levels", "state_key": "", "sender": FRIEND,
                "event_id": "$power", "origin_server_ts": 2,
                "content": { "users": { FRIEND: 100 } },
            }),
            member(FRIEND, "$friend-join", 3),
            member(OTHER, "$other-join", 4),
            member(&me, "$my-join", 5),
        ];
        json!({
            "summary": { "m.joined_member_count": 3 },
            "state": { "events": state },
            "timeline": {
                "events": if held { vec![member(&me, "$my-join", 5)] } else { vec![] },
                "limited": false,
            },
        })
    }

    /// Runs the account's count driver on this client and book, as the
    /// account does.
    fn drive(&self) -> tokio::task::JoinHandle<()> {
        let (rules, driver) = self.drive_with_rules();
        tokio::spawn(async move {
            let _rules = rules;
            let _ = driver.await;
        })
    }

    /// `drive`, with what changes the rules it counts by.
    fn drive_with_rules(
        &self,
    ) -> (
        tokio::sync::watch::Sender<Arc<Rules>>,
        tokio::task::JoinHandle<()>,
    ) {
        let (rules, rules_rx) = tokio::sync::watch::channel(self.rules.clone());
        let driver = Driver {
            client: self.client.clone(),
            book: self.book.clone(),
            user_id: self.client.user_id().unwrap().to_owned(),
            rules: rules_rx,
        };
        let updates = self.client.subscribe_to_all_room_updates();
        (
            rules,
            tokio::spawn(async move {
                drive(driver, updates, |_| {}).await;
            }),
        )
    }

    fn me(&self) -> String {
        self.client.user_id().unwrap().to_string()
    }

    fn room(&self) -> matrix_sdk::Room {
        self.client.get_room(&self.room_id).unwrap()
    }

    /// A message from `sender`, newer than everything made before.
    fn message_from(&mut self, sender: &str, id: &str, content: Value) -> Value {
        self.ts += 1_000;
        json!({
            "type": "m.room.message",
            "event_id": id,
            "sender": sender,
            "origin_server_ts": self.ts,
            "room_id": self.room_id,
            "content": content,
        })
    }

    fn message(&mut self, id: &str) -> Value {
        self.message_from(FRIEND, id, json!({ "msgtype": "m.text", "body": "hello" }))
    }

    fn mention(&mut self, id: &str) -> Value {
        let me = self.me();
        self.message_from(
            FRIEND,
            id,
            json!({
                "msgtype": "m.text",
                "body": "look at this",
                "m.mentions": { "user_ids": [me] },
            }),
        )
    }

    /// A replacement of `target` from `sender`, naming the account or not.
    fn edit_from(&mut self, sender: &str, id: &str, target: &str, mention: bool) -> Value {
        let me = self.me();
        let mentions = if mention {
            json!({ "user_ids": [me] })
        } else {
            json!({})
        };
        let body = if mention {
            "look at this"
        } else {
            "never mind"
        };
        self.message_from(
            sender,
            id,
            json!({
                "msgtype": "m.text",
                "body": format!("* {body}"),
                "m.mentions": mentions,
                "m.new_content": {
                    "msgtype": "m.text",
                    "body": body,
                    "m.mentions": mentions,
                },
                "m.relates_to": { "rel_type": "m.replace", "event_id": target },
            }),
        )
    }

    /// A replacement of `target` from the account's friend that makes it
    /// say `body`, naming nobody.
    fn edit_saying(&mut self, id: &str, target: &str, body: &str) -> Value {
        self.message_from(
            FRIEND,
            id,
            json!({
                "msgtype": "m.text",
                "body": format!("* {body}"),
                "m.new_content": { "msgtype": "m.text", "body": body },
                "m.relates_to": { "rel_type": "m.replace", "event_id": target },
            }),
        )
    }

    fn reply(&mut self, id: &str, root: &str) -> Value {
        self.message_from(
            FRIEND,
            id,
            json!({
                "msgtype": "m.text",
                "body": "about that",
                "m.relates_to": {
                    "rel_type": "m.thread",
                    "event_id": root,
                    "is_falling_back": true,
                    "m.in_reply_to": { "event_id": root },
                },
            }),
        )
    }

    fn redaction(&mut self, id: &str, target: &str) -> Value {
        self.ts += 1_000;
        json!({
            "type": "m.room.redaction",
            "event_id": id,
            "sender": FRIEND,
            "origin_server_ts": self.ts,
            "room_id": self.room_id,
            "redacts": target,
            "content": { "redacts": target },
        })
    }

    /// The account's own receipt on `event_id`, as a sync brings it.
    fn receipt(&self, event_id: &str, thread: Option<&str>) -> Value {
        let mut receipt = json!({ "ts": self.ts });
        if let Some(thread) = thread {
            receipt["thread_id"] = json!(thread);
        }
        json!({
            "type": "m.receipt",
            "content": { event_id: { "m.read": { self.me(): receipt } } },
        })
    }

    /// Delivers a sync response that brings the room.
    async fn apply(&mut self, room: Value) {
        let room_id = self.room_id.clone();
        self.apply_to(&room_id, room).await;
    }

    /// Delivers a sync response that brings another room.
    async fn apply_to(&mut self, room_id: &matrix_sdk::ruma::RoomId, room: Value) {
        self.pos += 1;
        self.server
            .mock_sync()
            .ok_json(json!({
                "next_batch": format!("s{}", self.pos),
                "rooms": { "join": { room_id.as_str(): room } },
            }))
            .mock_once()
            .mount()
            .await;
        self.client
            .sync_once(SyncSettings::default())
            .await
            .unwrap();
    }

    /// A sync response delivered in a task of its own, given back once the
    /// homeserver has answered it: taking it in waits for any count that
    /// holds what the syncs applied (`Client::hold_applied_sync`).
    async fn sync_aside(&mut self, rooms: Value) -> tokio::task::JoinHandle<()> {
        self.pos += 1;
        self.server
            .mock_sync()
            .ok_json(json!({ "next_batch": format!("s{}", self.pos), "rooms": rooms }))
            .mock_once()
            .mount()
            .await;
        let syncs = |requests: Vec<matrix_sdk::test_utils::wiremock::Request>| {
            requests
                .iter()
                .filter(|request| request.url.path().ends_with("/sync"))
                .count()
        };
        let before = syncs(self.server.server().received_requests().await.unwrap());
        let client = self.client.clone();
        let sync = tokio::spawn(async move {
            client.sync_once(SyncSettings::default()).await.unwrap();
        });
        while syncs(self.server.server().received_requests().await.unwrap()) == before {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // On to where it waits to take the answer in.
        tokio::time::sleep(Duration::from_millis(200)).await;
        sync
    }

    /// `sync_aside` with these events, the homeserver's counts and maybe a
    /// receipt.
    async fn sync_with_aside(
        &mut self,
        events: Vec<Value>,
        server: (u64, u64),
        receipt: Option<Value>,
    ) -> tokio::task::JoinHandle<()> {
        let room = json!({
            "timeline": { "events": events, "limited": false },
            "ephemeral": { "events": receipt.into_iter().collect::<Vec<_>>() },
            "unread_notifications": {
                "notification_count": server.0,
                "highlight_count": server.1,
            },
        });
        let rooms = json!({ "join": { self.room_id.as_str(): room } });
        self.sync_aside(rooms).await
    }

    /// A sync that brings these events and the homeserver's counts.
    async fn sync(&mut self, events: Vec<Value>, server: (u64, u64)) {
        self.sync_with(events, server, None, None).await;
    }

    /// A sync that brings these events after a gap (`prev_batch`), the
    /// homeserver's counts and maybe a receipt.
    async fn sync_with(
        &mut self,
        events: Vec<Value>,
        server: (u64, u64),
        gap: Option<&str>,
        receipt: Option<Value>,
    ) {
        let unread = json!({
            "notification_count": server.0,
            "highlight_count": server.1,
        });
        self.sync_given(events, unread, gap, receipt).await;
    }

    /// `sync_with`, with the homeserver's counts as the response gives
    /// them: either may be left out.
    async fn sync_given(
        &mut self,
        events: Vec<Value>,
        unread: Value,
        gap: Option<&str>,
        receipt: Option<Value>,
    ) {
        let room = json!({
            "timeline": { "events": events, "limited": gap.is_some(), "prev_batch": gap },
            "ephemeral": { "events": receipt.into_iter().collect::<Vec<_>>() },
            "unread_notifications": unread,
        });
        self.apply(room).await;
    }

    /// The read markers the homeserver got so far: (receipt, fully read).
    async fn read_markers(&self) -> Vec<(Value, Value)> {
        let requests = self.server.server().received_requests().await.unwrap();
        requests
            .iter()
            .filter(|request| request.url.path().ends_with("/read_markers"))
            .map(|request| serde_json::from_slice::<Value>(&request.body).unwrap())
            .map(|body| (body["m.read"].clone(), body["m.fully_read"].clone()))
            .collect()
    }

    /// The history requests the homeserver got so far.
    async fn history_requests(&self) -> usize {
        let requests = self.server.server().received_requests().await.unwrap();
        requests
            .iter()
            .filter(|request| request.url.path().ends_with("/messages"))
            .count()
    }

    /// History that never reaches anything, slowly: every page is empty,
    /// leads to another and takes `delay`.
    async fn slow_endless_history(&self, delay: Duration) {
        self.server
            .mock_room_messages()
            .with_delay(delay)
            .ok_json(json!({ "start": "gap", "end": "further", "chunk": [], "state": [] }))
            .mount()
            .await;
    }

    /// History that never reaches anything: every page is empty and leads
    /// to another.
    async fn endless_history(&self) {
        self.server
            .mock_room_messages()
            .ok_json(json!({ "start": "gap", "end": "further", "chunk": [], "state": [] }))
            .mount()
            .await;
    }

    /// The history before `from`, newest first, ending at `end` (no more
    /// before it when `None`).
    async fn history(&self, from: &str, events: Vec<Value>, end: Option<&str>) {
        self.server
            .mock_room_messages()
            .match_from(from)
            .ok_json(json!({ "start": from, "end": end, "chunk": events, "state": [] }))
            .mount()
            .await;
    }

    /// Counts the room and records what it published.
    async fn count(&mut self) -> Counting {
        let room = self.room();
        let mut counting = self.book.count(&room, &self.rules).await;
        let mut why = std::mem::replace(&mut self.why, Why::Nothing);
        if why == Why::Nothing && self.floored {
            // What the homeserver counted gives way to what the events give.
            why = Why::Server;
        }
        self.floored = counting.unknown != Unknown::default();
        // What the events give and what is unknown, before the rules.
        counting.counts = with_unknown(&counting);
        self.published.push((counting.counts, why));
        counting
    }

    /// Counts the room until it is no longer behind, letting its history
    /// come in.
    async fn settle(&mut self) -> Counting {
        let mut caught_up = self.book.caught_up();
        for _ in 0..50 {
            let counting = self.count().await;
            if !counting.behind {
                return counting;
            }
            let _ = tokio::time::timeout(Duration::from_secs(5), caught_up.recv()).await;
        }
        panic!("the room stays behind: {:?}", self.published);
    }

    /// Asserts that no count went down without a reason.
    fn assert_never_back(&self) {
        for pair in self.published.windows(2) {
            let ((before, _), (after, why)) = (pair[0], pair[1]);
            if why != Why::Nothing {
                continue;
            }
            assert!(
                after.messages >= before.messages
                    && after.notifications >= before.notifications
                    && after.mentions >= before.mentions,
                "a count went back without a reason: {:?}",
                self.published
            );
        }
    }
}

/// What a count gives with what is unknown, before the room's rules: each
/// unknown message counts, each unknown highlight is a mention.
fn with_unknown(counting: &Counting) -> Counts {
    counting.counts.plus(Counts {
        messages: counting.unknown.total,
        notifications: counting.unknown.total,
        mentions: counting.unknown.highlight,
    })
}

fn member(user: &str, id: &str, ts: u64) -> Value {
    json!({
        "type": "m.room.member", "state_key": user, "sender": user,
        "event_id": id, "origin_server_ts": ts,
        "content": { "membership": "join" },
    })
}

/// Counts before the room's rules: every message here notifies.
fn counts(messages: u32, mentions: u32) -> Counts {
    Counts {
        messages,
        notifications: messages,
        mentions,
    }
}

/// Counts that come before their events, after them, unchanged without
/// events, and ahead of what was delivered: the room shows what its events
/// say, and never steps back (the 2, 1, 2 of the second review).
#[tokio::test]
async fn the_homeservers_count_never_moves_a_count_its_events_give() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.message("$two");
    // Counted ahead: the homeserver counts a message it delivers next time.
    lab.sync(vec![one, two], (3, 0)).await;
    assert_eq!(lab.count().await.counts, counts(2, 0));
    // Unchanged, without events.
    lab.sync(vec![], (3, 0)).await;
    assert_eq!(lab.count().await.counts, counts(2, 0));
    // Lower than what was delivered (a homeserver that lags).
    lab.sync(vec![], (1, 0)).await;
    assert_eq!(lab.count().await.counts, counts(2, 0));
    // The third message, with counts of zero (Synapse).
    let three = lab.message("$three");
    lab.sync(vec![three], (0, 0)).await;
    assert_eq!(lab.count().await.counts, counts(3, 0));
    lab.assert_never_back();
}

/// A homeserver that counts more than the room holds (a redacted message,
/// rules of its own) learns nothing that hides the next message's increment.
#[tokio::test]
async fn a_count_above_the_rooms_hides_no_later_message() {
    let mut lab = Lab::new().await;
    let one = lab.mention("$one");
    lab.sync(vec![one], (4, 2)).await;
    assert_eq!(lab.count().await.counts, counts(1, 1));
    lab.sync(vec![], (4, 2)).await;
    assert_eq!(lab.count().await.counts, counts(1, 1));
    let two = lab.mention("$two");
    lab.sync(vec![two], (5, 3)).await;
    assert_eq!(lab.count().await.counts, counts(2, 2));
    lab.assert_never_back();
}

/// A redacted unread message takes back only what it added: a mention that
/// another message carries stays.
#[tokio::test]
async fn a_redaction_takes_back_only_its_own_message() {
    let mut lab = Lab::new().await;
    let plain = lab.message("$plain");
    let mention = lab.mention("$mention");
    lab.sync(vec![plain, mention], (2, 1)).await;
    assert_eq!(lab.count().await.counts, counts(2, 1));
    let redaction = lab.redaction("$gone", "$plain");
    // Tuwunel and Continuwuity keep counting the redacted message.
    lab.sync(vec![redaction], (2, 1)).await;
    lab.why = Why::Redacted;
    assert_eq!(lab.count().await.counts, counts(1, 1));
    lab.assert_never_back();
}

/// A read on another device of the account comes with counts the homeserver
/// worked out before it: the room stays read, and nothing comes back.
#[tokio::test]
async fn a_read_elsewhere_is_not_undone_by_an_older_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.mention("$two");
    lab.sync(vec![one, two], (2, 1)).await;
    assert_eq!(lab.count().await.counts, counts(2, 1));
    // The receipt arrives with the counts from before it.
    let receipt = lab.receipt("$two", None);
    lab.sync_with(vec![], (2, 1), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.sync(vec![], (0, 0)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.assert_never_back();
}

/// After a gap in the sync the SDK unloads what it held; the room keeps
/// what it counted, adds what the gap brought, and climbs back to the exact
/// count as the history comes in, with no step back when it is complete.
#[tokio::test]
async fn a_gap_keeps_what_was_counted_and_climbs_to_the_exact_count() {
    let mut lab = Lab::new().await;
    let mut held = Vec::new();
    for index in 0..5 {
        held.push(lab.message(&format!("$held{index}")));
    }
    lab.sync(held, (5, 0)).await;
    assert_eq!(lab.count().await.counts, counts(5, 0));
    // Ten messages the gap skips, then three that the sync brings, with the
    // homeserver's count ahead by one it delivers next time.
    let mut skipped = Vec::new();
    for index in 0..10 {
        skipped.push(lab.message(&format!("$skipped{index}")));
    }
    let mut after = Vec::new();
    for index in 0..3 {
        after.push(lab.message(&format!("$after{index}")));
    }
    skipped.reverse();
    lab.history("gap", skipped, Some("before-gap")).await;
    lab.history("before-gap", vec![], None).await;
    lab.sync_with(after, (19, 0), Some("gap"), None).await;
    let counting = lab.settle().await;
    assert_eq!(counting.counts, counts(18, 0));
    let last = lab.message("$last");
    lab.sync(vec![last], (19, 0)).await;
    assert_eq!(lab.count().await.counts, counts(19, 0));
    lab.assert_never_back();
    // While behind, the room never showed less than before the gap.
    assert!(lab.published.iter().all(|(c, _)| c.messages >= 5));
}

/// A busy room that gets a gap with every sync recovers its exact count
/// every time: fetching history that reaches its target uses nothing up.
#[tokio::test]
async fn a_busy_room_recovers_after_every_gap() {
    let mut lab = Lab::new().await;
    let first = lab.message("$first");
    lab.sync(vec![first], (1, 0)).await;
    lab.count().await;
    let mut total = 1;
    for round in 0..40 {
        let skipped = lab.message(&format!("$skipped{round}"));
        let came = lab.message(&format!("$came{round}"));
        let gap = format!("gap{round}");
        let before = format!("before{round}");
        lab.history(&gap, vec![skipped], Some(&before)).await;
        lab.history(&before, vec![], None).await;
        total += 2;
        lab.sync_with(vec![came], (total, 0), Some(&gap), None)
            .await;
        let counting = lab.settle().await;
        assert_eq!(counting.counts.messages, total as u32, "round {round}");
    }
    lab.assert_never_back();
}

/// A thread reply read in its thread leaves the room's own count where it
/// was, also while the room is behind, but for the thread's root, which
/// reading the thread reads, as in v1.9.3.
#[tokio::test]
async fn reading_a_thread_leaves_the_rooms_own_count() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    let one = lab.message("$one");
    lab.sync(vec![root, reply, one], (3, 0)).await;
    assert_eq!(lab.count().await.counts, counts(3, 0));
    // A gap unloads everything, and its history does not come; the reply
    // is read in its thread elsewhere.
    let two = lab.message("$two");
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let receipt = lab.receipt("$reply", Some("$root"));
    lab.sync_with(vec![two], (3, 0), Some("gap"), Some(receipt))
        .await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    let ids: Vec<String> = counting
        .entries
        .iter()
        .map(|entry| entry.id.to_string())
        .collect();
    assert_eq!(ids, ["$one", "$two"]);
    assert_eq!(counting.counts, counts(2, 0), "{counting:?}");
    lab.assert_never_back();
}

/// Without any receipt (Synapse gives no counts), the history is fetched
/// back to the account's own last event, and the count climbs to it.
#[tokio::test]
async fn a_room_without_a_receipt_fetches_its_history() {
    // A new device: nothing held of the room but what a limited sync brings.
    let mut lab = Lab::with_join(false).await;
    let mut older = Vec::new();
    for index in 0..6 {
        older.push(lab.message(&format!("$older{index}")));
    }
    let newest = lab.message("$newest");
    older.reverse();
    let me = lab.me();
    older.push(json!({
        "type": "m.room.member", "state_key": me, "sender": me,
        "event_id": "$my-join", "origin_server_ts": 5, "room_id": lab.room_id,
        "content": { "membership": "join" },
    }));
    lab.history("gap", older, Some("older")).await;
    lab.history("older", vec![], None).await;
    lab.sync_with(vec![newest], (0, 0), Some("gap"), None).await;
    let counting = lab.settle().await;
    assert_eq!(counting.counts, counts(7, 0));
    lab.assert_never_back();
}

/// A room without a receipt whose history holds no event of the account's
/// own: once the history is fetched to the room's start, the count is exact
/// and the room is not fetched again.
#[tokio::test]
async fn a_room_without_a_receipt_stops_at_the_start() {
    let mut lab = Lab::with_join(false).await;
    let mut older = Vec::new();
    for index in 0..4 {
        older.push(lab.message(&format!("$older{index}")));
    }
    let newest = lab.message("$newest");
    older.reverse();
    lab.history("gap", older, None).await;
    lab.sync_with(vec![newest], (0, 0), Some("gap"), None).await;
    let counting = lab.settle().await;
    assert_eq!(counting.counts, counts(5, 0));
    // Quiet from here: counting again starts no fetch, and none ends.
    let mut caught_up = lab.book.caught_up();
    for _ in 0..5 {
        let counting = lab.count().await;
        assert!(!counting.behind, "the room counts as behind again");
        assert_eq!(counting.counts, counts(5, 0));
    }
    let more = tokio::time::timeout(Duration::from_millis(500), caught_up.recv()).await;
    assert!(more.is_err(), "the room was fetched again: {more:?}");
    lab.assert_never_back();
}

/// A limited sync that brings the anchor of the last exact count again, a
/// new message and a receipt further on: the anchor belonged to the ledger
/// of the old receipt, so the count is not exact until the history between
/// the new receipt and the anchor is back.
#[tokio::test]
async fn receipt_change_during_limited_sync_keeps_unread_after_receipt() {
    let mut lab = Lab::new().await;
    let q = lab.message("$q");
    let r = lab.message("$r");
    let u = lab.message("$u");
    let a = lab.message("$a");
    lab.sync(vec![q.clone(), r.clone(), u.clone(), a.clone()], (4, 0))
        .await;
    lab.count().await;
    let receipt = lab.receipt("$q", None);
    lab.sync_with(vec![], (3, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(3, 0));
    let b = lab.message("$b");
    lab.history("gap", vec![u, r, q], Some("older")).await;
    let receipt = lab.receipt("$r", None);
    lab.sync_with(vec![a, b], (3, 0), Some("gap"), Some(receipt))
        .await;
    lab.why = Why::Read;
    let mut caught_up = lab.book.caught_up();
    for _ in 0..50 {
        let counting = lab.count().await;
        assert!(
            counting.behind || counting.counts == counts(3, 0),
            "an incomplete count was taken as exact: {:?}",
            counting.counts
        );
        if !counting.behind {
            return lab.assert_never_back();
        }
        let _ = tokio::time::timeout(Duration::from_secs(5), caught_up.recv()).await;
    }
    panic!("the room stays behind: {:?}", lab.published);
}

/// A sync that brings a thread reply, a message after it and the account's
/// receipt on that message, while a count has read the receipts but not yet
/// looked at the events: the sync waits for the count, which counts the room
/// as it was, never the reply as unread by the old receipt and the message
/// as read by the new one.
#[tokio::test(flavor = "multi_thread")]
async fn a_count_uses_the_same_whole_room_receipt_for_threads_and_main() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    lab.sync(vec![root], (1, 0)).await;
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let driver = lab.drive();
    lab.book.publications.lock().unwrap().clear();
    // A count held after it read the receipts.
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let book = lab.book.clone();
    let room = lab.room();
    let rules = lab.rules.clone();
    let held = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    let reply = lab.reply("$reply", "$root");
    let after = lab.message("$after");
    let receipt = lab.receipt("$after", None);
    let sync = lab
        .sync_with_aside(vec![reply, after], (0, 0), Some(receipt))
        .await;
    assert!(!sync.is_finished(), "a sync was taken in under a count");
    hold.go.notify_one();
    assert_eq!(held.await.unwrap().counts, counts(0, 0));
    sync.await.unwrap();
    // The driver counts the room for the sync as well.
    tokio::time::sleep(Duration::from_millis(500)).await;
    driver.abort();
    let publications = lab.book.publications.lock().unwrap().clone();
    assert!(
        publications
            .iter()
            .all(|counts| *counts == Counts::default()),
        "a read room showed unread: {publications:?}"
    );
}

/// Fetching the history fails thirty times (the network is gone), then
/// works: the fetch is tried again for the same receipt, without a read or
/// a restart, and the count becomes exact.
#[tokio::test]
async fn backfill_resumes_after_transient_failures() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one.clone()], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let two = lab.message("$two");
    let three = lab.message("$three");
    lab.server
        .mock_room_messages()
        .error500()
        .up_to_n_times(30)
        .mount()
        .await;
    lab.history("gap", vec![two, one], Some("older")).await;
    lab.sync_with(vec![three], (2, 0), Some("gap"), None).await;
    let mut caught_up = lab.book.caught_up();
    for _ in 0..200 {
        let counting = lab.count().await;
        if !counting.behind {
            assert_eq!(counting.counts, counts(2, 0));
            return lab.assert_never_back();
        }
        let _ = tokio::time::timeout(Duration::from_millis(200), caught_up.recv()).await;
    }
    panic!("the room stays behind: {:?}", lab.published.last());
}

/// A read message, then an edit of it that names the account (counted by
/// what it adds); the edit is unloaded by a gap, and a redaction of it comes
/// with the gap's sync. Fetching only back to the last exact count, nothing
/// of the edit stays counted or listed.
#[tokio::test]
async fn redacting_an_evicted_edit_clears_its_ping() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let me = lab.me();
    let edit = lab.message_from(
        FRIEND,
        "$edit",
        json!({
            "msgtype": "m.text",
            "body": "* look at this",
            "m.mentions": { "user_ids": [me] },
            "m.new_content": {
                "msgtype": "m.text",
                "body": "look at this",
                "m.mentions": { "user_ids": [me] },
            },
            "m.relates_to": { "rel_type": "m.replace", "event_id": "$original" },
        }),
    );
    lab.ts += 1_000;
    let reaction = json!({
        "type": "m.reaction", "event_id": "$reaction", "sender": OTHER,
        "origin_server_ts": lab.ts, "room_id": lab.room_id,
        "content": { "m.relates_to": {
            "rel_type": "m.annotation", "event_id": "$original", "key": "+1",
        } },
    });
    // The homeserver's default rules suppress edits: it counts nothing.
    lab.sync(vec![edit, reaction.clone()], (0, 0)).await;
    assert_eq!(lab.count().await.counts.mentions, 1);
    // A gap unloads the edit; its redaction comes with the gap's sync.
    let redaction = lab.redaction("$unsaid", "$edit");
    lab.history("gap", vec![reaction], Some("older")).await;
    lab.sync_with(vec![redaction], (0, 0), Some("gap"), None)
        .await;
    lab.why = Why::Redacted;
    let after = lab.count().await;
    assert_eq!(after.counts, counts(0, 0), "{:?}", after.entries);
    let counting = lab.settle().await;
    assert_eq!(counting.counts, counts(0, 0));
    assert!(counting.entries.is_empty(), "{:?}", counting.entries);
}

/// A receipt the history does not reach: the homeserver's count is all
/// there is, and a count it sends without events shows.
#[tokio::test]
async fn the_homeservers_count_stands_in_where_history_cannot_be_had() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one.clone()], (1, 0)).await;
    lab.count().await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    // What the device stored is gone (as an update of the SDK's stores can
    // do), and the homeserver's history does not reach back to the receipt.
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    // What the device missed meanwhile.
    let missed: Vec<Value> = (0..3)
        .map(|i| lab.message(&format!("$missed{i}")))
        .collect();
    let two = lab.message("$two");
    lab.endless_history().await;
    lab.sync_with(vec![two], (3, 0), Some("gap"), None).await;
    let mut caught_up = lab.book.caught_up();
    // At once: the history is not there yet.
    assert_eq!(lab.count().await.counts.messages, 3);
    let _ = tokio::time::timeout(Duration::from_secs(5), caught_up.recv()).await;
    assert_eq!(lab.count().await.counts.messages, 3);
    // The homeserver counts more, without events.
    lab.sync(vec![], (5, 0)).await;
    assert_eq!(lab.count().await.counts.messages, 5);
    // And corrects itself for the same receipt: the stale count goes.
    lab.sync(vec![], (4, 0)).await;
    lab.why = Why::Server;
    assert_eq!(lab.count().await.counts.messages, 4);
    // A message it still counts is redacted (as Tuwunel and Continuwuity
    // keep counting one until it is read): its count is shown as it is,
    // since which message it still counts cannot be told.
    let redaction = lab.redaction("$unsaid", "$two");
    lab.sync(vec![redaction], (4, 0)).await;
    assert_eq!(lab.count().await.counts.messages, 4);
    // The room has fetched all one receipt may (fifty empty pages): it is
    // not paged back any further by itself.
    // The history can be had again, and the user scrolls back: the exact
    // count is what the homeserver's count said, and nothing drops on the
    // way.
    let mut history = missed;
    history.reverse();
    history.push(one);
    lab.server
        .mock_room_messages()
        .match_from("further")
        .ok_json(json!({ "start": "further", "end": null, "chunk": history, "state": [] }))
        .with_priority(1)
        .mount()
        .await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    // The exact count is below the homeserver's, which counted the
    // redacted message: the one step down there is.
    let mut counting = lab.count().await;
    for _ in 0..10 {
        if !counting.behind {
            break;
        }
        cache.pagination().run_backwards_once(100).await.unwrap();
        counting = lab.count().await;
    }
    assert!(!counting.behind, "{:?}", lab.published);
    assert_eq!(counting.counts, counts(3, 0));
    lab.assert_never_back();
}

/// Where the history cannot be had, a redacted message the homeserver no
/// longer counts takes nothing off its count: the mention it counts and the
/// device has not got shows.
#[tokio::test]
async fn a_redaction_hides_no_mention_the_homeserver_counts() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.endless_history().await;
    // After a gap: a message and its redaction, which the homeserver no
    // longer counts, and a mention it counts that the gap skipped.
    let gone = lab.message("$gone");
    let redaction = lab.redaction("$unsaid", "$gone");
    lab.sync_with(vec![gone, redaction], (1, 1), Some("gap"), None)
        .await;
    let mut caught_up = lab.book.caught_up();
    lab.count().await;
    let _ = tokio::time::timeout(Duration::from_secs(5), caught_up.recv()).await;
    let counting = lab.count().await;
    assert!(counting.behind);
    assert_eq!(counting.counts.mentions, 1, "{:?}", lab.published);
    assert_eq!(counting.counts.notifications, 1, "{:?}", lab.published);
}

/// A thread reply further back than the look at the room goes stays
/// counted once it was seen.
#[tokio::test]
async fn a_thread_reply_far_back_stays_counted() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![root, reply], (2, 0)).await;
    lab.count().await;
    // The room's own timeline read to the end, many times over the limit.
    let mut more = Vec::new();
    for index in 0..(unread::SCAN_LIMIT + 100) {
        more.push(lab.message(&format!("$more{index}")));
    }
    let last = format!("$more{}", unread::SCAN_LIMIT + 99);
    let receipt = lab.receipt(&last, Some("main"));
    lab.sync_with(more, (1, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts.messages, 1);
    lab.assert_never_back();
}

#[test]
fn the_wait_after_failures_doubles_up_to_a_limit() {
    use super::backoff;
    let first = Duration::from_secs(10);
    assert_eq!(backoff(first, 1), Duration::from_secs(10));
    assert_eq!(backoff(first, 2), Duration::from_secs(20));
    assert_eq!(backoff(first, 4), Duration::from_secs(80));
    assert_eq!(backoff(first, 30), Duration::from_secs(600));
}

/// A read room on a homeserver that counts nothing; a new message reaches
/// the cache while the book's count of it is held. Marking the room read
/// sends a receipt on the new message before it reports success.
#[tokio::test(flavor = "multi_thread")]
async fn mark_room_read_uses_events_ahead_of_the_book() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let driver = lab.drive();
    // The driver's first pass over every room.
    tokio::time::sleep(Duration::from_millis(300)).await;
    lab.book.publications.lock().unwrap().clear();
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    // The driver's count for the next sync waits here.
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let two = lab.message("$two");
    lab.sync(vec![two], (0, 0)).await;
    hold.reached.notified().await;
    let room = lab.room();
    // The ledger, held by the driver's count (and here).
    let ledger = lab.book.ledger(&lab.room_id);
    let command =
        tokio::spawn(async move { crate::account::spaces::mark_read(&room, false, false).await });
    // The command waits for the room's ledger behind the held count, or
    // finished without waiting.
    while Arc::strong_count(&ledger) < 4 && !command.is_finished() {
        tokio::task::yield_now().await;
    }
    drop(ledger);
    hold.go.notify_one();
    command.await.unwrap().unwrap();
    let requests = lab.server.server().received_requests().await.unwrap();
    let marked: Vec<Value> = requests
        .iter()
        .filter(|request| request.url.path().ends_with("/read_markers"))
        .map(|request| serde_json::from_slice(&request.body).unwrap())
        .collect();
    assert_eq!(
        marked
            .iter()
            .map(|body| body["m.read"].clone())
            .collect::<Vec<_>>(),
        vec![json!("$two")],
        "no receipt on the new message: {marked:?}"
    );
    driver.abort();
    let publications = lab.book.publications.lock().unwrap().clone();
    assert!(
        publications
            .iter()
            .all(|published| *published == counts(1, 0)),
        "{publications:?}"
    );
}

/// Counts the `dirac::cost` probe "event looked up".
#[derive(Clone, Default)]
struct LookedUp(Arc<std::sync::atomic::AtomicU64>);

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for LookedUp {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        struct Message(bool);
        impl tracing::field::Visit for Message {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if field.name() == "message" {
                    self.0 = format!("{value:?}") == "event looked up";
                }
            }
        }
        let mut message = Message(false);
        event.record(&mut message);
        if message.0 {
            self.0.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        }
    }
}

/// One sync brings `n` messages, each after an edit of it (delivered out
/// of order); what counting the room looks up to place the edits.
async fn looked_up_for(n: usize) -> u64 {
    use tracing_subscriber::layer::SubscriberExt;
    let mut lab = Lab::new().await;
    let start = lab.message("$start");
    lab.sync(vec![start], (0, 0)).await;
    let receipt = lab.receipt("$start", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let me = lab.me();
    let mut events = Vec::new();
    for index in 0..n {
        events.push(lab.message_from(
            FRIEND,
            &format!("$edit{index}"),
            json!({
                "msgtype": "m.text",
                "body": "* look at this",
                "m.mentions": { "user_ids": [me] },
                "m.new_content": {
                    "msgtype": "m.text",
                    "body": "look at this",
                    "m.mentions": { "user_ids": [me] },
                },
                "m.relates_to": { "rel_type": "m.replace", "event_id": format!("$m{index}") },
            }),
        ));
    }
    for index in 0..n {
        events.push(lab.message(&format!("$m{index}")));
    }
    lab.sync(events, (n as u64, 0)).await;
    let looked_up = LookedUp::default();
    let _guard =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(looked_up.clone()));
    let counting = lab.count().await;
    // Each message counts as its edit reads: a mention.
    assert_eq!(counting.counts, counts(n as u32, n as u32));
    looked_up.0.load(std::sync::atomic::Ordering::Relaxed)
}

/// Messages whose edits came before them are counted as their edits read,
/// with lookups that grow with their number, not with its square.
#[tokio::test]
async fn out_of_order_edits_cost_no_lookup_per_message() {
    let few = looked_up_for(50).await;
    let many = looked_up_for(200).await;
    println!("events looked up for out-of-order edits: 50 messages {few}, 200 messages {many}");
    assert!(
        many < 8 * few.max(1),
        "50 messages: {few} lookups, 200 messages: {many}"
    );
}

/// A whole-room read places thread replies by where they are in the
/// timeline, not by their times: a reply before the read message with a
/// clock running ahead is read; a reply after it at the same time is not,
/// and stays unread when the cache drops the read message.
#[tokio::test]
async fn whole_room_read_uses_event_order_for_kept_thread_replies() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    lab.sync(vec![root], (1, 0)).await;
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    // A reply whose sender's clock runs ahead of what comes after it.
    let mut early = lab.reply("$early", "$root");
    early["origin_server_ts"] = json!(lab.ts + 1_000_000);
    lab.sync(vec![early], (1, 0)).await;
    assert_eq!(lab.count().await.counts, counts(1, 0));
    let later = lab.message("$later");
    let later_ts = lab.ts;
    lab.sync(vec![later.clone()], (2, 0)).await;
    assert_eq!(lab.count().await.counts, counts(2, 0));
    // The room read as a whole, a while after, on the message after the
    // reply: the reply is read too.
    lab.ts += 5_000;
    let receipt = lab.receipt("$later", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(
        lab.count().await.counts,
        counts(0, 0),
        "a reply before the read message stays unread"
    );
    // A reply after the read message, at the same time as it.
    let mut same = lab.reply("$same", "$root");
    same["origin_server_ts"] = json!(later_ts);
    lab.sync(vec![same.clone()], (1, 0)).await;
    assert_eq!(
        lab.count().await.counts,
        counts(1, 0),
        "a reply after the read message is taken as read"
    );
    // The cache drops everything; a gap's sync brings one more message,
    // and the history fetched back to the read message.
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.history("gap", vec![same, later], Some("older")).await;
    let next = lab.message("$next");
    lab.sync_with(vec![next], (2, 0), Some("gap"), None).await;
    assert_eq!(lab.settle().await.counts, counts(2, 0));
    lab.assert_never_back();
}

/// A room forgotten (left) after its count made its checks and before it
/// published: the count publishes nothing, and the list shows no badge for
/// the room it left.
#[tokio::test]
async fn a_room_forgotten_as_its_count_publishes_shows_nothing() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.book
        .forget_before_publishing
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let room = lab.room();
    let _ = lab.book.count(&room, &lab.rules).await;
    assert!(
        lab.book.published(&lab.room_id).is_none(),
        "a count published a room forgotten meanwhile"
    );
    // Counted again, from nothing kept.
    assert_eq!(lab.count().await.counts, counts(1, 0));
}

/// A count that fails (a panic) ends only itself: the driver goes on, and
/// the room's next count publishes what it holds.
#[tokio::test]
async fn a_failed_count_leaves_the_driver_counting() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let driver = lab.drive();
    lab.book
        .panic_once
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let two = lab.message("$two");
    lab.sync(vec![two], (2, 0)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        !lab.book
            .panic_once
            .load(std::sync::atomic::Ordering::SeqCst),
        "the driver counted the room"
    );
    let three = lab.message("$three");
    lab.sync(vec![three], (3, 0)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!driver.is_finished(), "the driver ended");
    driver.abort();
    let room_id = lab.room_id.clone();
    let published = lab.book.published(&room_id).map(|counting| counting.counts);
    assert_eq!(published, Some(counts(3, 0)));
}

/// A room the user has open is not paged back for its count (its timeline
/// does that as the user scrolls); once it is closed it is, to the exact
/// count.
#[tokio::test]
async fn an_open_room_is_not_paged_back_for_its_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one.clone()], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let two = lab.message("$two");
    let three = lab.message("$three");
    lab.history("gap", vec![two, one], Some("older")).await;
    lab.sync_with(vec![three], (2, 0), Some("gap"), None).await;
    let viewing = lab.book.pacer().viewing(&lab.room_id);
    let mut caught_up = lab.book.caught_up();
    assert!(lab.count().await.behind);
    let _ = tokio::time::timeout(Duration::from_millis(300), caught_up.recv()).await;
    assert!(lab.count().await.behind, "an open room was paged back");
    let requests = lab.server.server().received_requests().await.unwrap();
    assert!(
        !requests
            .iter()
            .any(|request| request.url.path().ends_with("/messages")),
        "history was fetched for an open room"
    );
    drop(viewing);
    assert_eq!(lab.settle().await.counts, counts(2, 0));
    lab.assert_never_back();
}

/// A room that is not exact yet (its history waits for its turn, or it is
/// encrypted) shows at least the homeserver's counts, as earlier versions
/// did: no zero for an unread room, no mention hidden.
#[tokio::test]
async fn a_room_not_yet_exact_shows_at_least_the_homeservers_counts() {
    for encrypted in [false, true] {
        let mut lab = Lab::new().await;
        if encrypted {
            let me = lab.me();
            lab.apply(json!({
                "state": { "events": [{
                    "type": "m.room.encryption", "state_key": "", "sender": me,
                    "event_id": "$encryption", "origin_server_ts": 6,
                    "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                }] },
            }))
            .await;
            assert!(lab.room().encryption_state().is_encrypted());
        }
        let one = lab.message("$one");
        lab.sync(vec![one], (1, 0)).await;
        let receipt = lab.receipt("$one", None);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        lab.why = Why::Read;
        assert_eq!(lab.count().await.counts, counts(0, 0));
        lab.client
            .event_cache()
            .unwrap()
            .clear_all_rooms()
            .await
            .unwrap();
        // No history yet: the room list has not settled.
        lab.book.pacer().set_open(false);
        lab.endless_history().await;
        // After a gap, one message held, and the homeserver counts three
        // with a mention among the ones the gap skipped.
        let two = lab.message("$two");
        lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
        let counting = lab.count().await;
        assert!(counting.behind);
        assert_eq!(
            counting.counts,
            counts(3, 1),
            "encrypted: {encrypted}, {:?}",
            lab.published
        );
    }
}

/// A room the store brought back that no sync touches is counted once the
/// room list has settled, and not before.
#[tokio::test]
async fn every_room_is_counted_once_the_list_has_settled() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.book.pacer().set_open(false);
    let driver = lab.drive();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let room_id = lab.room_id.clone();
    assert!(lab.book.published(&room_id).is_none(), "counted too early");
    lab.book.pacer().set_open(true);
    let mut published = None;
    for _ in 0..50 {
        published = lab.book.published(&room_id).map(|counting| counting.counts);
        if published.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    driver.abort();
    assert_eq!(published, Some(counts(1, 0)));
}

/// Paging a room back stops as soon as it no longer serves the counts: the
/// room became exact (read up to a message the sync brought), or the
/// account left it.
#[tokio::test(flavor = "multi_thread")]
async fn a_fetch_stops_when_it_no_longer_serves_the_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let clear = |lab: &Lab| {
        let cache = lab.client.event_cache().unwrap().clone();
        async move { cache.clear_all_rooms().await.unwrap() }
    };
    clear(&lab).await;
    lab.slow_endless_history(Duration::from_millis(200)).await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (1, 0), Some("gap"), None).await;
    assert!(lab.count().await.behind);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(lab.history_requests().await > 0, "no history was fetched");
    // Read up to a message the sync brings: exact, nothing more to fetch.
    let three = lab.message("$three");
    let receipt = lab.receipt("$three", None);
    lab.sync_with(vec![three], (0, 0), None, Some(receipt))
        .await;
    lab.why = Why::Read;
    assert!(!lab.count().await.behind);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let before = lab.history_requests().await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(
        lab.history_requests().await,
        before,
        "fetched for an exact room"
    );
    // Behind again, and then left.
    clear(&lab).await;
    let four = lab.message("$four");
    lab.sync_with(vec![four], (1, 0), Some("gap"), None).await;
    assert!(lab.count().await.behind);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let room_id = lab.room_id.clone();
    lab.book.forget(&room_id);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let before = lab.history_requests().await;
    tokio::time::sleep(Duration::from_millis(1000)).await;
    assert_eq!(
        lab.history_requests().await,
        before,
        "fetched for a room left"
    );
}

/// With every place for a page taken and a third room waiting, the user
/// starts doing something in a timeline: no page of history starts until
/// that is over.
#[tokio::test(flavor = "multi_thread")]
async fn no_page_starts_while_the_user_acts_with_every_place_taken() {
    let mut lab = Lab::new().await;
    let rooms = [
        lab.room_id.clone(),
        owned_room_id!("!second:example.org"),
        owned_room_id!("!third:example.org"),
    ];
    for room_id in &rooms[1..] {
        let room = lab.joined_room(true);
        lab.apply_to(room_id, room).await;
    }
    for (index, room_id) in rooms.iter().enumerate() {
        let id = format!("$read{index}");
        let read = lab.message(&id);
        lab.apply_to(
            room_id,
            json!({ "timeline": { "events": [read], "limited": false } }),
        )
        .await;
        let receipt = lab.receipt(&id, None);
        lab.apply_to(room_id, json!({ "ephemeral": { "events": [receipt] } }))
            .await;
    }
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.slow_endless_history(Duration::from_millis(300)).await;
    for (index, room_id) in rooms.iter().enumerate() {
        let new = lab.message(&format!("$new{index}"));
        lab.apply_to(
            room_id,
            json!({ "timeline": { "events": [new], "limited": true, "prev_batch": "gap" } }),
        )
        .await;
    }
    for room_id in &rooms {
        let room = lab.client.get_room(room_id).unwrap();
        assert!(lab.book.count(&room, &lab.rules).await.behind);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    let acting = lab.book.pacer().acting();
    let before = lab.history_requests().await;
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let during = lab.history_requests().await;
    drop(acting);
    assert_eq!(during, before, "a page started while the user acted");
}

/// A room behind whose read position keeps moving while history is held:
/// each move starts a run for the new position, and the runs for the old
/// ones leave the pacer's queue at once. The room waits there once.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_waits_for_history_once_however_often_its_position_moves() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (2, 0), Some("gap"), None).await;
    assert!(lab.count().await.behind);
    for index in 0..5 {
        // Read up to a message this device does not hold.
        let receipt = lab.receipt(&format!("$elsewhere{index}"), None);
        lab.sync_with(vec![], (2, 0), None, Some(receipt)).await;
        lab.why = Why::Read;
        assert!(lab.count().await.behind);
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    let waiting = lab.book.pacer().waiting.lock().unwrap().len();
    assert_eq!(waiting, 1, "pages for old positions still queued");
    // One worker, the first, for every position.
    assert_eq!(lab.book.chases.workers(), [(lab.room_id.clone(), 0)]);
    // It is not left behind by the moves: it pages the room back once
    // history may be fetched.
    lab.book.pacer().set_open(true);
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(lab.history_requests().await > 0, "no history was fetched");
}

/// With every place for a page taken by slow pages and a third room
/// waiting, the account leaves one of the rooms being paged back: its run
/// drops the fetch and its place at once, and the third room's page starts
/// without waiting for the dropped one to come back.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_that_no_longer_serves_its_room_gives_up_its_place_at_once() {
    let mut lab = Lab::new().await;
    let rooms = [
        lab.room_id.clone(),
        owned_room_id!("!second:example.org"),
        owned_room_id!("!third:example.org"),
    ];
    for room_id in &rooms[1..] {
        let room = lab.joined_room(true);
        lab.apply_to(room_id, room).await;
    }
    for (index, room_id) in rooms.iter().enumerate() {
        let id = format!("$read{index}");
        let read = lab.message(&id);
        lab.apply_to(
            room_id,
            json!({ "timeline": { "events": [read], "limited": false } }),
        )
        .await;
        let receipt = lab.receipt(&id, None);
        lab.apply_to(room_id, json!({ "ephemeral": { "events": [receipt] } }))
            .await;
    }
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.slow_endless_history(Duration::from_secs(3)).await;
    for (index, room_id) in rooms.iter().enumerate() {
        let new = lab.message(&format!("$new{index}"));
        lab.apply_to(
            room_id,
            json!({ "timeline": { "events": [new], "limited": true, "prev_batch": "gap" } }),
        )
        .await;
    }
    for room_id in &rooms {
        let room = lab.client.get_room(room_id).unwrap();
        assert!(lab.book.count(&room, &lab.rules).await.behind);
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    let requests = lab.server.server().received_requests().await.unwrap();
    let paged: Vec<&OwnedRoomId> = rooms
        .iter()
        .filter(|room_id| {
            let encoded = room_id.as_str().replace('!', "%21").replace(':', "%3A");
            requests.iter().any(|request| {
                let path = request.url.path();
                path.contains(room_id.as_str()) || path.contains(&encoded)
            })
        })
        .collect();
    assert_eq!(paged.len(), 2, "two pages at once");
    lab.book.forget(paged[0]);
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(
        lab.history_requests().await,
        3,
        "the waiting room's page waited for a dropped one"
    );
}

/// A call for a page that takes too long (the network) is given up as a
/// failure: its slot goes to other rooms, and the page is asked for again
/// after a while, without using up what the position may fetch.
#[tokio::test(flavor = "multi_thread")]
async fn a_page_that_takes_too_long_is_tried_again_later() {
    let mut lab = Lab::new().await;
    lab.book
        .chases
        .call_at_most
        .store(300, std::sync::atomic::Ordering::Relaxed);
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.slow_endless_history(Duration::from_millis(1500)).await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (2, 0), Some("gap"), None).await;
    let counting = lab.count().await;
    assert!(counting.behind);
    tokio::time::sleep(Duration::from_millis(3500)).await;
    assert!(lab.history_requests().await >= 2, "not tried again");
    assert!(lab.count().await.behind);
}

/// A room behind after a gap: one message held names one of the account's
/// keywords (a mention here, which the homeserver's push rules do not
/// know), and the homeserver highlights one of the messages the gap
/// skipped. Both show, as in v1.9.3, which added what the homeserver
/// counted that the events held do not account for to what they give.
#[tokio::test]
async fn the_floor_adds_the_homeservers_highlights_the_events_held_do_not_account_for() {
    let mut lab = Lab::new().await;
    lab.rules = Arc::new(Rules::new(UnreadRules {
        keywords: vec!["banana".to_owned()],
        ..UnreadRules::default()
    }));
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let keyword = lab.message_from(
        FRIEND,
        "$keyword",
        json!({ "msgtype": "m.text", "body": "a banana" }),
    );
    lab.sync_with(vec![keyword], (2, 1), Some("gap"), None)
        .await;
    let counting = lab.count().await;
    assert!(counting.behind);
    assert_eq!(counting.counts.mentions, 2, "{:?}", counting.counts);
    assert_eq!(counting.counts.notifications, 2, "{:?}", counting.counts);
}

/// A room behind holds one ordinary message; the homeserver counts it and
/// one highlight nothing held accounts for. As in v1.9.3, the unknown
/// highlight is added after the room's rules: a silent room shows two with
/// one ping, a loud room two pings.
#[tokio::test]
async fn what_is_unknown_is_added_after_the_rooms_rules() {
    use dirac_protocol::notifications::{MessageLevel, RoomUnreadRule};
    for (level, shown) in [
        (MessageLevel::NotifySilent, (2, 1)),
        (MessageLevel::NotifyLoud, (2, 2)),
    ] {
        let mut lab = Lab::new().await;
        lab.rules = Arc::new(Rules::new(UnreadRules {
            rooms: vec![RoomUnreadRule {
                room_id: lab.room_id.to_string(),
                level: Some(level),
                special: None,
                suppress_at_room: false,
                muted: false,
            }],
            ..UnreadRules::default()
        }));
        let one = lab.message("$one");
        lab.sync(vec![one], (1, 0)).await;
        let receipt = lab.receipt("$one", None);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        lab.why = Why::Read;
        assert_eq!(lab.count().await.counts, counts(0, 0));
        lab.client
            .event_cache()
            .unwrap()
            .clear_all_rooms()
            .await
            .unwrap();
        lab.book.pacer().set_open(false);
        lab.endless_history().await;
        let two = lab.message("$two");
        lab.sync_with(vec![two], (1, 1), Some("gap"), None).await;
        assert!(lab.count().await.behind);
        let raw = lab.book.published(&lab.room_id).unwrap();
        let room = lab.room();
        let unread = super::as_unread(&lab.rules, &room, &raw);
        assert_eq!((unread.notifications, unread.mentions), shown, "{level:?}");
    }
}

/// With every kind of message that names the user turned off, the floor
/// shows none of the homeserver's highlights as mentions, as v1.9.3's
/// fallback did not; its notifications still count.
#[tokio::test]
async fn the_floor_shows_no_highlight_where_mentions_are_turned_off() {
    use dirac_protocol::notifications::{SpecialLevel::Disable, SpecialLevels};
    let mut lab = Lab::new().await;
    lab.rules = Arc::new(Rules::new(UnreadRules {
        specials: SpecialLevels {
            user_mention: Disable,
            display_name: Disable,
            username: Disable,
            room_mention: Disable,
            at_room: Disable,
            keyword: Disable,
        },
        ..UnreadRules::default()
    }));
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (2, 1), Some("gap"), None).await;
    let counting = lab.count().await;
    assert!(counting.behind);
    let raw = lab.book.published(&lab.room_id).unwrap();
    let shown = super::shown(&lab.rules, lab.room_id.as_str(), &raw, false);
    assert_eq!(shown.mentions, 0, "{shown:?}");
    // A group room shows its messages as unread only, by default.
    assert_eq!(shown.notifications, 0, "{shown:?}");
    assert_eq!(counting.counts.messages, 2, "{:?}", counting.counts);
}

/// Mark as Read as v1.9.3 did it: the receipt and the fully-read marker on
/// one event, the newest of the room's own latest event and the latest
/// reply of each thread with something that notifies after where it was
/// read; a newer reply in a thread read already does not take them. The
/// room's details place the marker on the room's own timeline, where a room
/// opened afterwards finds it.
#[tokio::test]
async fn mark_room_read_marks_the_newest_unread_thread_reply() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    lab.sync(vec![root], (0, 0)).await;
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let unread_threads = |lab: &Lab| -> std::collections::HashSet<_> {
        lab.book
            .published(&lab.room_id)
            .unwrap()
            .entries
            .iter()
            .filter_map(|entry| entry.root.clone())
            .collect()
    };
    // The room's own latest message, then a newer reply in its thread.
    let main = lab.message("$main");
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![main, reply], (0, 0)).await;
    lab.count().await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$reply"), json!("$reply"))]
    );
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    assert_eq!(
        crate::account::unread::marker_in_main(&cache, "$reply".try_into().unwrap()).await,
        Some("$main".try_into().unwrap())
    );
    // A newer message of the room's own and a newer reply in a thread read
    // already, by its own receipt.
    let later = lab.message("$later");
    let reply = lab.reply("$read-reply", "$root");
    let thread_receipt = lab.receipt("$read-reply", Some("$root"));
    lab.sync_with(vec![later, reply], (0, 0), None, Some(thread_receipt))
        .await;
    lab.why = Why::Read;
    lab.count().await;
    let threads = unread_threads(&lab);
    assert!(threads.is_empty(), "{threads:?}");
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    assert_eq!(
        lab.read_markers().await[1..],
        [(json!("$later"), json!("$later"))]
    );
    assert_eq!(lab.history_requests().await, 0);
}

/// A room that is behind, whose held events count nothing (a reaction)
/// while the homeserver counts nothing either: Mark as Read still sends a
/// receipt on its newest event, since the room is not known to be read.
#[tokio::test]
async fn mark_room_read_sends_a_receipt_for_a_room_behind_that_counts_nothing() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    lab.ts += 1_000;
    let reaction = json!({
        "type": "m.reaction", "event_id": "$reaction", "sender": OTHER,
        "origin_server_ts": lab.ts, "room_id": lab.room_id,
        "content": { "m.relates_to": {
            "rel_type": "m.annotation", "event_id": "$one", "key": "+1",
        } },
    });
    lab.sync_with(vec![reaction], (0, 0), Some("gap"), None)
        .await;
    let counting = lab.count().await;
    assert!(counting.behind);
    assert_eq!(counting.counts, counts(0, 0));
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    let requests = lab.server.server().received_requests().await.unwrap();
    let marked: Vec<Value> = requests
        .iter()
        .filter(|request| request.url.path().ends_with("/read_markers"))
        .map(|request| serde_json::from_slice(&request.body).unwrap())
        .collect();
    assert_eq!(
        marked
            .iter()
            .map(|body| body["m.read"].clone())
            .collect::<Vec<_>>(),
        vec![json!("$reaction")],
        "no receipt sent: {marked:?}"
    );
}

/// A room read to its newest event, that counts nothing, exactly: Mark as
/// Read still sends the receipt to its newest event, as v1.9.3 did. The
/// count is not asked: a count can stand for an older position, or lag
/// behind what the cache holds.
#[tokio::test]
async fn mark_room_read_sends_a_receipt_whatever_the_count_says() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert!(!counting.behind);
    assert_eq!(counting.counts, counts(0, 0));
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    let requests = lab.server.server().received_requests().await.unwrap();
    let marked: Vec<Value> = requests
        .iter()
        .filter(|request| request.url.path().ends_with("/read_markers"))
        .map(|request| serde_json::from_slice(&request.body).unwrap())
        .collect();
    assert_eq!(
        marked
            .iter()
            .map(|body| body["m.read"].clone())
            .collect::<Vec<_>>(),
        vec![json!("$one")],
        "no receipt sent: {marked:?}"
    );
}

/// A sync that comes while a count looks at the room, and moves its receipt,
/// waits for that count: it is published as of the syncs before, and the
/// next count as of that sync.
#[tokio::test(flavor = "multi_thread")]
async fn a_sync_waits_for_a_count_looking_at_the_room() {
    let mut lab = Lab::new().await;
    let messages: Vec<Value> = (0..6).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(messages, (6, 0)).await;
    assert_eq!(lab.count().await.counts, counts(6, 0));
    lab.book.publications.lock().unwrap().clear();
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let book = lab.book.clone();
    let room = lab.room();
    let rules = lab.rules.clone();
    let held = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    let receipt = lab.receipt("$m0", None);
    let sync = lab.sync_with_aside(vec![], (5, 0), Some(receipt)).await;
    assert!(!sync.is_finished(), "a sync was taken in under a count");
    hold.go.notify_one();
    assert_eq!(held.await.unwrap().counts, counts(6, 0));
    sync.await.unwrap();
    assert_eq!(lab.count().await.counts, counts(5, 0));
    let publications = lab.book.publications.lock().unwrap().clone();
    assert_eq!(publications, vec![counts(6, 0), counts(5, 0)]);
}

/// An edit of a read message by the account's friend that names the
/// account, counted and kept; after a gap, a replacement of the message by
/// someone else, which may not replace it, leaves the mention counted.
#[tokio::test]
async fn a_replacement_by_someone_else_leaves_a_kept_mention() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let edit = lab.edit_from(FRIEND, "$edit", "$original", true);
    // The homeserver's default rules suppress edits: it counts nothing.
    lab.sync(vec![edit], (0, 0)).await;
    assert_eq!(lab.count().await.counts.mentions, 1);
    lab.book.pacer().set_open(false);
    // What the device held is gone (the edit with it).
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let other = lab.edit_from(OTHER, "$other", "$original", false);
    lab.history("gap", vec![], Some("older")).await;
    // The homeserver's own count shows no mention: what shows is the
    // ledger's.
    lab.sync_with(vec![other], (0, 0), Some("gap"), None).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    lab.assert_never_back();
}

/// An edit of a read message that adds one of the account's keywords
/// counts while the edit before it is not known; once the history brings
/// that earlier edit, which had the keyword already, the later one adds
/// nothing.
#[tokio::test]
async fn an_edit_is_worked_out_again_when_an_earlier_one_arrives() {
    let mut lab = Lab::new().await;
    lab.rules = Arc::new(Rules::new(UnreadRules {
        keywords: vec!["banana".to_owned()],
        ..UnreadRules::default()
    }));
    let original = lab.message("$original");
    lab.sync(vec![original], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    // Read up to a first edit the device has not got, and a second edit
    // after it.
    let first = lab.edit_saying("$first", "$original", "banana bread");
    let second = lab.edit_saying("$second", "$original", "banana bread!");
    lab.history("gap", vec![first], Some("older")).await;
    lab.history("older", vec![], None).await;
    lab.book.pacer().set_open(false);
    let receipt = lab.receipt("$first", None);
    // The homeserver's default rules suppress edits: it counts nothing.
    lab.sync_with(vec![second], (0, 0), Some("gap"), Some(receipt))
        .await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert!(counting.behind);
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    lab.book.pacer().set_open(true);
    let counting = lab.settle().await;
    assert_eq!(counting.counts, counts(0, 0), "{:?}", counting.entries);
}

/// The rules change while the driver counts a room by the old ones: that
/// count is not published, the one by the new rules is.
#[tokio::test(flavor = "multi_thread")]
async fn a_count_by_rules_changed_meanwhile_is_not_published() {
    let mut lab = Lab::new().await;
    let (rules, driver) = lab.drive_with_rules();
    // The driver's first pass over every room.
    tokio::time::sleep(Duration::from_millis(300)).await;
    lab.book.publications.lock().unwrap().clear();
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let one = lab.message_from(
        FRIEND,
        "$one",
        json!({ "msgtype": "m.text", "body": "banana split" }),
    );
    lab.sync(vec![one], (1, 0)).await;
    hold.reached.notified().await;
    rules
        .send(Arc::new(Rules::new(UnreadRules {
            keywords: vec!["banana".to_owned()],
            ..UnreadRules::default()
        })))
        .unwrap();
    hold.go.notify_one();
    tokio::time::sleep(Duration::from_millis(500)).await;
    driver.abort();
    let publications = lab.book.publications.lock().unwrap().clone();
    assert!(
        !publications.is_empty() && publications.iter().all(|counts| counts.mentions == 1),
        "{publications:?}"
    );
}

/// A count waits for the room's ledger behind another while the account
/// leaves the room: neither publishes anything for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_count_waiting_for_a_room_left_meanwhile_publishes_nothing() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    assert_eq!(lab.count().await.counts, counts(1, 0));
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let spawn_count = |lab: &Lab| {
        let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
        tokio::spawn(async move { book.count(&room, &rules).await })
    };
    let first = spawn_count(&lab);
    hold.reached.notified().await;
    let ledger = lab.book.ledger(&lab.room_id);
    let second = spawn_count(&lab);
    while Arc::strong_count(&ledger) < 4 {
        tokio::task::yield_now().await;
    }
    drop(ledger);
    // The account leaves, in a sync that waits for the first count; the
    // driver forgets the room.
    let me = lab.me();
    let leave = json!({ "leave": { lab.room_id.as_str(): {
        "timeline": { "events": [{
            "type": "m.room.member", "state_key": me, "sender": me,
            "event_id": "$my-leave", "origin_server_ts": lab.ts + 1,
            "content": { "membership": "leave" },
        }] },
    } } });
    let sync = lab.sync_aside(leave).await;
    let room_id = lab.room_id.clone();
    lab.book.forget(&room_id);
    hold.go.notify_one();
    first.await.unwrap();
    second.await.unwrap();
    sync.await.unwrap();
    assert_ne!(lab.room().state(), matrix_sdk::RoomState::Joined);
    assert!(
        lab.book.published(&room_id).is_none(),
        "a room left was published"
    );
}

/// The room read as a whole on a message, and exact up to a newer one;
/// after a gap, the history brings a thread reply after that newer message
/// whose sender's clock is behind the read message's: it is unread, by its
/// place in the timeline.
#[tokio::test]
async fn a_reply_found_filling_a_gap_goes_by_its_place() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let read = lab.message("$read");
    let read_ts = lab.ts;
    lab.sync(vec![root, read], (2, 0)).await;
    let receipt = lab.receipt("$read", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let newer = lab.message("$newer");
    lab.sync(vec![newer.clone()], (1, 0)).await;
    assert_eq!(lab.count().await.counts, counts(1, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let mut reply = lab.reply("$reply", "$root");
    reply["origin_server_ts"] = json!(read_ts - 500);
    let next = lab.message("$next");
    lab.history("gap", vec![reply, newer], Some("older")).await;
    lab.endless_history().await;
    lab.sync_with(vec![next], (3, 0), Some("gap"), None).await;
    let counting = lab.settle().await;
    assert_eq!(counting.counts, counts(3, 0), "{:?}", counting.entries);
}

/// Something in a timeline that never ends (a build that hangs) holds
/// history only for a while.
#[tokio::test]
async fn a_hold_that_never_ends_holds_history_for_a_while() {
    let mut pacer = super::Pacer::new(Duration::ZERO, tokio::sync::broadcast::channel(4).0);
    pacer.hold_at_most = Duration::from_millis(200);
    let pacer = Arc::new(pacer);
    let _acting = pacer.acting();
    let room_id = owned_room_id!("!room:example.org");
    let turn = tokio::time::timeout(Duration::from_secs(3), pacer.turn(&room_id, 0)).await;
    assert!(turn.is_ok(), "held for good");
}

/// Rooms with newer activity keep coming: a room that waited long enough
/// gets its turn all the same.
#[tokio::test(flavor = "multi_thread")]
async fn a_page_that_waited_long_goes_ahead_of_newer_activity() {
    let mut pacer = super::Pacer::new(
        Duration::from_millis(20),
        tokio::sync::broadcast::channel(4).0,
    );
    pacer.waits_at_most = Duration::from_millis(200);
    let pacer = Arc::new(pacer);
    let busy: Vec<_> = (0..3)
        .map(|index| {
            let pacer = pacer.clone();
            let room_id = OwnedRoomId::try_from(format!("!busy{index}:example.org")).unwrap();
            tokio::spawn(async move {
                loop {
                    drop(pacer.turn(&room_id, 10).await);
                }
            })
        })
        .collect();
    tokio::time::sleep(Duration::from_millis(50)).await;
    let room_id = owned_room_id!("!quiet:example.org");
    let quiet = tokio::time::timeout(Duration::from_secs(3), pacer.turn(&room_id, 0)).await;
    for task in busy {
        task.abort();
    }
    assert!(quiet.is_ok(), "the quiet room never got its turn");
}

/// A response leaves the homeserver's counts out, or one of them: a room
/// not yet exact keeps the homeserver's numbers it left out, each apart. A
/// lower number after a redaction is taken.
#[tokio::test]
async fn a_room_keeps_the_homeservers_count_through_a_response_without_it() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    lab.sync_given(vec![], json!({}), None, None).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    // The highlights left out: the mention stays.
    let three = lab.message("$three");
    lab.sync_given(vec![three], json!({ "notification_count": 4 }), None, None)
        .await;
    assert_eq!(lab.count().await.counts, counts(4, 1));
    // A redaction: the homeserver counts one less, and so does the room.
    let redaction = lab.redaction("$redaction", "$three");
    lab.sync_with(vec![redaction], (3, 1), None, None).await;
    lab.why = Why::Redacted;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    lab.assert_never_back();
}

/// A count the homeserver left out (a zero from the SDK) while a redaction
/// arrives: the redaction makes nothing of the zero, and a mention the
/// homeserver counted stays.
#[tokio::test]
async fn a_redaction_during_a_count_left_out_keeps_the_homeservers_mention() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    // A redaction of a message read long ago, in a response without counts.
    let redaction = lab.redaction("$redaction", "$one");
    lab.sync_given(vec![redaction], json!({}), None, None).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    lab.assert_never_back();
}

/// A zero the homeserver gives is its count, also while the room was read
/// nowhere: the room no longer shows its old number, only what the events
/// give.
#[tokio::test]
async fn a_zero_the_homeserver_gives_clears_its_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    // The highlight given as zero, the notifications left out.
    lab.sync_given(vec![], json!({ "highlight_count": 0 }), None, None)
        .await;
    lab.why = Why::Server;
    assert_eq!(lab.count().await.counts, counts(3, 0));
    lab.sync_with(vec![], (0, 0), None, None).await;
    lab.why = Why::Server;
    let counting = lab.count().await;
    assert!(counting.behind);
    assert_eq!(counting.counts, counts(1, 0));
    lab.assert_never_back();
}

/// The room is read on another device up to a message this device does
/// not hold: the stored receipt for the room as a whole moves, and the
/// homeserver's counts drop to nothing with it. The room no longer shows
/// the homeserver's old number; the message held after the gap stays
/// unread, since nothing tells whether the receipt's event is before it or
/// after it.
#[tokio::test]
async fn a_read_elsewhere_clears_the_homeservers_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    lab.endless_history().await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    let receipt = lab.receipt("$elsewhere", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert_eq!(counting.counts, counts(1, 0));
}

/// An edit by someone else of a read message this device no longer holds,
/// naming the user: as in v1.9.3 it counts on its own content, but nothing
/// tells who wrote the message, so its sender is never kept as the
/// message's. Once the message is fetched back, the chain judges again: the
/// other sender's edit gives nothing, the message's sender's own counts,
/// kept as theirs.
#[tokio::test]
async fn an_edit_without_its_message_never_gives_the_kept_sender() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original.clone()], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.book.pacer().set_open(false);
    let wrong = lab.edit_from(OTHER, "$wrong", "$original", true);
    lab.sync_with(vec![wrong], (0, 0), Some("gap"), None).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    assert!(
        counting.entries.iter().all(|entry| entry.unknown_author),
        "{:?}",
        counting.entries
    );
    let valid = lab.edit_from(FRIEND, "$valid", "$original", true);
    lab.sync(vec![valid], (0, 0)).await;
    lab.history("gap", vec![original], None).await;
    lab.book.pacer().set_open(true);
    let counting = lab.settle().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    let kept: Vec<_> = counting
        .entries
        .iter()
        .filter_map(|entry| entry.edit.as_ref().map(|(sender, _)| sender.as_str()))
        .collect();
    assert_eq!(kept, [FRIEND]);
}

/// A read message gets two edits in one batch: a valid one by its sender
/// that names the user, and a newer one by someone else, which may not
/// replace it. What is kept for the message is its author's: after a gap,
/// the author's next edit, which no longer names the user, replaces it at
/// once, judged on its own content as v1.9.3 judged an edit of a message it
/// did not have, and again once the message is held.
#[tokio::test]
async fn a_rejected_edit_in_a_batch_never_gives_the_kept_sender() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original.clone()], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    let valid = lab.edit_from(FRIEND, "$valid", "$original", true);
    let rejected = lab.edit_from(OTHER, "$rejected", "$original", false);
    // The homeserver's default rules suppress edits: it counts nothing.
    lab.sync(vec![valid, rejected], (0, 0)).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    let kept = counting
        .entries
        .iter()
        .find(|entry| entry.id == "$original")
        .and_then(|entry| entry.edit.as_ref())
        .map(|(sender, _)| sender.clone());
    assert_eq!(kept.as_deref(), Some(FRIEND), "{:?}", counting.entries);
    lab.book.pacer().set_open(false);
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let unsaid = lab.edit_from(FRIEND, "$unsaid", "$original", false);
    lab.sync_with(vec![unsaid], (0, 0), Some("gap"), None).await;
    // The message is not held, but the edit is its kept author's: it
    // takes the mention out.
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 0, "{:?}", counting.entries);
    lab.history("gap", vec![original], None).await;
    lab.book.pacer().set_open(true);
    let counting = lab.settle().await;
    assert_eq!(counting.counts.mentions, 0, "{:?}", counting.entries);
}

/// A thousand rooms wait for a page at once: each turn finds the page that
/// goes first without a pass over every page waiting, so all of them get
/// theirs in a moment.
#[tokio::test(flavor = "multi_thread")]
async fn a_thousand_rooms_waiting_get_their_turns_quickly() {
    let pacer = Arc::new(super::Pacer::new(
        Duration::ZERO,
        tokio::sync::broadcast::channel(4).0,
    ));
    pacer.set_open(false);
    let waiters: Vec<_> = (0..1000u64)
        .map(|index| {
            let pacer = pacer.clone();
            let room_id = OwnedRoomId::try_from(format!("!r{index}:example.org")).unwrap();
            tokio::spawn(async move { drop(pacer.turn(&room_id, index).await) })
        })
        .collect();
    while pacer.waiting.lock().unwrap().len() < 1000 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let started = std::time::Instant::now();
    pacer.set_open(true);
    for waiter in waiters {
        waiter.await.unwrap();
    }
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "took {:?}",
        started.elapsed()
    );
}

/// A page of history under way when its room is left, or the account
/// stops: its worker stops, and the SDK's request for the page with it
/// (the room's pagination is idle again long before the homeserver would
/// answer, and no other request follows).
#[tokio::test(flavor = "multi_thread")]
async fn a_page_under_way_stops_with_its_room_and_with_the_account() {
    for account in [false, true] {
        let mut lab = Lab::new().await;
        let one = lab.message("$one");
        lab.sync(vec![one], (1, 0)).await;
        let receipt = lab.receipt("$one", None);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        lab.why = Why::Read;
        assert_eq!(lab.count().await.counts, counts(0, 0));
        lab.client
            .event_cache()
            .unwrap()
            .clear_all_rooms()
            .await
            .unwrap();
        lab.slow_endless_history(Duration::from_secs(3)).await;
        let two = lab.message("$two");
        lab.sync_with(vec![two], (1, 0), Some("gap"), None).await;
        assert!(lab.count().await.behind);
        let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
        let pagination = cache.pagination();
        let mut status = pagination.status();
        let paginating = tokio::time::timeout(Duration::from_secs(2), async {
            while !matches!(status.get(), PaginationStatus::Paginating) {
                status.next().await;
            }
        })
        .await;
        assert!(paginating.is_ok(), "no page under way");
        if account {
            lab.book.stop();
        } else {
            let room_id = lab.room_id.clone();
            lab.book.forget(&room_id);
        }
        assert!(lab.book.chases.workers().is_empty());
        let idle = tokio::time::timeout(Duration::from_millis(500), async {
            while matches!(status.get(), PaginationStatus::Paginating) {
                status.next().await;
            }
        })
        .await;
        assert!(idle.is_ok(), "the request went on (account: {account})");
        // The homeserver records a request once it answered it, if it did:
        // never more than the one under way.
        tokio::time::sleep(Duration::from_millis(3500)).await;
        assert!(lab.history_requests().await <= 1, "account: {account}");
    }
}

/// A room's worker holds the room's event cache: it stops with the
/// account, also while it waits for its turn.
#[tokio::test(flavor = "multi_thread")]
async fn paging_back_stops_with_the_account() {
    let mut lab = Lab::with_join(false).await;
    // History waits: the room list has not settled.
    lab.book.pacer().set_open(false);
    let newest = lab.message("$newest");
    lab.history("gap", vec![], None).await;
    lab.sync_with(vec![newest], (0, 0), Some("gap"), None).await;
    let counting = lab.count().await;
    assert!(counting.behind);
    let chases = lab.book.chases_watched();
    assert!(!chases.is_empty(), "no worker waits its turn");
    lab.book.stop();
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(chases.iter().all(|chase| chase.is_finished()));
}

/// A count reads the room's receipts from the store once, and a receipt
/// that moved since the last count is found by it.
#[tokio::test]
async fn a_count_reads_the_receipts_once_and_finds_one_that_moved() {
    use std::sync::atomic::Ordering::Relaxed;
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.mention("$two");
    lab.sync(vec![one, two], (2, 1)).await;
    let reads = |lab: &Lab| lab.book.receipt_reads.load(Relaxed);
    assert_eq!(lab.count().await.counts, counts(2, 1));
    assert_eq!(reads(&lab), 1);
    let three = lab.message("$three");
    lab.sync(vec![three], (3, 1)).await;
    assert_eq!(lab.count().await.counts, counts(3, 1));
    assert_eq!(reads(&lab), 2);
    // Read elsewhere up to the mention, with no count in between.
    let receipt = lab.receipt("$two", None);
    lab.sync_with(vec![], (1, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(1, 0));
    assert_eq!(reads(&lab), 3);
    lab.assert_never_back();
}

/// A homeserver may send a room's state again with each update of the room:
/// the account's name and the room's power levels are read from the store
/// again only for a state event the matcher has not seen.
#[tokio::test]
async fn state_sent_again_keeps_the_name_and_the_power_levels() {
    let mut lab = Lab::new().await;
    let me = lab.client.user_id().unwrap().to_owned();
    let room_id = lab.room_id.clone();
    let book = lab.book.clone();
    let mut updates = lab.client.subscribe_to_all_room_updates();
    lab.count().await;
    assert_eq!(book.matcher.knows(&room_id), (true, true));
    // The room's state, new to the matcher: both are read again.
    let state = lab.joined_room(true);
    lab.apply(state.clone()).await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert_eq!(book.matcher.knows(&room_id), (false, false));
    lab.count().await;
    assert_eq!(book.matcher.knows(&room_id), (true, true));
    // The same state again: both are kept.
    lab.apply(state).await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert_eq!(book.matcher.knows(&room_id), (true, true));
    // New power levels: those are read again, the name is kept.
    let power = json!({
        "type": "m.room.power_levels", "state_key": "", "sender": FRIEND,
        "event_id": "$power-2", "origin_server_ts": 9,
        "content": { "users": { FRIEND: 100, OTHER: 50 } },
    });
    lab.apply(json!({
        "state": { "events": [power] },
        "timeline": { "events": [], "limited": false },
    }))
    .await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert_eq!(book.matcher.knows(&room_id), (true, false));
    // A new member event of the account in the timeline: its name is read
    // again.
    lab.count().await;
    let renamed = member(me.as_str(), "$my-rename", 10);
    lab.apply(json!({ "timeline": { "events": [renamed], "limited": false } }))
        .await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert_eq!(book.matcher.knows(&room_id), (false, true));
}

/// A count waits for a sync applied whole: while one is taken in (its room
/// infos and receipts before its events), a count started meanwhile counts
/// only once it is applied. A sync that reads the one unread message and
/// brings a new one leaves every count at 1, and the room never shows 0 in
/// between.
#[tokio::test]
async fn a_count_waits_for_the_sync_being_taken_in() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    assert_eq!(lab.count().await.counts, counts(1, 0));
    lab.book.publications.lock().unwrap().clear();
    // A sync is being taken in.
    let held = lab.client.applying_sync().await;
    let count = {
        let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
        tokio::spawn(async move { book.count(&room, &rules).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    assert!(!count.is_finished(), "counted while a sync was taken in");
    assert_eq!(lab.book.publications.lock().unwrap().len(), 0);
    // The next one reads $one and brings $two.
    let two = lab.message("$two");
    let receipt = lab.receipt("$one", None);
    let sync = lab.sync_with_aside(vec![two], (1, 0), Some(receipt)).await;
    held.commit();
    assert_eq!(count.await.unwrap().counts, counts(1, 0));
    sync.await.unwrap();
    assert_eq!(lab.count().await.counts, counts(1, 0));
    let publications = lab.book.publications.lock().unwrap().clone();
    assert!(
        publications.iter().all(|counts| counts.messages == 1),
        "{publications:?}"
    );
}

/// The account's name in the room is the display name of its member event
/// there: a message that says it counts as a mention.
#[tokio::test]
async fn a_message_saying_the_accounts_name_in_the_room_is_a_mention() {
    let mut lab = Lab::new().await;
    let me = lab.me();
    let renamed = json!({
        "type": "m.room.member", "state_key": me, "sender": me,
        "event_id": "$my-rename", "origin_server_ts": 6,
        "content": { "membership": "join", "displayname": "Quinn" },
    });
    lab.apply(json!({ "timeline": { "events": [renamed], "limited": false } }))
        .await;
    // As a sync's member event of the account has it forgotten.
    lab.book.matcher.forget_name(&lab.room_id);
    let call = lab.message_from(
        FRIEND,
        "$call",
        json!({ "msgtype": "m.text", "body": "Quinn, look at this" }),
    );
    lab.sync(vec![call], (1, 1)).await;
    assert_eq!(lab.count().await.counts, counts(1, 1));
}

/// A message not decrypted yet counts once among the room's unread
/// messages: the homeserver's count already covers it.
#[tokio::test]
async fn a_message_not_decrypted_yet_counts_once() {
    let mut lab = Lab::new().await;
    let me = lab.me();
    lab.apply(json!({
        "state": { "events": [{
            "type": "m.room.encryption", "state_key": "", "sender": me,
            "event_id": "$encryption", "origin_server_ts": 6,
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }] },
    }))
    .await;
    lab.ts += 1_000;
    let sealed = json!({
        "type": "m.room.encrypted",
        "event_id": "$sealed",
        "sender": FRIEND,
        "origin_server_ts": lab.ts,
        "room_id": lab.room_id,
        "content": {
            "algorithm": "m.megolm.v1.aes-sha2",
            "ciphertext": "AwgAEhAA",
            "sender_key": "c2VuZGVy",
            "device_id": "FRIENDDEVICE",
            "session_id": "c2Vzc2lvbg",
        },
    });
    lab.sync(vec![sealed], (1, 0)).await;
    lab.count().await;
    let raw = lab.book.published(&lab.room_id).unwrap();
    let unread = super::as_unread(&lab.rules, &lab.room(), &raw);
    // One unread message, which an encrypted room shows without a number
    // by default.
    assert_eq!((unread.messages, unread.notifications), (1, 0), "{raw:?}");
}

/// Mark as Read on a device that holds nothing of the room but a thread
/// reply of the account's own, across a gap: the reply notifies nothing, so
/// no thread has anything unread to read, and nothing is sent, for one room
/// or for a list of them.
#[tokio::test]
async fn mark_room_read_sends_nothing_for_an_own_thread_reply_across_a_gap() {
    let mut lab = Lab::new().await;
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let own = lab.room().own_user_id().to_string();
    let reply = lab.message_from(
        &own,
        "$reply",
        json!({
            "msgtype": "m.text",
            "body": "about that",
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": "$root",
                "is_falling_back": true,
                "m.in_reply_to": { "event_id": "$root" },
            },
        }),
    );
    lab.sync_with(vec![reply], (1, 0), Some("gap"), None).await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    crate::account::spaces::mark_read(&lab.room(), false, true)
        .await
        .unwrap();
    assert_eq!(lab.read_markers().await, vec![]);
}

/// The fully-read marker alone, moved on another device, reads the room's
/// own timeline up to its event, as v1.9.3's `isLocallyUnread` had it; the
/// thread replies after it go by their receipts and stay unread.
#[tokio::test]
async fn a_fully_read_marker_alone_reads_the_rooms_own_timeline_up_to_it() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![root], (0, 0), None, Some(receipt)).await;
    let a = lab.message("$a");
    let b = lab.message("$b");
    let reply = lab.reply("$reply", "$root");
    let c = lab.message("$c");
    lab.sync(vec![a, b, reply, c], (4, 0)).await;
    let ids = |counting: &Counting| -> Vec<String> {
        counting
            .entries
            .iter()
            .map(|entry| entry.id.to_string())
            .collect()
    };
    assert_eq!(ids(&lab.count().await), ["$a", "$b", "$reply", "$c"]);
    lab.apply(json!({
        "account_data": { "events": [
            { "type": "m.fully_read", "content": { "event_id": "$b" } },
        ] },
    }))
    .await;
    lab.why = Why::Read;
    assert_eq!(ids(&lab.count().await), ["$reply", "$c"]);
}

/// A receipt of the account's own for the room as a whole, alone in a sync
/// that leaves the homeserver's counts out, retires the counts it gave
/// before: they were counted from where the room was read before. The room
/// shows what its events give until the homeserver counts again.
#[tokio::test]
async fn a_receipt_alone_retires_what_the_homeserver_counted_before() {
    let mut lab = Lab::new().await;
    let message = lab.message("$m");
    lab.sync_with(vec![message], (8, 0), Some("gap"), None)
        .await;
    let counting = lab.count().await;
    assert_eq!(counting.server.notifications, Some(8));
    let receipt = lab.receipt("$m", None);
    lab.sync_given(vec![], json!({}), None, Some(receipt)).await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert_eq!(counting.server.notifications, None);
    assert_eq!(counting.counts, counts(0, 0));
    // Counted again: taken as given.
    lab.sync(vec![], (2, 0)).await;
    assert_eq!(lab.count().await.server.notifications, Some(2));
}

/// v1.9.3's own fixture: the room's own timeline fully read by its marker,
/// and a mention in a thread this device has not loaded. The room is not
/// held back to its receipt, so a thread may be unknown yet: what the
/// homeserver counted stands, a highlighted 1.
#[tokio::test]
async fn an_unloaded_thread_mention_shows_while_the_main_timeline_is_fully_read() {
    let mut lab = Lab::new().await;
    let message = lab.message("$m");
    lab.apply(json!({
        "timeline": { "events": [message], "limited": true, "prev_batch": "gap" },
        "account_data": { "events": [
            { "type": "m.fully_read", "content": { "event_id": "$m" } },
        ] },
        "unread_notifications": { "notification_count": 1, "highlight_count": 1 },
    }))
    .await;
    let counting = lab.count().await;
    assert_eq!(
        counting.unknown,
        Unknown {
            total: 1,
            highlight: 1
        }
    );
    assert!(!counting.latest_unread);
}

/// v1.9.3's guard on the room's own residual: with everything held back to
/// the receipt and the fully-read marker on the newest message, what the
/// homeserver still counts is not added.
#[tokio::test]
async fn a_room_held_back_and_fully_read_adds_nothing_the_homeserver_counts() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![root], (0, 0), None, Some(receipt)).await;
    let message = lab.message("$m");
    lab.apply(json!({
        "timeline": { "events": [message] },
        "account_data": { "events": [
            { "type": "m.fully_read", "content": { "event_id": "$m" } },
        ] },
        "unread_notifications": { "notification_count": 3, "highlight_count": 0 },
    }))
    .await;
    let counting = lab.count().await;
    assert_eq!(counting.unknown, Unknown::default());
    assert!(counting.entries.is_empty(), "{:?}", counting.entries);
    assert!(!counting.latest_unread);
}

/// v1.9.3's `roomHaveUnread`: the newest message of the room's own
/// timeline, unread until a receipt, the fully-read marker or a message of
/// the account's own passes it; a thread reply or a reaction after it does
/// not count.
#[tokio::test]
async fn the_newest_message_of_the_rooms_own_timeline_says_whether_it_is_unread() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![root], (0, 0), None, Some(receipt)).await;
    assert!(!lab.count().await.latest_unread);
    let message = lab.message("$m");
    lab.sync(vec![message], (1, 0)).await;
    assert!(lab.count().await.latest_unread);
    let reply = lab.reply("$reply", "$root");
    let receipt = lab.receipt("$m", None);
    lab.sync_with(vec![reply], (1, 0), None, Some(receipt))
        .await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert!(!counting.latest_unread);
    // The reply is unread all the same.
    assert_eq!(counting.entries.len(), 1);
}

/// v1.9.3's edits of a message not held: a mention counts where both the
/// edit's own `m.mentions` and its replacement name the user; a keyword
/// needs the text before, so it counts nothing until the message is there.
#[tokio::test]
async fn an_edit_without_its_message_counts_on_its_own_content() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![root], (0, 0), None, Some(receipt)).await;
    let me = lab.me();
    // Names the user in its replacement only: not explicit in the edit.
    let quiet = lab.message_from(
        FRIEND,
        "$quiet",
        json!({
            "msgtype": "m.text",
            "body": "* hello",
            "m.new_content": {
                "msgtype": "m.text",
                "body": "hello",
                "m.mentions": { "user_ids": [me] },
            },
            "m.relates_to": { "rel_type": "m.replace", "event_id": "$gone" },
        }),
    );
    lab.sync(vec![quiet], (0, 0)).await;
    assert_eq!(lab.count().await.counts.mentions, 0);
    let named = lab.edit_from(FRIEND, "$named", "$gone-too", true);
    lab.sync(vec![named], (0, 0)).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
}

/// The cold login: until the page shows its first room list, nothing is
/// counted (no room's receipts read from the store, nothing published) and
/// no history is fetched, while syncs go on; once it does, both start.
#[tokio::test]
async fn nothing_is_counted_or_fetched_before_the_list_is_shown() {
    use std::sync::atomic::Ordering::Relaxed;
    let mut lab = Lab::new().await;
    lab.endless_history().await;
    let pacer = lab.book.pacer().clone();
    pacer.close_for_login();
    let opener = tokio::spawn({
        let pacer = pacer.clone();
        let client = lab.client.clone();
        async move { super::open_when_shown(pacer, &client, std::future::pending()).await }
    });
    let driver = lab.drive();
    let one = lab.message("$one");
    lab.sync_with(vec![one], (3, 0), Some("gap"), None).await;
    let two = lab.message("$two");
    lab.sync(vec![two], (4, 0)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        lab.book.receipt_reads.load(Relaxed),
        0,
        "a room's receipts were read"
    );
    assert!(
        lab.book.publications.lock().unwrap().is_empty(),
        "a count was published"
    );
    assert_eq!(lab.history_requests().await, 0, "history was fetched");
    pacer.list_shown();
    opener.await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(
        lab.book.receipt_reads.load(Relaxed) > 0,
        "nothing was counted"
    );
    assert!(
        lab.book.published(&lab.room_id).is_some(),
        "nothing was published"
    );
    assert!(lab.history_requests().await > 0, "no history was fetched");
    driver.abort();
}

/// Two tabs view the room: one closing leaves it open, and nothing is
/// fetched for it; once the last closes, its history is.
#[tokio::test]
async fn a_room_open_in_two_tabs_is_paged_back_once_both_close() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one.clone()], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let two = lab.message("$two");
    let three = lab.message("$three");
    lab.history("gap", vec![two, one], Some("older")).await;
    lab.sync_with(vec![three], (2, 0), Some("gap"), None).await;
    let first = lab.book.pacer().viewing(&lab.room_id);
    let second = lab.book.pacer().viewing(&lab.room_id);
    assert!(lab.count().await.behind);
    drop(first);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(lab.count().await.behind, "a room still open was paged back");
    assert_eq!(lab.history_requests().await, 0);
    drop(second);
    assert_eq!(lab.settle().await.counts, counts(2, 0));
    lab.assert_never_back();
}

/// A receipt for one thread while everything after the room's receipt is
/// held: that thread's replies are read, the room's own messages and the
/// other threads' stay, and nothing the homeserver counted is added.
#[tokio::test]
async fn a_thread_receipt_reads_only_its_thread() {
    let mut lab = Lab::new().await;
    let a = lab.message("$a");
    let b = lab.message("$b");
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![a, b], (0, 0), None, Some(receipt)).await;
    let m = lab.message("$m");
    let ra = lab.reply("$ra", "$a");
    let rb = lab.reply("$rb", "$b");
    lab.sync(vec![m, ra, rb], (3, 0)).await;
    let ids = |counting: &Counting| -> Vec<String> {
        counting
            .entries
            .iter()
            .map(|entry| entry.id.to_string())
            .collect()
    };
    assert_eq!(ids(&lab.count().await), ["$m", "$ra", "$rb"]);
    let receipt = lab.receipt("$ra", Some("$a"));
    lab.sync_given(vec![], json!({}), None, Some(receipt)).await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$m", "$rb"]);
    assert_eq!(counting.unknown, Unknown::default());
}

/// v1.9.3's fixture as it gave it: the room's own timeline read by a receipt
/// for it alone, held, and a mention in a thread this device has not
/// loaded. Nothing tells which thread, so what the homeserver counts
/// stands: a highlighted 1.
#[tokio::test]
async fn an_unloaded_thread_mention_shows_beside_a_receipt_for_the_rooms_own_timeline() {
    let mut lab = Lab::new().await;
    let message = lab.message("$m");
    let receipt = lab.receipt("$m", Some("main"));
    lab.sync_with(vec![message], (1, 1), Some("gap"), Some(receipt))
        .await;
    let counting = lab.count().await;
    assert_eq!(
        counting.unknown,
        Unknown {
            total: 1,
            highlight: 1
        },
        "{:?}",
        counting.entries
    );
    assert!(!counting.latest_unread);
}

/// A thread reply the homeserver counted, read by the thread's own receipt
/// before the homeserver's counts change: the room shows nothing in its
/// place, not the homeserver's old count as something unaccounted for.
#[tokio::test]
async fn a_thread_read_before_the_homeserver_counts_it_shows_nothing_in_its_place() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let receipt = lab.receipt("$root", Some("main"));
    lab.sync_with(vec![root], (0, 0), Some("gap"), Some(receipt))
        .await;
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![reply], (1, 0)).await;
    let counting = lab.count().await;
    let ids: Vec<String> = counting
        .entries
        .iter()
        .map(|entry| entry.id.to_string())
        .collect();
    assert_eq!(ids, ["$reply"]);
    assert_eq!(counting.unknown, Unknown::default());
    // The thread is read; the next response leaves the counts out.
    let receipt = lab.receipt("$reply", Some("$root"));
    lab.sync_given(vec![], json!({}), None, Some(receipt)).await;
    lab.why = Why::Read;
    let counting = lab.count().await;
    assert!(counting.entries.is_empty(), "{:?}", counting.entries);
    assert_eq!(counting.unknown, Unknown::default());
    assert_eq!(counting.counts, counts(0, 0));
    // The homeserver catches up.
    lab.sync(vec![], (0, 0)).await;
    let counting = lab.count().await;
    assert_eq!(counting.unknown, Unknown::default());
    assert_eq!(counting.counts, counts(0, 0));
}

/// Mark as Read, as v1.9.3 chose its target: a thread whose newest reply
/// is the account's own was read with it, and gives no target; between the
/// room's own newest message and a thread's newest reply, the later by time
/// is the target, the reply ordered after the message but stamped earlier
/// not.
#[tokio::test]
async fn mark_room_read_goes_by_own_replies_and_by_the_timelines_order() {
    let mut lab = Lab::new().await;
    let a = lab.message("$a");
    let b = lab.message("$b");
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![a, b], (0, 0), None, Some(receipt)).await;
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let me = lab.me().to_string();
    // Thread $a: a reply, then the account's own; then the room's own
    // newest message.
    let friends = lab.reply("$friends", "$a");
    let mut mine = lab.reply("$mine", "$a");
    mine["sender"] = json!(me);
    let main = lab.message("$main");
    lab.sync(vec![friends, mine, main], (1, 0)).await;
    lab.count().await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$main"), json!("$main"))]
    );
    // Thread $b: a reply after the room's newest message, stamped earlier.
    let mut late = lab.reply("$late", "$b");
    late["origin_server_ts"] = json!(1);
    lab.sync(vec![late], (1, 0)).await;
    lab.count().await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    assert_eq!(
        lab.read_markers().await[1..],
        [(json!("$main"), json!("$main"))]
    );
    // And one stamped later: the target.
    let next = lab.reply("$next", "$b");
    lab.sync(vec![next], (1, 0)).await;
    lab.count().await;
    crate::account::spaces::mark_read(&lab.room(), false, false)
        .await
        .unwrap();
    assert_eq!(
        lab.read_markers().await[2..],
        [(json!("$next"), json!("$next"))]
    );
}

/// A message of the room's own timeline after a reply the room was read up
/// to counts, whatever its time says: the receipt is placed by the
/// timeline's order, and a sender's clock behind the reply's hides nothing.
#[tokio::test]
async fn a_message_after_a_read_reply_counts_whatever_its_time() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    let receipt = lab.receipt("$reply", None);
    lab.sync_with(vec![root, reply], (0, 0), None, Some(receipt))
        .await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.why = Why::Nothing;
    let mut late = lab.message("$late");
    late["origin_server_ts"] = json!(1);
    lab.sync_given(vec![late], json!({}), None, None).await;
    assert_eq!(lab.count().await.counts, counts(1, 0));
    lab.assert_never_back();
}

/// Jump to Unread in a room with no fully-read marker goes to the read
/// receipt, as v1.9.3's did, muted or not.
#[tokio::test]
async fn a_room_without_a_marker_jumps_to_its_receipt() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.message("$two");
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![one, two], (1, 0), None, Some(receipt))
        .await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    assert_eq!(
        unread::jump_target(&lab.room(), &cache, None).await,
        Some("$one".try_into().unwrap())
    );
    // A marker goes first.
    assert_eq!(
        unread::jump_target(&lab.room(), &cache, Some("$two".try_into().unwrap())).await,
        Some("$two".try_into().unwrap())
    );
}

/// A marker on a thread reply with nothing of the room's own timeline held
/// before it (its root is beyond a gap): the room's details give no place
/// to jump to.
#[tokio::test]
async fn a_marker_on_a_reply_with_nothing_before_it_has_no_place() {
    let mut lab = Lab::with_join(false).await;
    let reply = lab.reply("$reply", "$far-root");
    lab.sync_with(vec![reply], (1, 0), Some("gap"), None).await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    assert_eq!(
        crate::account::unread::marker_in_main(&cache, "$reply".try_into().unwrap()).await,
        None
    );
}

/// A timeline of a room is never built while a page of the room's history
/// for the counts is under way, and one built before that page knows it
/// came: the counts' pages of the room are counted, and building waits for
/// the page to end.
#[tokio::test(flavor = "multi_thread")]
async fn a_timeline_is_built_between_the_counts_pages_and_knows_of_them() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let room_id = lab.room_id.clone();
    let pacer = lab.book.pacer().clone();
    // Built before any page.
    let (building, before) = pacer.building(&room_id).await;
    drop(building);
    assert_eq!(before, 0);
    lab.slow_endless_history(Duration::from_secs(2)).await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (1, 0), Some("gap"), None).await;
    assert!(lab.count().await.behind);
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let pagination = cache.pagination();
    let mut status = pagination.status();
    let paginating = tokio::time::timeout(Duration::from_secs(2), async {
        while !matches!(status.get(), PaginationStatus::Paginating) {
            status.next().await;
        }
    })
    .await;
    assert!(paginating.is_ok(), "no page under way");
    // A timeline built now waits for the page.
    let started = std::time::Instant::now();
    let (building, after) = pacer.building(&room_id).await;
    assert!(
        !matches!(status.get(), PaginationStatus::Paginating),
        "built while a page was under way"
    );
    assert!(started.elapsed() > Duration::from_millis(500));
    assert!(after > before, "the page was not counted");
    // And no page starts while it is built.
    let pages = pacer.pages_of(&room_id);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(pacer.pages_of(&room_id), pages);
    assert!(!matches!(status.get(), PaginationStatus::Paginating));
    drop(building);
    lab.book.stop();
}

/// The homeserver's count, retired by a read elsewhere, stays retired when
/// the account then writes in the room without the homeserver counting
/// again: the account's own message is where the SDK's read position goes,
/// but it is no receipt. A count given after the read stays as given.
#[tokio::test]
async fn a_count_a_read_retired_stays_retired_after_an_own_message() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.message("$two");
    let given = |n: u64| json!({ "notification_count": n, "highlight_count": 0 });
    lab.sync_given(vec![one, two], given(2), None, None).await;
    assert_eq!(unread::server_counts(&lab.room()).notifications, Some(2));
    // Read on another device: the receipt alone.
    let receipt = lab.receipt("$two", None);
    lab.sync_given(vec![], json!({}), None, Some(receipt)).await;
    assert_eq!(unread::server_counts(&lab.room()).notifications, None);
    // The account writes; the homeserver leaves its count out.
    let me = lab.me();
    let mine = lab.message_from(&me, "$mine", json!({ "msgtype": "m.text", "body": "hi" }));
    lab.sync_given(vec![mine], json!({}), None, None).await;
    assert_eq!(
        lab.room().read_receipts().latest_active.unwrap().event_id,
        "$mine"
    );
    assert_eq!(
        unread::server_counts(&lab.room()).notifications,
        None,
        "a message of the account's own brought back a count a read retired"
    );
    // Counted again from the read: current, and the account's next message
    // leaves it so.
    let three = lab.message("$three");
    lab.sync_given(vec![three], given(1), None, None).await;
    assert_eq!(unread::server_counts(&lab.room()).notifications, Some(1));
    let mine = lab.message_from(&me, "$mine2", json!({ "msgtype": "m.text", "body": "hi" }));
    lab.sync_given(vec![mine], json!({}), None, None).await;
    assert_eq!(unread::server_counts(&lab.room()).notifications, Some(1));
    lab.book.stop();
}

/// A room whose history the counts page back, until a page of it is under
/// way for them, with what tells whether one is.
async fn a_page_for_the_counts_under_way(
    lab: &mut Lab,
    delay: Duration,
) -> (
    matrix_sdk::event_cache::RoomEventCache,
    Arc<matrix_sdk::event_cache::EventCacheDropHandles>,
) {
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.why = Why::Read;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    lab.slow_endless_history(delay).await;
    let two = lab.message("$two");
    lab.sync_with(vec![two], (1, 0), Some("gap"), None).await;
    assert!(lab.count().await.behind);
    let (cache, handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let mut status = cache.pagination().status();
    let paginating = tokio::time::timeout(Duration::from_secs(2), async {
        while !matches!(status.get(), PaginationStatus::Paginating) {
            status.next().await;
        }
    })
    .await;
    assert!(paginating.is_ok(), "no page under way");
    (cache, handles)
}

/// Opening a room whose history the counts are paging back stops that page
/// at once: the timeline is built without waiting for it.
#[tokio::test(flavor = "multi_thread")]
async fn opening_a_room_stops_a_page_its_counts_fetch() {
    let mut lab = Lab::new().await;
    let (cache, _handles) =
        a_page_for_the_counts_under_way(&mut lab, Duration::from_secs(20)).await;
    let status = cache.pagination().status();
    let pacer = lab.book.pacer().clone();
    let viewing = pacer.viewing(&lab.room_id);
    let building = tokio::time::timeout(Duration::from_secs(3), pacer.building(&lab.room_id)).await;
    assert!(
        building.is_ok(),
        "the open room waited for the counts' page"
    );
    assert!(
        !matches!(status.get(), PaginationStatus::Paginating),
        "built while a page was under way"
    );
    drop(building);
    drop(viewing);
    lab.book.stop();
}

/// A page the counts gave up on but the SDK goes on with (it accepted it,
/// or another caller waits for it too) holds the room's turn until it is
/// taken in: a timeline built before would take it in after it was built.
#[tokio::test(flavor = "multi_thread")]
async fn a_page_given_up_holds_the_room_until_it_is_taken_in() {
    let mut lab = Lab::new().await;
    let (cache, _handles) = a_page_for_the_counts_under_way(&mut lab, Duration::from_secs(1)).await;
    let status = cache.pagination().status();
    let pacer = lab.book.pacer().clone();
    // Someone else waits for the same page: it goes on without the counts.
    let pagination = cache.pagination();
    let other = tokio::spawn(async move { pagination.run_backwards_once(20).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let viewing = pacer.viewing(&lab.room_id);
    let (building, _) = pacer.building(&lab.room_id).await;
    assert!(
        !matches!(status.get(), PaginationStatus::Paginating),
        "built while a page was under way"
    );
    assert!(other.is_finished() || other.await.unwrap().is_ok());
    drop(building);
    drop(viewing);
    lab.book.stop();
}

/// A room's state for the list, asked for while its first count holds the
/// syncs back and a sync waits: it is what that count publishes, not what
/// the sync after it brings. Shown before the count, the newer counts would
/// be followed by the older ones.
#[tokio::test]
async fn the_list_waiting_for_a_first_count_shows_what_it_publishes() {
    let mut lab = Lab::new().await;
    let messages: Vec<Value> = (0..6).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(messages, (6, 0)).await;
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
    let held = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    let more: Vec<Value> = (6..9).map(|i| lab.message(&format!("$m{i}"))).collect();
    let sync = lab.sync_with_aside(more, (9, 0), None).await;
    let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
    let listed = tokio::spawn(async move { book.shown(&room, &rules).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!listed.is_finished(), "the list did not wait for the syncs");
    hold.go.notify_one();
    let counted = held.await.unwrap();
    sync.await.unwrap();
    let listed = listed.await.unwrap();
    assert_eq!(counted.server.notifications, Some(6));
    assert_eq!(listed.server, counted.server);
    assert_eq!(listed.counts, counted.counts);
}
