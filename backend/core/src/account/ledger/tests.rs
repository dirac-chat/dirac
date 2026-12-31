//! The rules of the room counts, R1 to R9 in the module's documentation,
//! each against the SDK's own handling of sync responses on a mocked
//! homeserver: events, receipts and the homeserver's counts delivered in the orders that made earlier counts wrong.

use std::{future::Future, sync::Arc, time::Duration};

use dirac_protocol::notifications::UnreadRules;
use matrix_sdk::{
    Client, ThreadingSupport,
    config::SyncSettings,
    ruma::{
        OwnedEventId, OwnedRoomId, OwnedUserId, UserId, owned_device_id, owned_room_id, user_id,
    },
    test_utils::mocks::MatrixMockServer,
};
use serde_json::{Value, json};

use super::{Book, Counting, Driver, Hold, Links, ReadHere, Scope, drive};
use crate::account::{
    unread::{self, Counts, Rules, Threads, Unknown},
    walks::Walk,
};

const FRIEND: &str = "@friend:example.org";
const OTHER: &str = "@other:example.org";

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
    /// Where the client's stores are, for a lab whose device restarts.
    dir: Option<std::path::PathBuf>,
}

impl Drop for Lab {
    fn drop(&mut self) {
        if let Some(dir) = &self.dir {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

impl Lab {
    /// A group room the account has joined, with two others in it, and its
    /// join held: everything after it is held too.
    async fn new() -> Self {
        Self::with_join(true).await
    }

    /// `new`; `held`: whether the device holds the account's own join,
    /// which reads what came before it. Without it, the room's history
    /// before what the syncs bring is not held.
    async fn with_join(held: bool) -> Self {
        // A room of its own, and with it a user (`build`): a walk of a room's
        // history, or of the user's record, that failed holds back the next
        // one in the whole process.
        static ROOMS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let room = ROOMS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let room_id = format!("!room{room}:example.org").try_into().unwrap();
        Self::build(held, None, room_id).await
    }

    /// `new`, with the client's stores on disk under `name`, in the room
    /// `room_id`, and the book restored and keeping records as an account
    /// that starts: its device can restart (`restart`).
    async fn on_disk(name: &str, room_id: OwnedRoomId) -> Self {
        Self::on_disk_held(name, room_id, true).await
    }

    /// `on_disk`; `held` as in `with_join`.
    async fn on_disk_held(name: &str, room_id: OwnedRoomId, held: bool) -> Self {
        let dir = std::env::temp_dir().join(format!("dirac-ledger-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let lab = Self::build(held, Some(dir), room_id).await;
        lab.book.restore(&lab.client, &lab.rules).await;
        lab
    }

    async fn client_on(
        server: &MatrixMockServer,
        dir: Option<&std::path::Path>,
        me: &UserId,
    ) -> Client {
        let dir = dir.map(std::path::Path::to_owned);
        server
            .client_builder()
            .logged_in_with_token("1234".to_owned(), me.to_owned(), owned_device_id!("DEVICE"))
            .on_builder(move |builder| {
                let builder = builder.with_threading_support(ThreadingSupport::Enabled {
                    with_subscriptions: false,
                });
                match &dir {
                    Some(dir) => builder.sqlite_store(dir, None),
                    None => builder,
                }
            })
            .build()
            .await
    }

    async fn build(held: bool, dir: Option<std::path::PathBuf>, room_id: OwnedRoomId) -> Self {
        // A server of the test's own, not one of wiremock's pool: the pool
        // keeps each server's thread (named after the test that started
        // it) running for the next test, after this one ended.
        let server = MatrixMockServer::from_server(
            matrix_sdk::test_utils::wiremock::MockServer::builder()
                .start()
                .await,
        );
        let me = OwnedUserId::try_from(format!("@me-{}", room_id.strip_sigil())).unwrap();
        let client = Self::client_on(&server, dir.as_deref(), &me).await;
        assert!(client.event_cache().is_some(), "the event cache is on");
        let mut lab = Lab {
            server,
            client,
            room_id,
            book: Arc::new(Book::default()),
            rules: Arc::new(Rules::new(UnreadRules::default())),
            pos: 0,
            ts: 1_000,
            dir,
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
                "limited": !held,
                "prev_batch": if held { Value::Null } else { json!("before") },
            },
        })
    }

    /// Runs the account's count driver on this client and book, as the
    /// account does, with the room list loaded at once.
    fn drive(&self) -> tokio::task::JoinHandle<()> {
        let (rules, driver) = self.drive_until(async {});
        tokio::spawn(async move {
            let _rules = rules;
            let _ = driver.await;
        })
    }

    /// The driver, with the room list loaded once `loaded` is done, and
    /// what changes the rules it counts by.
    fn drive_until(
        &self,
        loaded: impl Future<Output = ()> + Send + 'static,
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
        let updates = self.client.subscribe_to_all_room_updates_shared();
        (
            rules,
            tokio::spawn(async move {
                drive(driver, updates, |_| {}, loaded, || async {}).await;
            }),
        )
    }

    fn user_id(&self) -> OwnedUserId {
        self.client.user_id().unwrap().to_owned()
    }

    fn me(&self) -> String {
        self.user_id().to_string()
    }

    fn room(&self) -> matrix_sdk::Room {
        self.client.get_room(&self.room_id).unwrap()
    }

    /// A message from `sender`, newer than everything made before.
    fn message_from(&mut self, sender: &str, id: &str, content: Value) -> Value {
        self.ts += 1_000;
        self.event_at(sender, id, self.ts, content)
    }

    fn event_at(&self, sender: &str, id: &str, ts: u64, content: Value) -> Value {
        json!({
            "type": "m.room.message",
            "event_id": id,
            "sender": sender,
            "origin_server_ts": ts,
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

    /// A replacement of `target` from the account's friend, naming the
    /// account.
    fn edit(&mut self, id: &str, target: &str) -> Value {
        self.edit_from(FRIEND, id, target, true)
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

    fn reply_content(root: &str) -> Value {
        json!({
            "msgtype": "m.text",
            "body": "about that",
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": root,
                "is_falling_back": true,
                "m.in_reply_to": { "event_id": root },
            },
        })
    }

    fn reply(&mut self, id: &str, root: &str) -> Value {
        self.message_from(FRIEND, id, Self::reply_content(root))
    }

    /// A reply in `root`'s thread naming the account.
    fn reply_mention(&mut self, id: &str, root: &str) -> Value {
        let me = self.me();
        let mut content = Self::reply_content(root);
        content["m.mentions"] = json!({ "user_ids": [me] });
        self.message_from(FRIEND, id, content)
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

    /// The account's own public receipt on `event_id`, as a sync brings it:
    /// for the room as a whole, or for `thread` (`main` or a root). Its
    /// time is later than every message.
    fn receipt(&self, event_id: &str, thread: Option<&str>) -> Value {
        let mut receipt = json!({ "ts": self.ts + 1_000_000 });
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
        self.pos += 1;
        self.server
            .mock_sync()
            .ok_json(json!({
                "next_batch": format!("s{}", self.pos),
                "rooms": { "join": { self.room_id.as_str(): room } },
            }))
            .mock_once()
            .mount()
            .await;
        self.client
            .sync_once(SyncSettings::default())
            .await
            .unwrap();
    }

    /// The account has no push rules from here on: nothing notifies.
    async fn no_push_rules(&mut self) {
        self.pos += 1;
        self.server
            .mock_sync()
            .ok_json(json!({
                "next_batch": format!("s{}", self.pos),
                "account_data": { "events": [{
                    "type": "m.push_rules",
                    "content": { "global": {} },
                }] },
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
    async fn sync_aside(&mut self, room: Value) -> tokio::task::JoinHandle<()> {
        self.pos += 1;
        self.server
            .mock_sync()
            .ok_json(json!({
                "next_batch": format!("s{}", self.pos),
                "rooms": { "join": { self.room_id.as_str(): room } },
            }))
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
        tokio::time::sleep(Duration::from_millis(40)).await;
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
        self.sync_aside(json!({
            "timeline": { "events": events, "limited": false },
            "ephemeral": { "events": receipt.into_iter().collect::<Vec<_>>() },
            "unread_notifications": {
                "notification_count": server.0,
                "highlight_count": server.1,
            },
        }))
        .await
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

    /// One page of the room's history, as its timeline fetches it when the
    /// user scrolls back.
    async fn page_back(&self) {
        let (cache, _handles) = crate::util::room_event_cache(&self.room()).await.unwrap();
        cache.pagination().run_backwards_once(20).await.unwrap();
    }

    /// Marks the room read from its own menu, as `mark_room_read` does.
    async fn mark_read(&self) {
        let counting = self.book.get(&self.room(), &self.rules).await;
        crate::account::spaces::mark_read(&self.room(), false, counting.threads_to_read())
            .await
            .unwrap();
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

    /// The requests for history the homeserver got so far.
    async fn history_requests(&self) -> usize {
        let requests = self.server.server().received_requests().await.unwrap();
        requests
            .iter()
            .filter(|request| request.url.path().ends_with("/messages"))
            .count()
    }

    async fn count(&self) -> Counting {
        self.book.count(&self.room(), &self.rules).await
    }

    /// The device ends here, as a process that dies would (nothing more
    /// is written), and starts again on its stores, offline: its book is
    /// restored as an account that starts, before any sync.
    async fn restart(&mut self) {
        let dir = self.dir.clone().expect("a lab on disk");
        self.book = Arc::new(Book::default());
        self.client = Self::client_on(&self.server, Some(&dir), &self.user_id()).await;
        self.book.restore(&self.client, &self.rules).await;
    }

    /// `restart`, with the book keeping records but its records not read
    /// yet (`Book::restore` runs on its own, after the account started).
    async fn restart_unrestored(&mut self) {
        let dir = self.dir.clone().expect("a lab on disk");
        self.book = Arc::new(Book::default());
        self.client = Self::client_on(&self.server, Some(&dir), &self.user_id()).await;
        self.book.keep_records(&self.client);
    }

    /// `restart`, on a book that keeps no records, as where no Web Locks
    /// fence the stores (`Host::fences_store_writers`).
    async fn restart_without_records(&mut self) {
        let dir = self.dir.clone().expect("a lab on disk");
        self.book = Arc::new(Book::default());
        self.client = Self::client_on(&self.server, Some(&dir), &self.user_id()).await;
    }

    /// Delivers a sync response that brings no room.
    async fn apply_nothing(&mut self) {
        self.pos += 1;
        self.server
            .mock_sync()
            .ok_json(json!({ "next_batch": format!("s{}", self.pos), "rooms": {} }))
            .mock_once()
            .mount()
            .await;
        self.client
            .sync_once(SyncSettings::default())
            .await
            .unwrap();
    }

    /// Writes the records queued so far.
    async fn keep(&self) -> bool {
        self.book.checkpoint().unwrap().flush().await
    }

    /// The room's record as the store has it.
    async fn record(&self) -> Option<super::checkpoint::Record> {
        super::checkpoint::read(&self.client, &self.room_id).await
    }

    /// The counts of the room's record, if it counts for the room as it is.
    async fn kept(&self) -> Option<Counts> {
        let room = self.room();
        let record = self.record().await?;
        let restored = record.restore(super::checkpoint::Now {
            rules: &self.rules,
            policy: super::checkpoint::Policy::of(&self.rules, &self.room_id, None, false),
            name_known: false,
            kind: unread::RoomKind {
                direct: room.is_direct().await.unwrap_or(false),
                encrypted: room.encryption_state().is_encrypted(),
            },
        })?;
        Some(restored.counting.counts)
    }

    /// `count`, with what is unknown added to its counts, before the
    /// room's rules: each unknown message counts and notifies, each
    /// unknown highlight is a mention.
    async fn count_all(&self) -> Counting {
        let mut counting = self.count().await;
        counting.counts = counting.counts.plus(Counts {
            messages: counting.unknown.total,
            notifications: counting.unknown.total,
            mentions: counting.unknown.highlight,
        });
        counting
    }

    /// A message this device has no key for.
    fn sealed(&mut self, id: &str) -> Value {
        self.ts += 1_000;
        json!({
            "type": "m.room.encrypted",
            "event_id": id,
            "sender": FRIEND,
            "origin_server_ts": self.ts,
            "room_id": self.room_id,
            "content": {
                "algorithm": "m.megolm.v1.aes-sha2",
                "ciphertext": "AwgAEhAA",
                "sender_key": "c2VuZGVy",
                "device_id": "FRIENDDEVICE",
                "session_id": "c2Vzc2lvbg",
            },
        })
    }

    /// The user reads the room here up to an event.
    async fn read_here(&self, scope: Scope, id: &str) -> ReadHere {
        self.book
            .read_here(&self.room(), scope, &event(id), None)
            .await
    }

    /// The syncs from here on, for `note_threads`.
    fn drive_updates(
        &self,
    ) -> tokio::sync::broadcast::Receiver<std::sync::Arc<matrix_sdk::sync::RoomUpdates>> {
        self.client.subscribe_to_all_room_updates_shared()
    }

    /// What the driver does with each sync's receipts.
    fn note_threads(
        &self,
        mut updates: tokio::sync::broadcast::Receiver<
            std::sync::Arc<matrix_sdk::sync::RoomUpdates>,
        >,
    ) {
        while let Ok(update) = updates.try_recv() {
            for (room_id, update) in &update.joined {
                self.book
                    .note_threads_read(room_id, update, self.client.user_id().unwrap());
            }
        }
    }

    /// A sync with the room's unread mark, as the driver takes it.
    async fn marked(&mut self, marks: &[bool]) {
        let mut updates = self.drive_updates();
        let events: Vec<Value> = marks
            .iter()
            .map(|unread| json!({ "type": "m.marked_unread", "content": { "unread": unread } }))
            .collect();
        self.apply(json!({ "account_data": { "events": events } }))
            .await;
        while let Ok(update) = updates.try_recv() {
            for (room_id, update) in &update.joined {
                self.book.note_mark(room_id, update);
            }
        }
    }
}

fn event(id: &str) -> OwnedEventId {
    OwnedEventId::try_from(id).unwrap()
}

fn member(user: &str, id: &str, ts: u64) -> Value {
    json!({
        "type": "m.room.member", "state_key": user, "sender": user,
        "event_id": id, "origin_server_ts": ts,
        "content": { "membership": "join" },
    })
}

fn ids(counting: &Counting) -> Vec<String> {
    counting
        .entries
        .iter()
        .map(|entry| entry.id.to_string())
        .collect()
}

/// Counts before the room's rules: every message here notifies.
fn counts(messages: u32, mentions: u32) -> Counts {
    Counts {
        messages,
        notifications: messages,
        mentions,
    }
}

fn id(id: &str) -> OwnedEventId {
    OwnedEventId::try_from(id).unwrap()
}

/// What the unread messages held pushed, by the homeserver's rules.
fn pushes(counting: &Counting) -> Counts {
    counting
        .entries
        .iter()
        .fold(Counts::default(), |sum, entry| sum.plus(entry.pushed))
}

// R1: one settled result.

/// A sync is not taken in while a count looks at the room: the count
/// publishes what it saw, the next one what the sync brought, in that
/// order.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r1_a_sync_waits_for_a_count_looking_at_the_room() {
    let mut lab = Lab::new().await;
    let messages: Vec<Value> = (0..6).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(messages, (6, 0)).await;
    assert_eq!(lab.count().await.counts.messages, 6);
    lab.book.publications.lock().unwrap().clear();
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let book = lab.book.clone();
    let room = lab.room();
    let rules = lab.rules.clone();
    let held = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    let receipt = lab.receipt("$m0", None);
    let sync = lab
        .sync_aside(json!({
            "timeline": { "events": [], "limited": false },
            "ephemeral": { "events": [receipt] },
        }))
        .await;
    assert!(!sync.is_finished(), "a sync was taken in under a count");
    hold.go.notify_one();
    assert_eq!(held.await.unwrap().counts.messages, 6);
    sync.await.unwrap();
    assert_eq!(lab.count().await.counts.messages, 5);
    let publications: Vec<u32> = lab
        .book
        .publications
        .lock()
        .unwrap()
        .iter()
        .map(|counts| counts.messages)
        .collect();
    assert_eq!(publications, vec![6, 5]);
}

/// A count asked for by rules that have since changed, kept on the side,
/// still looks at the room as of whole syncs: no sync is taken in under it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r1_a_count_by_older_rules_also_holds_off_a_sync() {
    let mut lab = Lab::new().await;
    let messages: Vec<Value> = (0..6).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(messages, (6, 0)).await;
    let (_rules, driver) = lab.drive_until(async {});
    tokio::time::sleep(Duration::from_millis(300)).await;
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let book = lab.book.clone();
    let room = lab.room();
    let older = Arc::new(Rules::new(UnreadRules::default()));
    let held = tokio::spawn(async move { book.count(&room, &older).await });
    hold.reached.notified().await;
    let receipt = lab.receipt("$m0", None);
    let sync = lab
        .sync_aside(json!({
            "timeline": { "events": [], "limited": false },
            "ephemeral": { "events": [receipt] },
        }))
        .await;
    assert!(!sync.is_finished(), "a sync was taken in under a count");
    hold.go.notify_one();
    assert_eq!(held.await.unwrap().counts.messages, 6);
    sync.await.unwrap();
    driver.abort();
}

/// A room forgotten (left) after its count made its checks publishes
/// nothing, and the next count starts from nothing kept.
#[tokio::test]
async fn r1_a_room_forgotten_as_its_count_publishes_shows_nothing() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.book
        .forget_before_publishing
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = lab.count().await;
    assert!(
        lab.book.published(&lab.room_id).is_none(),
        "a count published a room forgotten meanwhile"
    );
    assert_eq!(ids(&lab.count().await), ["$one"]);
}

/// The rules change while the driver counts a room by the old ones: that
/// count is not published, the one by the new rules is.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r1_a_count_by_rules_changed_meanwhile_is_not_published() {
    let mut lab = Lab::new().await;
    let (rules, driver) = lab.drive_until(async {});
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

/// A count that fails (a panic) ends only itself: the driver goes on, and
/// the room's next count publishes what it holds.
#[tokio::test]
async fn r1_a_failed_count_leaves_the_driver_counting() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let driver = lab.drive();
    tokio::time::sleep(Duration::from_millis(300)).await;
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
    let published = lab.book.published(&lab.room_id).map(|c| ids(&c));
    assert_eq!(
        published,
        Some(vec!["$one".into(), "$two".into(), "$three".into()])
    );
}

/// Before the room list has loaded, the driver counts no room on its own;
/// a room a consumer asked for is kept current from then on.
#[tokio::test]
async fn r1_before_the_list_loads_only_rooms_asked_for_are_counted() {
    let mut lab = Lab::new().await;
    let (loaded, loaded_rx) = tokio::sync::oneshot::channel::<()>();
    let (_rules, driver) = lab.drive_until(async move {
        let _ = loaded_rx.await;
    });
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        lab.book.published(&lab.room_id).is_none(),
        "counted on its own"
    );
    let _ = lab.book.get(&lab.room(), &lab.rules).await;
    let two = lab.message("$two");
    lab.sync(vec![two], (2, 0)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let published = lab.book.published(&lab.room_id).map(|c| ids(&c));
    assert_eq!(published, Some(vec!["$one".into(), "$two".into()]));
    loaded.send(()).unwrap();
    driver.abort();
}

// R2: receipts by place, in their scopes.

/// A receipt for the room as a whole on an event the device does not
/// hold, made after a reply it holds: the receipt's time places nothing,
/// so the reply stays unread.
#[tokio::test]
async fn r2_a_receipt_on_an_event_not_held_reads_nothing_by_its_time() {
    let mut lab = Lab::with_join(false).await;
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![root, reply], (2, 0)).await;
    let receipt = lab.receipt("$elsewhere", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(ids(&lab.count().await), ["$root", "$reply"]);
}

/// A receipt for the room's own timeline reads the room's own messages up
/// to it, thread roots included, and no thread reply; one for the room as
/// a whole on the same event reads the reply too.
#[tokio::test]
async fn r2_a_receipt_for_the_rooms_own_timeline_reads_no_thread() {
    let mut lab = Lab::with_join(false).await;
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    let main = lab.message("$main");
    lab.sync(vec![root, reply, main], (3, 0)).await;
    let receipt = lab.receipt("$main", Some("main"));
    lab.sync_with(vec![], (1, 0), None, Some(receipt)).await;
    assert_eq!(ids(&lab.count().await), ["$reply"]);
    let receipt = lab.receipt("$main", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert!(ids(&lab.count().await).is_empty());
}

/// A thread's receipt reads the thread up to it and its root, and nothing
/// of the room's own timeline or other threads, and adds nothing the
/// homeserver counted.
#[tokio::test]
async fn r2_a_threads_receipt_reads_its_thread_and_root_only() {
    let mut lab = Lab::with_join(false).await;
    let root = lab.message("$root");
    let other = lab.message("$other");
    let main = lab.message("$main");
    let reply = lab.reply("$reply", "$root");
    let later = lab.reply("$later", "$root");
    let other_reply = lab.reply("$other-reply", "$other");
    lab.sync(vec![root, other, main, reply, later, other_reply], (6, 0))
        .await;
    let receipt = lab.receipt("$reply", Some("$root"));
    lab.sync_given(vec![], json!({}), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(
        ids(&counting),
        ["$other", "$main", "$later", "$other-reply"]
    );
    assert_eq!(counting.unknown, Unknown::default());
}

// R3: what the device holds is counted, and kept.

/// An unread mention the SDK unloads after a gap stays counted, with no
/// history fetched for it; a receipt held after it reads it.
#[tokio::test]
async fn r3_an_unloaded_unread_message_stays_without_history() {
    let mut lab = Lab::with_join(false).await;
    let one = lab.mention("$one");
    lab.sync(vec![one], (1, 1)).await;
    assert_eq!(ids(&lab.count().await), ["$one"]);
    let two = lab.message("$two");
    lab.sync_with(vec![two], (2, 1), Some("gap"), None).await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$one", "$two"]);
    assert_eq!(counting.counts.mentions, 1);
    let receipt = lab.receipt("$two", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert!(ids(&lab.count().await).is_empty());
    assert_eq!(lab.history_requests().await, 0);
}

/// A reply naming the account more than 2,000 events before the room's
/// receipt for its own timeline is found: every event held is looked at.
#[tokio::test]
async fn r3_a_reply_far_back_in_what_is_held_is_counted() {
    let mut lab = Lab::with_join(false).await;
    let root = lab.message("$root");
    let reply = lab.reply_mention("$reply", "$root");
    let mut events = vec![root, reply];
    for i in 0..2_001 {
        events.push(lab.message(&format!("$m{i}")));
    }
    let receipt = lab.receipt("$m2000", Some("main"));
    lab.sync_with(events, (1, 1), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$reply"]);
    assert_eq!(counting.counts.mentions, 1);
}

// R4: the homeserver's counts by scope.

/// The one count the homeserver gives for the room stands for the room's own
/// timeline, as v1.9.3 had it. Where that timeline is held back to where it
/// was read, it adds no message, only the threads' mentions.
#[tokio::test]
async fn r4_a_count_for_the_whole_room_stands_for_its_own_timeline() {
    let mut lab = Lab::with_join(false).await;
    let main = lab.message("$main");
    let receipt = lab.receipt("$main", Some("main"));
    lab.sync_with(vec![main], (1, 1), None, Some(receipt)).await;
    let counting = lab.count().await;
    let mention = Unknown {
        total: 1,
        highlight: 1,
    };
    assert_eq!(counting.unknown, mention);
    let two = lab.message("$two");
    let receipt = lab.receipt("$two", Some("main"));
    lab.sync_with(vec![two], (4, 1), None, Some(receipt)).await;
    assert_eq!(lab.count().await.unknown, mention);

    // Not held back to where it was read: what it counted beyond the
    // messages held.
    let mut lab = Lab::with_join(false).await;
    let main = lab.message("$main");
    lab.sync(vec![main], (3, 1)).await;
    let counting = lab.count().await;
    let known = pushes(&counting);
    assert!(known.notifications > 0);
    assert_eq!(
        counting.unknown,
        Unknown {
            total: 3 - known.notifications,
            highlight: 1 - known.mentions,
        }
    );
}

/// A mention the homeserver counts in a thread that is not held shows on the
/// room, also with the room's own timeline read to its end by its marker
/// too. Reading that timeline again leaves it; the read of the thread or of
/// the whole room ends it, whatever the homeserver's count still says then.
#[tokio::test]
async fn r5_an_unseen_threads_mention_shows_until_it_is_read() {
    for read in ["thread", "whole", "whole here"] {
        let mut lab = Lab::with_join(false).await;
        let main = lab.message("$main");
        let receipt = lab.receipt("$main", Some("main"));
        lab.apply(json!({
            "timeline": { "events": [main], "limited": false },
            "ephemeral": { "events": [receipt] },
            "account_data": { "events": [
                { "type": "m.fully_read", "content": { "event_id": "$main" } },
            ] },
            "unread_notifications": { "notification_count": 1, "highlight_count": 1 },
        }))
        .await;
        assert_eq!(all_shown(&lab, &lab.count().await).2, 1, "{read}");
        // The user reads the room's own timeline, to its end already.
        let here = lab.read_here(Scope::Main, "$main").await;
        let at_once = lab.book.published(&lab.room_id).unwrap();
        assert_eq!(all_shown(&lab, &at_once).2, 1, "{read}: blanked");
        assert_eq!(all_shown(&lab, &lab.count().await).2, 1, "{read}: blanked");
        here.taken();
        assert_eq!(all_shown(&lab, &lab.count().await).2, 1, "{read}: blanked");
        match read {
            // On another device, whose receipt this one cannot place.
            "thread" => {
                let receipt = lab.receipt("$reply", Some("$unseen"));
                lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
            }
            "whole" => {
                let receipt = lab.receipt("$main", None);
                lab.sync_with(vec![], (1, 1), None, Some(receipt)).await;
            }
            _ => lab.read_here(Scope::All, "$main").await.taken(),
        }
        let counting = lab.count().await;
        assert_eq!(
            all_shown(&lab, &counting),
            (0, 0, 0),
            "{read}: {counting:?}"
        );
    }
}

/// The room's own timeline read here with older messages of it not held: the
/// homeserver's count of from before says nothing of the threads. It does
/// once the receipt is back, also where the count has not changed by it.
#[tokio::test]
async fn r5_an_unseen_threads_mention_shows_once_the_read_is_taken() {
    let mut lab = Lab::with_join(false).await;
    // Read before, up to an event not held.
    let old = lab.receipt("$old", Some("main"));
    lab.sync_with(vec![], (1, 1), None, Some(old)).await;
    lab.count().await;
    let me = lab.me();
    let mine = lab.message_from(&me, "$mine", json!({ "msgtype": "m.text", "body": "hi" }));
    lab.sync(vec![mine], (1, 1)).await;
    let here = lab.read_here(Scope::Main, "$mine").await;
    lab.count().await;
    here.taken();
    lab.count().await;
    let receipt = lab.receipt("$mine", Some("main"));
    lab.sync_with(vec![], (1, 1), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting).2, 1, "{counting:?}");
}

/// What the homeserver still counts of messages held that are read here is
/// no thread's mention: one read only by the fully-read marker, one removed,
/// and one read here while its receipt is on its way back.
#[tokio::test]
async fn r5_a_mention_that_is_read_or_gone_is_no_unseen_threads() {
    for how in ["marker", "removed", "read here"] {
        let mut lab = Lab::with_join(false).await;
        let one = lab.message("$one");
        let receipt = lab.receipt("$one", Some("main"));
        lab.sync_with(vec![one], (0, 0), None, Some(receipt)).await;
        let mention = match how {
            "removed" => lab.reply_mention("$mention", "$one"),
            _ => lab.mention("$mention"),
        };
        lab.sync(vec![mention], (1, 1)).await;
        assert_eq!(all_shown(&lab, &lab.count().await).2, 1, "{how}");
        match how {
            "marker" => {
                lab.apply(json!({ "account_data": { "events": [
                    { "type": "m.fully_read", "content": { "event_id": "$mention" } },
                ] } }))
                .await;
            }
            "removed" => {
                let redaction = lab.redaction("$gone", "$mention");
                lab.sync(vec![redaction], (1, 1)).await;
            }
            _ => {
                lab.read_here(Scope::Main, "$mention").await.taken();
                assert_eq!(all_shown(&lab, &lab.count().await).2, 0, "{how}");
                let receipt = lab.receipt("$mention", Some("main"));
                lab.sync_with(vec![], (1, 1), None, Some(receipt)).await;
            }
        }
        let counting = lab.count().await;
        assert_eq!(all_shown(&lab, &counting).2, 0, "{how}: {counting:?}");
    }
}

/// The homeserver's count takes off every unread message held, also one it
/// has not counted yet: the room never shows a message twice.
#[tokio::test]
async fn r4_a_count_that_lags_counts_no_message_twice() {
    let mut lab = Lab::with_join(false).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (3, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 3);
    let two = lab.message("$two");
    lab.sync(vec![two], (3, 0)).await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$one", "$two"]);
    assert_eq!(all_shown(&lab, &counting).0, 3, "{counting:?}");
    let three = lab.message("$three");
    lab.sync(vec![three], (5, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 5);
}

/// The count never goes back down while nothing reads the room, also when
/// the homeserver counts fewer than before. A message redacted takes its own
/// part off, and a receipt the rest, whatever the homeserver still counts.
#[tokio::test]
async fn r4_only_a_removal_or_a_read_takes_anything_back() {
    let mut lab = Lab::with_join(false).await;
    let messages = ["$one", "$two", "$three"].map(|id| lab.message(id));
    lab.sync(messages.to_vec(), (5, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 5);
    lab.sync(vec![], (3, 0)).await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting).0, 5, "the count went back down");
    let redaction = lab.redaction("$gone", "$two");
    lab.sync(vec![redaction], (3, 0)).await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$one", "$three"]);
    assert_eq!(all_shown(&lab, &counting).0, 4);
    let receipt = lab.receipt("$three", None);
    lab.sync_with(vec![], (3, 0), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting).0, 0);
    assert_eq!(counting.floor, None);
}

/// What the room showed outlasts a restart: the record keeps the floor, and
/// the count after the restart shows it until something reads the room.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_what_was_shown_outlasts_a_restart() {
    let mut lab = Lab::on_disk_held("floor", owned_room_id!("!floor:example.org"), false).await;
    let messages = ["$one", "$two", "$three"].map(|id| lab.message(id));
    lab.sync(messages.to_vec(), (5, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 5);
    lab.sync(vec![], (3, 0)).await;
    let counting = lab.count().await;
    assert!(!counting.provisional);
    assert_eq!(counting.counts.notifications + counting.unknown.total, 3);
    assert_eq!(all_shown(&lab, &counting).0, 5);
    assert!(lab.keep().await);

    lab.restart().await;
    let restored = lab.book.published(&lab.room_id).expect("restored");
    assert_eq!(all_shown(&lab, &restored).0, 5, "the record shows less");
    // The first sync of this run, and a count from what the device holds:
    // nothing read the room.
    lab.sync(vec![], (3, 0)).await;
    let counting = lab.count().await;
    assert!(!lab.book.is_restored(&lab.room_id));
    assert_eq!(
        all_shown(&lab, &counting).0,
        5,
        "the count went down over a restart"
    );
    // A receipt reads it.
    let receipt = lab.receipt("$three", None);
    lab.sync_with(vec![], (3, 0), None, Some(receipt)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 0);
}

/// What the room shows, all of it: messages, notifications and mentions.
fn all_shown(lab: &Lab, counting: &Counting) -> (u32, u32, u32) {
    let figures = super::as_unread(&lab.rules, &lab.room(), counting);
    assert_eq!(figures.dot, figures.messages > 0, "{figures:?}");
    (figures.messages, figures.notifications, figures.mentions)
}

/// An encrypted direct message room, with a count held up by what it showed
/// before (as in `r4_only_a_removal_or_a_read_takes_anything_back`).
async fn floored_dm() -> Lab {
    let mut lab = Lab::with_join(false).await;
    lab.pos += 1;
    lab.server
        .mock_sync()
        .ok_json(json!({
            "next_batch": format!("s{}", lab.pos),
            "account_data": { "events": [{
                "type": "m.direct", "content": { FRIEND: [lab.room_id.as_str()] },
            }] },
            "rooms": { "join": { lab.room_id.as_str(): {
                "state": { "events": [{
                    "type": "m.room.encryption", "state_key": "", "sender": FRIEND,
                    "event_id": "$encryption", "origin_server_ts": 6,
                    "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                }] },
            } } },
        }))
        .mock_once()
        .mount()
        .await;
    lab.client.sync_once(SyncSettings::default()).await.unwrap();
    let messages = ["$one", "$two", "$three"].map(|id| lab.message(id));
    lab.sync(messages.to_vec(), (5, 0)).await;
    lab.count().await;
    lab.sync(vec![], (3, 0)).await;
    let counting = lab.count().await;
    assert!(counting.kind.direct && counting.kind.encrypted);
    assert!(counting.floor.is_some(), "{counting:?}");
    assert_eq!(all_shown(&lab, &counting).0, 5);
    lab
}

/// Reading a room drops its floor with the count, at once and before the
/// homeserver counted the room again, whatever reads it (a receipt for the
/// whole room or its own timeline, of this device or another one, or the
/// fully-read marker alone) and whatever its newest event is.
#[tokio::test]
async fn r4_any_read_of_the_newest_event_shows_nothing_at_once() {
    for newest in ["message", "reaction", "sealed", "name", "notice"] {
        for read in ["whole room", "own timeline", "private", "marker"] {
            let mut lab = floored_dm().await;
            lab.ts += 1_000;
            let mut event = json!({
                "event_id": "$newest", "sender": FRIEND, "origin_server_ts": lab.ts,
                "room_id": lab.room_id,
            });
            let (kind, content) = match newest {
                "message" => (
                    "m.room.message",
                    json!({ "msgtype": "m.text", "body": "hi" }),
                ),
                "notice" => (
                    "m.room.message",
                    json!({ "msgtype": "m.notice", "body": "hi" }),
                ),
                "reaction" => (
                    "m.reaction",
                    json!({ "m.relates_to": {
                        "rel_type": "m.annotation", "event_id": "$three", "key": "x",
                    } }),
                ),
                "sealed" => (
                    "m.room.encrypted",
                    json!({
                        "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "AwgAEhAA",
                        "sender_key": "c2VuZGVy", "device_id": "FRIENDDEVICE",
                        "session_id": "c2Vzc2lvbg",
                    }),
                ),
                _ => {
                    event["state_key"] = json!("");
                    ("m.room.name", json!({ "name": "Two" }))
                }
            };
            event["type"] = json!(kind);
            event["content"] = content;
            lab.sync(vec![event], (4, 0)).await;
            let counting = lab.count().await;
            assert!(all_shown(&lab, &counting).0 >= 5, "{newest}: {counting:?}");
            let read_event = match read {
                "whole room" => lab.receipt("$newest", None),
                "own timeline" => lab.receipt("$newest", Some("main")),
                _ => json!({
                    "type": "m.receipt",
                    "content": { "$newest": { "m.read.private": {
                        lab.me(): { "ts": lab.ts, "thread_id": "main" },
                    } } },
                }),
            };
            if read == "marker" {
                lab.apply(json!({ "account_data": { "events": [
                    { "type": "m.fully_read", "content": { "event_id": "$newest" } },
                ] } }))
                .await;
            } else {
                // The homeserver's counts of the sync are still the old ones.
                lab.sync_with(vec![], (4, 0), None, Some(read_event)).await;
            }
            let counting = lab.count().await;
            assert_eq!(
                (all_shown(&lab, &counting), counting.floor),
                ((0, 0, 0), None),
                "{newest} read by {read}: {counting:?}"
            );
        }
    }
}

/// A receipt can come before the event it names (the sync skipped it, in a
/// room that is open): once that event is held, what was read is gone at
/// once, whatever was shown since the receipt came.
#[tokio::test]
async fn r4_a_receipt_reads_once_its_event_is_held() {
    let mut lab = floored_dm().await;
    let receipt = lab.receipt("$skipped", Some("main"));
    lab.sync_with(vec![], (3, 0), None, Some(receipt.clone()))
        .await;
    // Counted by the homeserver from before it took the read in.
    lab.sync(vec![], (7, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 7);
    let skipped = lab.message("$skipped");
    lab.sync(vec![skipped], (7, 0)).await;
    let counting = lab.count().await;
    assert_eq!(
        (all_shown(&lab, &counting), counting.floor),
        ((0, 0, 0), None),
        "{counting:?}"
    );
    // The same receipt again (Mark as Read on a room read already) changes
    // nothing: there is nothing left to take away.
    lab.sync_with(vec![], (7, 0), None, Some(receipt)).await;
    assert_eq!(all_shown(&lab, &lab.count().await), (0, 0, 0));
}

/// After a read, the homeserver's count from before it stands until it
/// moves, and may still count what was read: the next one is not held up by
/// it.
#[tokio::test]
async fn r4_an_estimate_from_before_a_read_holds_nothing_up() {
    let mut lab = Lab::with_join(false).await;
    // The homeserver counts 4: these two and two older ones not held.
    let one = lab.message("$one");
    let two = lab.message("$two");
    lab.sync_with(vec![one, two], (4, 0), Some("older"), None)
        .await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 4);
    // Read on another device up to a message this one does not hold.
    let receipt = lab.receipt("$older", Some("main"));
    lab.sync_with(vec![], (4, 0), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting).0, 4);
    assert_ne!(counting.estimated_at, counting.reads);
    // Counted with the read in: the older ones were read.
    lab.sync(vec![], (2, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 2);
}

/// What the user reads here goes at once: before the homeserver has the
/// read, and also with another device's receipt on an event not held, which
/// places nothing. The homeserver's count from before the read brings none
/// of it back.
#[tokio::test]
async fn r4_a_read_made_here_shows_nothing_at_once() {
    for scope in [Scope::All, Scope::Main] {
        let mut lab = floored_dm().await;
        let receipt = lab.receipt("$never", Some("main"));
        lab.sync_with(vec![], (9, 0), None, Some(receipt)).await;
        assert_eq!(all_shown(&lab, &lab.count().await).0, 9);

        let here = lab.read_here(scope.clone(), "$three").await;
        assert_eq!(all_shown(&lab, &lab.count().await), (0, 0, 0), "{scope:?}");
        lab.sync(vec![], (9, 0)).await;
        assert_eq!(all_shown(&lab, &lab.count().await), (0, 0, 0), "{scope:?}");
        here.taken();
        assert_eq!(all_shown(&lab, &lab.count().await), (0, 0, 0), "{scope:?}");
        // A sync that skips messages unloads the event read: the room still
        // shows none of what was read, and what comes after it.
        let four = lab.message("$four");
        lab.sync_with(vec![four], (9, 0), Some("gap2"), None).await;
        assert_eq!(all_shown(&lab, &lab.count().await).0, 1, "{scope:?}");
        // The homeserver counts the room with the read in: two unread ones
        // more.
        lab.sync(vec![], (3, 0)).await;
        assert_eq!(all_shown(&lab, &lab.count().await).0, 3, "{scope:?}");
    }
}

/// A read the homeserver refuses, or that never reaches it, is taken back:
/// the room shows what it showed, messages not held included, and what came
/// meanwhile.
#[tokio::test]
async fn r4_a_read_the_homeserver_refuses_is_taken_back() {
    for scope in [Scope::All, Scope::Main] {
        let mut lab = Lab::with_join(false).await;
        let one = lab.message("$one");
        let two = lab.message("$two");
        lab.sync_with(vec![one, two], (2, 0), Some("older"), None)
            .await;
        lab.count().await;
        // They are unloaded: counted, and not held.
        let three = lab.message("$three");
        lab.sync_with(vec![three], (6, 0), Some("gap"), None).await;
        let before = lab.count().await;
        assert_eq!(ids(&before), ["$one", "$two", "$three"]);
        assert_eq!(all_shown(&lab, &before).0, 6);

        let here = lab.read_here(scope.clone(), "$three").await;
        assert_eq!(all_shown(&lab, &lab.count().await).0, 0, "{scope:?}");
        let four = lab.message("$four");
        lab.sync(vec![four], (7, 0)).await;
        assert_eq!(all_shown(&lab, &lab.count().await).0, 1, "{scope:?}");
        drop(here);
        let counting = lab.count().await;
        assert_eq!(ids(&counting), ["$one", "$two", "$three", "$four"]);
        assert!(all_shown(&lab, &counting).0 >= 6, "{scope:?}: {counting:?}");
    }
}

/// Mark as Read refused while the room is being counted: that count does
/// not publish the room read with its unread mark back. It shows what it
/// showed, without waiting for another count.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_refused_during_a_count_is_not_published() {
    let mut lab = Lab::new().await;
    let messages: Vec<Value> = ["$one", "$two", "$three"]
        .into_iter()
        .map(|id| lab.message(id))
        .collect();
    lab.sync(messages, (3, 0)).await;
    lab.marked(&[true]).await;
    let shown = |lab: &Lab, counting: &Counting| {
        let unread = super::as_unread(&lab.rules, &lab.room(), counting);
        (unread.messages, unread.marked_unread)
    };
    assert_eq!(shown(&lab, &lab.count().await), (3, true));

    let mark = lab.book.mark_here(&lab.room(), false);
    let here = lab.read_here(Scope::All, "$three").await;
    assert_eq!(shown(&lab, &lab.count().await), (0, false));
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let book = lab.book.clone();
    let room = lab.room();
    let rules = lab.rules.clone();
    let counting = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    drop(here);
    drop(mark);
    hold.go.notify_one();
    let counting = counting.await.unwrap();
    assert_eq!(shown(&lab, &counting), (3, true));
    let published = lab.book.published(&lab.room_id).unwrap();
    assert_eq!(shown(&lab, &published), (3, true));
}

/// A read of the whole room up to its newest event shows at once, while a
/// count of the room that started before it is still on its way (a busy
/// device), and that count, which did not take the read in, does not show
/// what was read again: the next one, which does, is published.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_a_whole_read_shows_at_once_under_a_count_on_its_way() {
    let mut lab = Lab::new().await;
    let messages: Vec<Value> = (0..3).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(messages, (3, 0)).await;
    assert_eq!(lab.count().await.counts.messages, 3);
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let book = lab.book.clone();
    let room = lab.room();
    let rules = lab.rules.clone();
    let counting = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;

    let here = lab.read_here(Scope::All, "$m2").await;
    let shown = |lab: &Lab| {
        let published = lab.book.published(&lab.room_id).unwrap();
        super::as_unread(&lab.rules, &lab.room(), &published)
    };
    assert_eq!(shown(&lab).messages, 0, "not shown read at once");
    assert!(!shown(&lab).dot, "not shown read at once");
    hold.go.notify_one();
    assert_eq!(counting.await.unwrap().counts.messages, 3);
    assert_eq!(shown(&lab).messages, 0, "the count from before showed it");
    assert_eq!(lab.count().await.counts.messages, 0);
    here.taken();
    assert_eq!(lab.count().await.counts.messages, 0);
}

/// A read of the room's own timeline, up to its end or not, shows at once
/// too, while a count from before it is on its way: what it read goes, and
/// what it did not read stays, a reply in a thread as much as a message
/// after it. The count from before does not show what was read again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn r4_a_read_of_the_timeline_shows_at_once_under_a_count_on_its_way() {
    for to_end in [true, false] {
        let mut lab = Lab::new().await;
        let mut events: Vec<Value> = (0..3).map(|i| lab.message(&format!("$m{i}"))).collect();
        events.push(lab.reply("$reply", "$m0"));
        lab.sync(events, (4, 0)).await;
        assert_eq!(lab.count().await.counts.messages, 4);
        let hold = Arc::new(Hold::default());
        *lab.book.hold.lock().unwrap() = Some(hold.clone());
        let book = lab.book.clone();
        let room = lab.room();
        let rules = lab.rules.clone();
        let counting = tokio::spawn(async move { book.count(&room, &rules).await });
        hold.reached.notified().await;

        let (upto, left) = if to_end { ("$m2", 1) } else { ("$m1", 2) };
        let here = lab.read_here(Scope::Main, upto).await;
        let shown = |lab: &Lab| {
            let published = lab.book.published(&lab.room_id).unwrap();
            super::as_unread(&lab.rules, &lab.room(), &published)
        };
        assert_eq!(
            shown(&lab).messages,
            left,
            "to its end: {to_end}: not shown read at once"
        );
        assert!(shown(&lab).dot, "to its end: {to_end}: what is left unread");
        hold.go.notify_one();
        assert_eq!(counting.await.unwrap().counts.messages, 4);
        assert_eq!(
            shown(&lab).messages,
            left,
            "to its end: {to_end}: the count from before showed it"
        );
        assert_eq!(lab.count().await.counts.messages, left);
        here.taken();
        assert_eq!(lab.count().await.counts.messages, left);
        assert_eq!(shown(&lab).messages, left);
    }
}

/// A thread read here takes its messages off what the homeserver counts for
/// the whole room at once, also before that count moves, and nothing else.
#[tokio::test]
async fn r4_a_thread_read_here_shows_nothing_of_it_at_once() {
    let mut lab = Lab::with_join(false).await;
    let one = lab.message("$one");
    let reply = lab.reply("$reply", "$root");
    lab.sync_with(vec![one, reply], (10, 0), Some("older"), None)
        .await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 10);
    let view = super::ThreadView {
        read: [event("$reply")].into(),
        ts: lab.ts,
        after: Default::default(),
    };
    let here = lab
        .book
        .read_here(
            &lab.room(),
            Scope::Thread(event("$root")),
            &event("$reply"),
            Some(&view),
        )
        .await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting).0, 9, "{counting:?}");
    here.taken();
    assert_eq!(all_shown(&lab, &lab.count().await).0, 9);
    lab.sync(vec![], (5, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 5);
}

/// On a homeserver that gives one count for the room with each sync, that
/// count going down takes nothing back by itself; a read does, in any
/// thread and of the same event again, and so does every message counted one
/// by one.
#[tokio::test]
async fn r4_one_count_for_the_room_takes_nothing_back_without_a_read() {
    for read in ["receipt", "thread", "again", "here", "whole"] {
        let mut lab = Lab::with_join(false).await;
        let zero = lab.message("$zero");
        let old = lab.receipt("$old", None);
        let one = lab.message("$one");
        lab.sync_with(vec![one], (9, 0), Some("older"), Some(old))
            .await;
        assert_eq!(all_shown(&lab, &lab.count().await).0, 9);
        for given in [4, 0, 6] {
            lab.sync(vec![], (given, 0)).await;
            let counting = lab.count().await;
            assert_eq!(all_shown(&lab, &counting).0, 9, "{given}: {counting:?}");
        }
        lab.sync(vec![], (0, 0)).await;
        let left = match read {
            "here" => {
                lab.read_here(Scope::Main, "$one").await.taken();
                0
            }
            "whole" => {
                lab.history("older", vec![zero], None).await;
                lab.page_back().await;
                2
            }
            _ => {
                // Of a thread nothing here told of.
                let mut receipt = match read {
                    "receipt" => lab.receipt("$newer", None),
                    "thread" => lab.receipt("$reply", Some("$unknown")),
                    _ => lab.receipt("$old", None),
                };
                if read == "again" {
                    let me = lab.me();
                    receipt["content"]["$old"]["m.read"][&me]["ts"] = json!(lab.ts + 2_000_000);
                }
                let updates = lab.drive_updates();
                lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
                lab.note_threads(updates);
                // The one held cannot be placed against it.
                1
            }
        };
        let counting = lab.count().await;
        assert_eq!(all_shown(&lab, &counting).0, left, "{read}: {counting:?}");
        assert_eq!(counting.floor, None, "{read}");
    }
}

/// On such a homeserver too, what the user reads here goes at once and does
/// not come back with the count its syncs gave before they had the read.
#[tokio::test]
async fn r4_one_count_for_the_room_from_before_a_read_here_counts_no_more() {
    let mut lab = Lab::with_join(false).await;
    let one = lab.message("$one");
    lab.sync_with(vec![one], (9, 0), Some("older"), None).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 9);
    let here = lab.read_here(Scope::Main, "$one").await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 0);
    here.taken();
    let two = lab.message("$two");
    lab.sync_with(vec![two], (9, 0), Some("gap"), None).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 1);
    lab.sync(vec![], (4, 0)).await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 4);
}

/// A count that estimates nothing stands as it is: with the history held
/// back to the room's start, every unread message is counted one by one,
/// and what the homeserver's count said of what was not held goes.
#[tokio::test]
async fn r4_an_exact_count_replaces_the_estimate() {
    let mut lab = Lab::with_join(false).await;
    let shown = |lab: &Lab, counting: &Counting| {
        super::as_unread(&lab.rules, &lab.room(), counting).messages
    };
    // The homeserver counts 3, of which the device holds 1.
    let one = lab.message("$one");
    lab.sync_with(vec![one], (3, 0), Some("older"), None).await;
    assert_eq!(shown(&lab, &lab.count().await), 3);
    // There was only one more: paged back to the room's start.
    let zero = lab.message("$zero");
    lab.history("older", vec![zero], None).await;
    lab.page_back().await;
    let counting = lab.count().await;
    assert!(counting.whole);
    let mut held = ids(&counting);
    held.sort();
    assert_eq!(held, ["$one", "$zero"]);
    assert_eq!(shown(&lab, &counting), 2);
}

/// A message that cannot be decrypted counts as the homeserver counts it, in
/// a room it counted nothing in before.
#[tokio::test]
async fn r4_a_message_not_decrypted_counts_as_the_homeserver_counts_it() {
    let mut lab = Lab::with_join(false).await;
    let read = lab.message("$read");
    let receipt = lab.receipt("$read", None);
    lab.sync_with(vec![read], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count().await.unknown, Unknown::default());
    let sealed = lab.sealed("$sealed");
    lab.sync(vec![sealed], (1, 0)).await;
    assert_eq!(lab.count().await.unknown.total, 1);
}

/// A room that is shown keeps its events over a sync that skipped a part of
/// it, with a hole between: what is missing there counts as the homeserver
/// counted it, though the events held before the hole reach the room's start.
/// A read after the hole reads it.
#[tokio::test]
async fn r4_what_a_shown_room_misses_counts_as_the_homeserver_counted_it() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let old = lab.reply("$old", "$root");
    lab.sync(vec![root, old], (2, 0)).await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let _hold = cache.hold().await.unwrap();
    assert_eq!(all_shown(&lab, &lab.count().await).0, 2);

    let new = lab.reply("$new", "$root");
    let main = lab.message("$main");
    lab.sync_with(vec![new, main], (42, 0), Some("hole"), None)
        .await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$root", "$old", "$new", "$main"]);
    assert!(!counting.main_whole);
    assert_eq!(counting.unknown.total, 38);

    let receipt = lab.receipt("$main", None);
    lab.sync_with(vec![], (42, 0), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting).0, 0, "{counting:?}");
}

/// A room held back to where it was read as a whole is counted from what is
/// held alone.
#[tokio::test]
async fn r4_a_room_held_back_to_its_read_needs_no_estimate() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (7, 1)).await;
    let counting = lab.count().await;
    assert!(counting.whole);
    assert_eq!(counting.unknown, Unknown::default());
    assert_eq!(all_shown(&lab, &counting).0, 1);
}

/// A message that cannot be decrypted yet counts as the push rules have it
/// where the homeserver's sync counts nothing (Synapse): in a direct chat it
/// pings, in a thread too. Read or removed, it is gone.
#[tokio::test]
async fn r4_a_message_not_decrypted_pings_where_the_homeserver_counts_nothing() {
    for gone in ["read", "removed", "read here"] {
        let mut lab = floored_dm().await;
        let receipt = lab.receipt("$three", None);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        assert_eq!(all_shown(&lab, &lab.count().await), (0, 0, 0));
        let sealed = lab.sealed("$sealed");
        let mut reply = lab.sealed("$sealed-reply");
        reply["content"]["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": "$one" });
        lab.sync(vec![sealed, reply], (0, 0)).await;
        assert_eq!(all_shown(&lab, &lab.count().await), (2, 2, 2));
        match gone {
            "read" => {
                let receipt = lab.receipt("$sealed-reply", None);
                lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
            }
            "removed" => {
                let removals = ["$sealed", "$sealed-reply"]
                    .map(|id| lab.redaction(&format!("{id}-removal"), id));
                lab.sync(removals.to_vec(), (0, 0)).await;
            }
            _ => lab.read_here(Scope::All, "$sealed-reply").await.taken(),
        }
        let counting = lab.count().await;
        assert_eq!(
            all_shown(&lab, &counting),
            (0, 0, 0),
            "{gone}: {counting:?}"
        );
    }
}

/// So it is in a room whose older history is not held, where a count stays
/// up until something is read: a sealed message removed takes its own part.
#[tokio::test]
async fn r4_a_sealed_message_removed_leaves_no_count_behind() {
    let mut lab = Lab::with_join(false).await;
    let sealed = lab.sealed("$sealed");
    lab.sync_with(vec![sealed], (0, 0), Some("older"), None)
        .await;
    assert_eq!(all_shown(&lab, &lab.count().await).0, 1);
    let removal = lab.redaction("$removal", "$sealed");
    lab.sync(vec![removal], (0, 0)).await;
    let counting = lab.count().await;
    assert_eq!(all_shown(&lab, &counting), (0, 0, 0), "{counting:?}");
}

// R5: edits.

/// An edit naming the account, of a message read before that the device
/// does not hold: a mention, as v1.9.3 counted it. Once the edit is
/// unloaded and the message comes in from someone else, whom the edit may
/// not replace, the mention goes.
#[tokio::test]
async fn r5_a_provisional_mention_goes_when_its_message_comes_from_someone_else() {
    let mut lab = Lab::with_join(false).await;
    let read = lab.message("$read");
    let receipt = lab.receipt("$read", None);
    lab.sync_with(vec![read], (0, 0), None, Some(receipt)).await;
    let edit = lab.edit("$edit", "$original");
    lab.sync(vec![edit], (0, 0)).await;
    assert_eq!(lab.count().await.counts.mentions, 1);
    let filler = lab.message("$filler");
    lab.sync_with(vec![filler], (1, 0), Some("gap"), None).await;
    assert_eq!(lab.count().await.counts.mentions, 1, "the edit was dropped");
    let original = lab.message_from(
        OTHER,
        "$original",
        json!({ "msgtype": "m.text", "body": "hi" }),
    );
    lab.sync(vec![original], (2, 0)).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 0, "{:?}", counting.entries);
}

/// An edit naming the account counts while it is unread; once a gap has
/// unloaded it, its redaction takes the mention back.
#[tokio::test]
async fn r5_redacting_an_unloaded_edit_takes_its_mention_back() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let edit = lab.edit("$edit", "$original");
    lab.sync(vec![edit], (0, 0)).await;
    assert_eq!(lab.count().await.counts.mentions, 1);
    let redaction = lab.redaction("$unsaid", "$edit");
    lab.sync_with(vec![redaction], (0, 0), Some("gap"), None)
        .await;
    let counting = lab.count().await;
    assert_eq!(counting.counts, Counts::default(), "{:?}", counting.entries);
}

/// An edit that added a mention to an unread message, deleted after a sync
/// that left some out unloaded both, takes the mention back for good: whether
/// the sync brings its redaction or a push or a fetch tells of it, and whether
/// the edit came by itself or bundled with the message.
#[tokio::test]
async fn r5_deleting_an_unloaded_edit_of_an_unread_message_takes_its_mention_back() {
    for (elsewhere, bundled) in [(false, false), (true, false), (false, true), (true, true)] {
        let mut lab = Lab::new().await;
        let mut old = lab.message("$old");
        let edit = lab.edit("$edit", "$old");
        let events = if bundled {
            old["unsigned"] = json!({ "m.relations": { "m.replace": edit } });
            vec![old]
        } else {
            vec![old, edit]
        };
        lab.sync(events, (1, 0)).await;
        assert_eq!(lab.count().await.counts.mentions, 1);
        let new = lab.message("$new");
        lab.sync_with(vec![new], (2, 0), Some("gap"), None).await;
        assert_eq!(lab.count().await.counts, counts(2, 1));
        if elsewhere {
            (lab.client.event_cache().unwrap())
                .apply_known_redactions(&lab.room_id, &[id("$edit")])
                .await
                .unwrap();
        } else {
            let redaction = lab.redaction("$unsaid", "$edit");
            lab.sync(vec![redaction], (2, 0)).await;
        }
        let case = format!("elsewhere: {elsewhere}, bundled: {bundled}");
        assert_eq!(lab.count().await.counts, counts(2, 0), "{case}");
        // Also once its redaction is not loaded any more.
        let later = lab.message("$later");
        lab.sync_with(vec![later], (3, 0), Some("gap-2"), None)
            .await;
        assert_eq!(lab.count().await.counts, counts(3, 0), "{case}, later");
    }
}

// R6: the inbox goes by the room's result.

/// A message the homeserver's list of notifications says was read is read
/// here too, and only that message.
#[tokio::test]
async fn r6_a_read_the_homeservers_list_reports_reads_that_message() {
    let mut lab = Lab::with_join(false).await;
    let a = lab.message("$a");
    let b = lab.message("$b");
    lab.sync(vec![a, b], (2, 0)).await;
    assert_eq!(ids(&lab.count().await), ["$a", "$b"]);
    lab.book.remember_read(&lab.room_id, &id("$a"));
    assert_eq!(ids(&lab.count().await), ["$b"]);
}

/// The homeserver's list may show a message as unread only while the room's
/// count has it unread, or, for one not held, while no receipt held reads
/// it.
#[tokio::test]
async fn r6_a_row_is_unread_by_its_own_message() {
    let mut lab = Lab::with_join(false).await;
    let a = lab.message("$a");
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    let receipt = lab.receipt("$root", Some("main"));
    lab.sync_with(vec![a, root, reply], (1, 0), None, Some(receipt))
        .await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$reply"]);
    assert!(!counting.may_be_unread(&id("$a"), None, true));
    assert!(counting.may_be_unread(&id("$reply"), Some(&id("$root")), true));
    assert!(!counting.may_be_unread(&id("$older"), None, false));
    assert!(counting.may_be_unread(&id("$older-reply"), Some(&id("$other")), false));
}

// R7: Mark as Read's target.

/// From a room's own menu, Mark as Read puts both markers on the latest of
/// the room's own latest event and the latest event of each thread with
/// something unread, by time, the room's own on a tie; for a
/// whole list of rooms, on the room's own latest event.
#[tokio::test]
async fn r7_mark_as_read_takes_the_latest_by_time_across_timelines() {
    for (reply_ts, expected) in [(90, "$main"), (110, "$tail"), (100, "$main")] {
        let mut lab = Lab::new().await;
        lab.server
            .mock_send_read_markers()
            .ok()
            .named("read markers")
            .mount()
            .await;
        let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
        let root = lab.event_at(FRIEND, "$root", 50, text("a"));
        let main = lab.event_at(FRIEND, "$main", 100, text("b"));
        let tail = lab.event_at(FRIEND, "$tail", reply_ts, Lab::reply_content("$root"));
        lab.sync(vec![root, main, tail], (3, 0)).await;
        let counting = lab.count().await;
        assert_eq!(counting.unread_threads.as_slice(), [id("$root")]);
        crate::account::spaces::mark_read(&lab.room(), false, counting.threads_to_read())
            .await
            .unwrap();
        assert_eq!(
            lab.read_markers().await,
            vec![(json!(expected), json!(expected))],
            "thread tail at {reply_ts}"
        );
        crate::account::spaces::mark_read(&lab.room(), false, Threads::Leave)
            .await
            .unwrap();
        assert_eq!(
            lab.read_markers().await[1],
            (json!("$main"), json!("$main"))
        );
    }
}

// R8: Jump to Unread.

/// A fully-read marker on an event this device does not have places
/// nothing: the jump goes by the receipt, as in a room with no marker.
#[tokio::test]
async fn r8_a_marker_on_an_event_not_had_goes_by_the_receipt() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.message("$two");
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![one, two], (1, 0), None, Some(receipt))
        .await;
    let room = lab.room();
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    assert_eq!(
        unread::marker_in_main(&cache, id("$nowhere")).await,
        unread::Placed::Unknown
    );
    let target = unread::jump_target(&room, &cache, Some(id("$nowhere"))).await;
    assert_eq!(target, Some(id("$one")));
}

/// A marker on a thread reply with nothing of the room's own timeline held
/// before it has nowhere to go.
#[tokio::test]
async fn r8_a_marker_on_a_reply_with_nothing_before_it_goes_nowhere() {
    let mut lab = Lab::with_join(false).await;
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![reply], (1, 0)).await;
    let room = lab.room();
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    assert_eq!(
        unread::marker_in_main(&cache, id("$reply")).await,
        unread::Placed::Nothing
    );
    assert_eq!(
        unread::jump_target(&room, &cache, Some(id("$reply"))).await,
        None
    );
}

// R9: counts ask nothing of the timeline.

/// The driver counts rooms with no list shown and fetches no history; a
/// room asked for with no driver at all is counted on demand.
#[tokio::test]
async fn r9_counts_fetch_no_history_and_wait_for_no_list() {
    let mut lab = Lab::with_join(false).await;
    let one = lab.message("$one");
    lab.sync_with(vec![one], (1, 0), Some("gap"), None).await;
    let counting = lab.book.get(&lab.room(), &lab.rules).await;
    assert_eq!(ids(&counting), ["$one"]);
    let driver = lab.drive();
    let two = lab.message("$two");
    lab.sync_with(vec![two], (2, 0), Some("gap2"), None).await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    driver.abort();
    let published = lab.book.published(&lab.room_id).map(|c| ids(&c));
    assert_eq!(published, Some(vec!["$one".into(), "$two".into()]));
    assert_eq!(lab.history_requests().await, 0);
}

// What the counts did before the rules and still do.

/// A redacted unread message takes back only what it added: a mention that
/// another message carries stays.
#[tokio::test]
async fn a_redaction_takes_back_only_its_own_message() {
    let mut lab = Lab::new().await;
    let plain = lab.message("$plain");
    let mention = lab.mention("$mention");
    lab.sync(vec![plain, mention], (2, 1)).await;
    assert_eq!(lab.count_all().await.counts, counts(2, 1));
    let redaction = lab.redaction("$gone", "$plain");
    // Tuwunel and Continuwuity keep counting the redacted message.
    lab.sync(vec![redaction], (2, 1)).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 1));
}

/// An unread message that is not loaded any more, deleted as a push or a
/// fetch tells: the room is counted again without it, and no sync has to
/// bring the deletion.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deletion_told_elsewhere_takes_back_a_message_not_loaded() {
    async fn shows(lab: &Lab, expected: Counts) -> bool {
        for _ in 0..200 {
            if (lab.book.published(&lab.room_id)).is_some_and(|room| room.counts == expected) {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        false
    }
    let mut lab = Lab::new().await;
    let old = lab.message("$old");
    lab.sync(vec![old], (1, 0)).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
    // This sync left some out: only what it brought stays loaded.
    let new = lab.message("$new");
    lab.sync_with(vec![new], (2, 0), Some("gap"), None).await;
    assert_eq!(lab.count_all().await.counts, counts(2, 0));
    // The driver is past its start, and counts when it is told to.
    let driver = lab.drive();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let more = lab.message("$more");
    lab.sync(vec![more], (3, 0)).await;
    assert!(shows(&lab, counts(3, 0)).await);
    tokio::time::sleep(Duration::from_millis(500)).await;
    (lab.client.event_cache().unwrap())
        .apply_known_redactions(&lab.room_id, &[id("$old")])
        .await
        .unwrap();
    assert!(
        shows(&lab, counts(2, 0)).await,
        "the deleted message still counts"
    );
    driver.abort();
}

/// A read on another device of the account comes with counts the homeserver
/// worked out before it: the room stays read, and nothing comes back.
#[tokio::test]
async fn a_read_elsewhere_is_not_undone_by_an_older_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    let two = lab.mention("$two");
    lab.sync(vec![one, two], (2, 1)).await;
    assert_eq!(lab.count_all().await.counts, counts(2, 1));
    let receipt = lab.receipt("$two", None);
    lab.sync_with(vec![], (2, 1), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.sync(vec![], (0, 0)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
}

/// A thread reply read in its thread leaves the room's own count where it
/// was, also after a gap unloaded everything, but for the thread's root,
/// which reading the thread reads, as in v1.9.3.
#[tokio::test]
async fn reading_a_thread_leaves_the_rooms_own_count() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let reply = lab.reply("$reply", "$root");
    let one = lab.message("$one");
    lab.sync(vec![root, reply, one], (3, 0)).await;
    assert_eq!(lab.count_all().await.counts, counts(3, 0));
    let two = lab.message("$two");
    let receipt = lab.receipt("$reply", Some("$root"));
    lab.sync_with(vec![two], (2, 0), Some("gap"), Some(receipt))
        .await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$one", "$two"]);
    assert_eq!(counting.counts, counts(2, 0), "{counting:?}");
}

/// A sync that brings a thread reply, a message after it and the account's
/// receipt on that message, while a count has read the receipts but not yet
/// looked at the events: the sync waits for the count, which counts the room
/// as it was, never the reply as unread by the old receipt and the message
/// as read by the new one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_count_uses_the_same_whole_room_receipt_for_threads_and_main() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    lab.sync(vec![root], (1, 0)).await;
    let receipt = lab.receipt("$root", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let driver = lab.drive();
    lab.book.publications.lock().unwrap().clear();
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

/// Where the history is not held, a redacted message the homeserver no
/// longer counts takes nothing off its count: the mention it counts and the
/// device has not got shows.
#[tokio::test]
async fn a_redaction_hides_no_mention_the_homeserver_counts() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let gone = lab.message("$gone");
    let redaction = lab.redaction("$unsaid", "$gone");
    lab.sync_with(vec![gone, redaction], (1, 1), Some("gap"), None)
        .await;
    let counting = lab.count_all().await;
    assert!(!counting.whole);
    assert_eq!(counting.counts.mentions, 1);
    assert_eq!(counting.counts.notifications, 1);
}

/// A read room on a homeserver that counts nothing; a new message reaches
/// the cache while the book's count of it is held. Marking the room read
/// sends a receipt on the new message.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn mark_room_read_uses_events_ahead_of_the_book() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let driver = lab.drive();
    tokio::time::sleep(Duration::from_millis(300)).await;
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let two = lab.message("$two");
    lab.sync(vec![two], (0, 0)).await;
    hold.reached.notified().await;
    let room = lab.room();
    crate::account::spaces::mark_read(&room, false, Threads::Unread(&[]))
        .await
        .unwrap();
    hold.go.notify_one();
    let marked: Vec<Value> = lab
        .read_markers()
        .await
        .into_iter()
        .map(|(read, _)| read)
        .collect();
    assert_eq!(marked, vec![json!("$two")]);
    driver.abort();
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
    let mut events = Vec::new();
    for index in 0..n {
        events.push(lab.edit(&format!("$edit{index}"), &format!("$m{index}")));
    }
    for index in 0..n {
        events.push(lab.message(&format!("$m{index}")));
    }
    lab.sync(events, (n as u64, 0)).await;
    let looked_up = LookedUp::default();
    let _guard =
        tracing::subscriber::set_default(tracing_subscriber::registry().with(looked_up.clone()));
    let counting = lab.count_all().await;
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
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let mut early = lab.reply("$early", "$root");
    early["origin_server_ts"] = json!(lab.ts + 1_000_000);
    lab.sync(vec![early], (1, 0)).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
    let later = lab.message("$later");
    let later_ts = lab.ts;
    lab.sync(vec![later], (2, 0)).await;
    assert_eq!(lab.count_all().await.counts, counts(2, 0));
    lab.ts += 5_000;
    let receipt = lab.receipt("$later", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(
        lab.count_all().await.counts,
        counts(0, 0),
        "a reply before the read message stays unread"
    );
    let mut same = lab.reply("$same", "$root");
    same["origin_server_ts"] = json!(later_ts);
    lab.sync(vec![same], (1, 0)).await;
    assert_eq!(
        lab.count_all().await.counts,
        counts(1, 0),
        "a reply after the read message is taken as read"
    );
    // The cache drops everything; a gap's sync brings one more message.
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let next = lab.message("$next");
    lab.sync_with(vec![next], (2, 0), Some("gap"), None).await;
    let counting = lab.count_all().await;
    assert_eq!(ids(&counting), ["$same", "$next"]);
    assert_eq!(counting.counts, counts(2, 0));
}

/// A room not held back to its read holds one ordinary message; the
/// homeserver counts it and one highlight nothing held accounts for. As in
/// v1.9.3, the unknown highlight is added after the room's rules: a silent
/// room shows two with one ping, a loud room two pings.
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
        assert_eq!(lab.count_all().await.counts, counts(0, 0));
        lab.client
            .event_cache()
            .unwrap()
            .clear_all_rooms()
            .await
            .unwrap();
        let two = lab.message("$two");
        lab.sync_with(vec![two], (1, 1), Some("gap"), None).await;
        lab.count().await;
        let raw = lab.book.published(&lab.room_id).unwrap();
        let unread = super::as_unread(&lab.rules, &lab.room(), &raw);
        assert_eq!((unread.notifications, unread.mentions), shown, "{level:?}");
    }
}

/// With every kind of message that names the user turned off, the
/// homeserver's highlights nothing held accounts for show as no mention, as
/// v1.9.3's fallback did not; its notifications still count.
#[tokio::test]
async fn unknown_highlights_show_no_mention_where_mentions_are_turned_off() {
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
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let two = lab.message("$two");
    lab.sync_with(vec![two], (2, 1), Some("gap"), None).await;
    let counting = lab.count_all().await;
    assert!(!counting.whole);
    let raw = lab.book.published(&lab.room_id).unwrap();
    let shown = super::shown(&lab.rules, lab.room_id.as_str(), &raw, false);
    assert_eq!(shown.mentions, 0, "{shown:?}");
    // A group room shows its messages as unread only, by default.
    assert_eq!(shown.notifications, 0, "{shown:?}");
    assert_eq!(counting.counts.messages, 2, "{:?}", counting.counts);
}

/// Mark as Read as v1.9.3 did it: the receipt and the fully-read marker on
/// one event, the newest of the room's own latest event and the latest
/// reply of each thread with something unread after where it was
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
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let main = lab.message("$main");
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![main, reply], (0, 0)).await;
    lab.count().await;
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$reply"), json!("$reply"))]
    );
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    assert_eq!(
        unread::marker_in_main(&cache, id("$reply")).await,
        unread::Placed::Main(id("$main"))
    );
    // A newer message of the room's own and a newer reply in a thread read
    // already, by its own receipt.
    let later = lab.message("$later");
    let reply = lab.reply("$read-reply", "$root");
    let thread_receipt = lab.receipt("$read-reply", Some("$root"));
    lab.sync_with(vec![later, reply], (0, 0), None, Some(thread_receipt))
        .await;
    let counting = lab.count().await;
    assert!(
        counting.unread_threads.is_empty(),
        "{:?}",
        counting.unread_threads
    );
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await[1..],
        [(json!("$later"), json!("$later"))]
    );
    assert_eq!(lab.history_requests().await, 0);
}

/// A reply that notifies nobody marks the room as any message does, and Mark
/// as Read takes it too.
#[tokio::test]
async fn mark_room_read_takes_a_thread_whose_replies_notify_nobody() {
    let mut lab = Lab::new().await;
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    lab.no_push_rules().await;
    let root = lab.message("$root");
    let main = lab.message("$main");
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![root, main, reply], (0, 0)).await;
    let counting = lab.count_all().await;
    assert_eq!(ids(&counting), ["$root", "$main", "$reply"]);
    assert!(
        counting
            .entries
            .iter()
            .all(|entry| entry.pushed == Counts::default())
    );
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$reply"), json!("$reply"))]
    );
}

/// The same by a count that still uses the room's record of the run before,
/// which may lack a thread that has something unread now.
#[tokio::test]
async fn mark_room_read_takes_the_threads_a_record_does_not_name() {
    let mut lab = Lab::new().await;
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let root = lab.message("$root");
    let main = lab.message("$main");
    let reply = lab.reply("$reply", "$root");
    lab.sync(vec![root, main, reply], (0, 0)).await;
    let mut counting = lab.count_all().await;
    counting.provisional = true;
    counting.unread_threads = Arc::default();
    crate::account::spaces::mark_read(&lab.room(), false, counting.threads_to_read())
        .await
        .unwrap();
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$reply"), json!("$reply"))]
    );
}

/// A room not held back to its read, whose held events count nothing (a
/// reaction) while the homeserver counts nothing either: Mark as Read still
/// sends a receipt on its newest event, since the room is not known to be
/// read.
#[tokio::test]
async fn mark_room_read_sends_a_receipt_for_a_room_not_held_that_counts_nothing() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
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
    let counting = lab.count_all().await;
    assert!(!counting.whole);
    assert_eq!(counting.counts, counts(0, 0));
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$reaction"), json!("$reaction"))]
    );
}

/// A room read to its newest event, that counts nothing: Mark as Read still
/// sends the receipt to its newest event, as v1.9.3 did.
#[tokio::test]
async fn mark_room_read_sends_a_receipt_whatever_the_count_says() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts, counts(0, 0));
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$one"), json!("$one"))]
    );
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
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let edit = lab.edit("$edit", "$original");
    // The homeserver's default rules suppress edits: it counts nothing.
    lab.sync(vec![edit], (0, 0)).await;
    assert_eq!(lab.count_all().await.counts.mentions, 1);
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let other = lab.edit_from(OTHER, "$other", "$original", false);
    lab.sync_with(vec![other], (0, 0), Some("gap"), None).await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
}

/// An edit of a read message that adds one of the account's keywords
/// counts while the edit before it is not held; once the room's timeline
/// pages back to that earlier edit, which had the keyword already, the
/// later one adds nothing.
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
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let first = lab.edit_saying("$first", "$original", "banana bread");
    let second = lab.edit_saying("$second", "$original", "banana bread!");
    lab.history("gap", vec![first], Some("older")).await;
    lab.history("older", vec![], None).await;
    let receipt = lab.receipt("$first", None);
    lab.sync_with(vec![second], (0, 0), Some("gap"), Some(receipt))
        .await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    lab.page_back().await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts, counts(0, 0), "{:?}", counting.entries);
}

/// A count waits for the room's memory behind another while the account
/// leaves the room: neither publishes anything for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_count_waiting_for_a_room_left_meanwhile_publishes_nothing() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let spawn_count = |lab: &Lab| {
        let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
        tokio::spawn(async move { book.count(&room, &rules).await })
    };
    let first = spawn_count(&lab);
    hold.reached.notified().await;
    let memory = lab.book.memory(&lab.room_id);
    let second = spawn_count(&lab);
    while Arc::strong_count(&memory) < 4 {
        tokio::task::yield_now().await;
    }
    drop(memory);
    let me = lab.me();
    let leave = json!({ "leave": { lab.room_id.as_str(): {
        "timeline": { "events": [{
            "type": "m.room.member", "state_key": me, "sender": me,
            "event_id": "$my-leave", "origin_server_ts": lab.ts + 1,
            "content": { "membership": "leave" },
        }] },
    } } });
    lab.pos += 1;
    lab.server
        .mock_sync()
        .ok_json(json!({ "next_batch": format!("s{}", lab.pos), "rooms": leave }))
        .mock_once()
        .mount()
        .await;
    let client = lab.client.clone();
    let sync = tokio::spawn(async move {
        client.sync_once(SyncSettings::default()).await.unwrap();
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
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

/// The homeserver's counts stand in where the room is not held back to its
/// read, as they are given: a zero clears its
/// part.
#[tokio::test]
async fn the_homeservers_counts_stand_in_as_given() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let two = lab.message("$two");
    lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
    assert_eq!(lab.count_all().await.counts, counts(3, 1));
    lab.sync_with(vec![], (0, 1), None, None).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 1));
    lab.sync_with(vec![], (0, 0), None, None).await;
    let counting = lab.count_all().await;
    assert!(!counting.whole);
    assert_eq!(counting.counts, counts(1, 0));
}

/// The room is read on another device up to a message this device does
/// not hold, and the homeserver's counts drop to nothing with it: the room
/// no longer shows the homeserver's old number; the message held after the
/// gap stays unread, since nothing places the receipt's event.
#[tokio::test]
async fn a_read_elsewhere_clears_the_homeservers_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let two = lab.message("$two");
    lab.sync_with(vec![two], (3, 1), Some("gap"), None).await;
    assert_eq!(lab.count_all().await.counts, counts(3, 1));
    let receipt = lab.receipt("$elsewhere", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
}

/// An edit by someone else of a read message this device no longer holds,
/// naming the user: as in v1.9.3 it counts on its own content, but nothing
/// tells who wrote the message, so its sender is never kept as the
/// message's. Once the timeline pages back to the message, the chain judges
/// again: the other sender's edit gives nothing, the message's sender's
/// own counts, kept as theirs.
#[tokio::test]
async fn an_edit_without_its_message_never_gives_the_kept_sender() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original.clone()], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let wrong = lab.edit_from(OTHER, "$wrong", "$original", true);
    lab.sync_with(vec![wrong], (0, 0), Some("gap"), None).await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    assert!(
        counting.entries.iter().all(|entry| entry.unknown_author),
        "{:?}",
        counting.entries
    );
    let valid = lab.edit("$valid", "$original");
    lab.sync(vec![valid], (0, 0)).await;
    lab.history("gap", vec![original], None).await;
    lab.page_back().await;
    let counting = lab.count_all().await;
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
/// once, and again once the timeline pages back to the message.
#[tokio::test]
async fn a_rejected_edit_in_a_batch_never_gives_the_kept_sender() {
    let mut lab = Lab::new().await;
    let original = lab.message("$original");
    lab.sync(vec![original.clone()], (1, 0)).await;
    let receipt = lab.receipt("$original", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let valid = lab.edit("$valid", "$original");
    let rejected = lab.edit_from(OTHER, "$rejected", "$original", false);
    lab.sync(vec![valid, rejected], (0, 0)).await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
    let kept = counting
        .entries
        .iter()
        .find(|entry| entry.id == "$original")
        .and_then(|entry| entry.edit.as_ref())
        .map(|(sender, _)| sender.clone());
    assert_eq!(kept.as_deref(), Some(FRIEND), "{:?}", counting.entries);
    lab.client
        .event_cache()
        .unwrap()
        .clear_all_rooms()
        .await
        .unwrap();
    let unsaid = lab.edit_from(FRIEND, "$unsaid", "$original", false);
    lab.sync_with(vec![unsaid], (0, 0), Some("gap"), None).await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts.mentions, 0, "{:?}", counting.entries);
    lab.history("gap", vec![original], None).await;
    lab.page_back().await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts.mentions, 0, "{:?}", counting.entries);
}

/// A homeserver may send a room's state again with each update of the room:
/// the account's name and the room's power levels are read from the store again
/// only for a member, power-levels, or creation event the matcher has not seen.
#[tokio::test]
async fn state_sent_again_keeps_the_name_and_power_levels() {
    let mut lab = Lab::new().await;
    let me = lab.client.user_id().unwrap().to_owned();
    let room_id = lab.room_id.clone();
    let book = lab.book.clone();
    let mut updates = lab.client.subscribe_to_all_room_updates_shared();
    lab.count().await;
    book.matcher.power(&lab.room()).await;
    assert!(book.matcher.knows(&room_id));
    assert!(book.matcher.knows_power(&room_id));
    let state = lab.joined_room(true);
    lab.apply(state.clone()).await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert!(!book.matcher.knows(&room_id));
    assert!(!book.matcher.knows_power(&room_id));
    lab.count().await;
    book.matcher.power(&lab.room()).await;
    assert!(book.matcher.knows(&room_id));
    assert!(book.matcher.knows_power(&room_id));
    lab.apply(state).await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert!(book.matcher.knows(&room_id));
    assert!(book.matcher.knows_power(&room_id));
    let renamed = member(me.as_str(), "$my-rename", 10);
    lab.apply(json!({ "timeline": { "events": [renamed], "limited": false } }))
        .await;
    unread::forget_changed(&book.matcher, &me, &updates.recv().await.unwrap());
    assert!(!book.matcher.knows(&room_id));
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
    assert!(!book.matcher.knows_power(&room_id));
    // Read again, they are the new ones.
    let power = book.matcher.power(&lab.room()).await.unwrap();
    assert!(power.user_can_redact_event_of_other(matrix_sdk::ruma::user_id!("@other:example.org")));
}

/// `@room` from a sender without the power to notify the whole room is a
/// mention all the same, as v1.9.3 counted it on the device: a red badge,
/// not a dot. Only the homeserver's own counts go by who may notify.
#[tokio::test]
async fn at_room_from_anyone_is_a_mention() {
    let mut lab = Lab::new().await;
    // OTHER has the room's default power, under `notifications.room`.
    let at_room = lab.message_from(
        OTHER,
        "$at-room",
        json!({ "msgtype": "m.text", "body": "@room lunch is here" }),
    );
    let room_mention = lab.message_from(
        OTHER,
        "$room-mention",
        json!({
            "msgtype": "m.text",
            "body": "and again",
            "m.mentions": { "room": true },
        }),
    );
    lab.sync(vec![at_room, room_mention], (2, 0)).await;
    let counting = lab.count_all().await;
    assert_eq!(counting.counts, counts(2, 2), "{:?}", counting.entries);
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
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
    lab.book.publications.lock().unwrap().clear();
    let held = lab.client.applying_sync().await;
    let count = {
        let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
        tokio::spawn(async move { book.count(&room, &rules).await })
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!count.is_finished(), "counted while a sync was taken in");
    assert_eq!(lab.book.publications.lock().unwrap().len(), 0);
    let two = lab.message("$two");
    let receipt = lab.receipt("$one", None);
    let sync = lab.sync_with_aside(vec![two], (1, 0), Some(receipt)).await;
    held.commit();
    assert_eq!(count.await.unwrap().counts, counts(1, 0));
    sync.await.unwrap();
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
    let publications = lab.book.publications.lock().unwrap().clone();
    assert!(
        publications.iter().all(|counts| counts.messages == 1),
        "{publications:?}"
    );
}

/// A room not counted yet, shown while a sync is taken in, is shown at once
/// and pending (nothing read from it, no count to go by), through the same
/// rule as a room whose sync is not settled: the count that follows decides.
#[tokio::test]
async fn a_room_shown_while_a_sync_is_taken_in_is_pending() {
    let lab = Lab::new().await;
    let held = lab.client.applying_sync().await;
    let shown = tokio::time::timeout(
        Duration::from_millis(500),
        lab.book.shown(&lab.room(), &lab.rules),
    )
    .await
    .expect("shown without waiting for the sync");
    assert!(shown.pending, "pending while the sync is taken in");
    assert_eq!(shown.counts, counts(0, 0));
    held.commit();
}

/// A room not counted yet that a list showed from the SDK's counts keeps
/// what it showed while the next sync is taken in: it never goes to nothing
/// in between (a fresh sign-in's list on Continuwuity showed a room's 100
/// messages and its mention, then nothing, while its syncs came in). A read
/// the next settled sync brings shows at once.
#[tokio::test]
async fn a_room_shown_before_it_is_counted_keeps_its_counts_while_a_sync_is_taken_in() {
    let mut lab = Lab::new().await;
    let mut events: Vec<Value> = (0..3).map(|i| lab.message(&format!("$m{i}"))).collect();
    events.push(lab.mention("$ping"));
    lab.sync(events, (4, 1)).await;
    let shown = |lab: &Lab| {
        let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
        async move {
            let counting =
                tokio::time::timeout(Duration::from_millis(500), book.shown(&room, &rules))
                    .await
                    .expect("shown without waiting for the sync");
            super::as_unread(&rules, &room, &counting)
        }
    };
    let before = shown(&lab).await;
    assert!(before.messages >= 4 && before.mentions >= 1, "{before:?}");
    assert!(lab.book.published(&lab.room_id).is_none());

    let held = lab.client.applying_sync().await;
    assert_eq!(shown(&lab).await, before, "gone while a sync was taken in");
    held.commit();

    let receipt = lab.receipt("$ping", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let read = shown(&lab).await;
    assert!(
        read.messages == 0 && read.mentions == 0 && !read.dot,
        "{read:?}"
    );
    let held = lab.client.applying_sync().await;
    assert_eq!(shown(&lab).await, read);
    held.commit();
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
    lab.book.matcher.forget_name(&lab.room_id);
    let call = lab.message_from(
        FRIEND,
        "$call",
        json!({ "msgtype": "m.text", "body": "Quinn, look at this" }),
    );
    lab.sync(vec![call], (1, 1)).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 1));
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
    let sealed = lab.sealed("$sealed");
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
/// no thread has anything unread to read, and the room is read up to its own
/// latest event, for one room or for a list of them.
#[tokio::test]
async fn mark_room_read_passes_over_an_own_thread_reply_across_a_gap() {
    let mut lab = Lab::new().await;
    lab.server
        .mock_send_read_markers()
        .ok()
        .named("read markers")
        .mount()
        .await;
    let own = lab.me();
    let reply = lab.message_from(&own, "$reply", Lab::reply_content("$root"));
    lab.sync_with(vec![reply], (1, 0), Some("gap"), None).await;
    // As long as the history does not say what lies before it, the room is
    // not told as read.
    let read = async || crate::account::spaces::mark_read(&lab.room(), false, Threads::Leave).await;
    assert!(read().await.is_err());
    assert_eq!(lab.read_markers().await, vec![]);
    lab.history("gap", vec![], None).await;
    lab.mark_read().await;
    read().await.unwrap();
    let at_join = ("$my-join".into(), "$my-join".into());
    assert_eq!(lab.read_markers().await, vec![at_join; 2]);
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
    assert_eq!(ids(&lab.count().await), ["$a", "$b", "$reply", "$c"]);
    lab.apply(json!({
        "account_data": { "events": [
            { "type": "m.fully_read", "content": { "event_id": "$b" } },
        ] },
    }))
    .await;
    assert_eq!(ids(&lab.count().await), ["$reply", "$c"]);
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
    let counting = lab.count().await;
    assert!(!counting.latest_unread);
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
    let named = lab.edit("$named", "$gone-too");
    lab.sync(vec![named], (0, 0)).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts.mentions, 1, "{:?}", counting.entries);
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
    let me = lab.me();
    let friends = lab.reply("$friends", "$a");
    let mut mine = lab.reply("$mine", "$a");
    mine["sender"] = json!(me);
    let main = lab.message("$main");
    lab.sync(vec![friends, mine, main], (1, 0)).await;
    lab.count().await;
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await,
        vec![(json!("$main"), json!("$main"))]
    );
    let mut late = lab.reply("$late", "$b");
    late["origin_server_ts"] = json!(1);
    lab.sync(vec![late], (1, 0)).await;
    lab.count().await;
    lab.mark_read().await;
    assert_eq!(
        lab.read_markers().await[1..],
        [(json!("$main"), json!("$main"))]
    );
    let next = lab.reply("$next", "$b");
    lab.sync(vec![next], (1, 0)).await;
    lab.count().await;
    lab.mark_read().await;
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
    assert_eq!(lab.count_all().await.counts, counts(0, 0));
    let mut late = lab.message("$late");
    late["origin_server_ts"] = json!(1);
    lab.sync_given(vec![late], json!({}), None, None).await;
    assert_eq!(lab.count_all().await.counts, counts(1, 0));
}

/// Jump to Unread in a room with no fully-read marker goes to the read
/// receipt, as v1.9.3's did; a marker goes first.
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
        Some(id("$one"))
    );
    assert_eq!(
        unread::jump_target(&lab.room(), &cache, Some(id("$two"))).await,
        Some(id("$two"))
    );
}

// The record on the device (R1's durability).

/// A settled 8 is kept. The device then dies between the SDK's stores and
/// the record of a later 0: the receipt that read the room is stored, its
/// record is not. Started again offline, every consumer shows the 8 at
/// once, before anything counts, and a count shows it too until a sync of
/// the new run is taken in whole; then the room counts from what the
/// device holds, without fetching history.
#[tokio::test]
async fn a_kept_count_stands_after_a_restart_until_a_sync_is_taken_in() {
    let mut lab = Lab::on_disk("eight", owned_room_id!("!eight:example.org")).await;
    let mut events: Vec<Value> = (0..6).map(|i| lab.message(&format!("$m{i}"))).collect();
    events.push(lab.mention("$p0"));
    events.push(lab.mention("$p1"));
    lab.sync(events, (8, 2)).await;
    assert_eq!(lab.count().await.counts, counts(8, 2));
    assert!(lab.keep().await);
    assert_eq!(
        lab.record().await.map(|r| r.membership),
        Some(id("$my-join"))
    );
    let receipt = lab.receipt("$p1", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));

    lab.restart().await;
    let room = lab.room();
    assert!(lab.book.is_restored(&lab.room_id));
    let restored = lab.book.published(&lab.room_id).expect("restored");
    assert_eq!(restored.counts, counts(8, 2));
    assert_eq!(ids(&restored).len(), 8);
    let shown = lab.book.shown(&room, &lab.rules).await;
    assert_eq!(shown.counts, counts(8, 2));
    assert_eq!(lab.book.get(&room, &lab.rules).await.counts, counts(8, 2));
    assert_eq!(lab.count().await.counts, counts(8, 2));
    assert!(lab.book.is_restored(&lab.room_id));

    lab.sync(vec![], (0, 0)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    assert!(!lab.book.is_restored(&lab.room_id));
    assert_eq!(lab.history_requests().await, 0);
    assert!(lab.keep().await);
    lab.restart().await;
    assert_eq!(
        lab.book.published(&lab.room_id).map(|c| c.counts),
        Some(counts(0, 0))
    );
}

/// The same with the writer held before it writes the 0, as the running
/// account writes: the device that dies there restarts with the 8.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_device_that_dies_before_the_record_is_written_restarts_with_the_last_one() {
    let mut lab = Lab::on_disk("held", owned_room_id!("!held:example.org")).await;
    let (_rules, driver) = lab.drive_until(async {});
    let events: Vec<Value> = (0..8).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(events, (8, 0)).await;
    let book = lab.book.clone();
    let room_id = lab.room_id.clone();
    eventually(|| async { (lab.kept().await? == counts(8, 0)).then_some(()) }).await;
    let held = crate::test_hooks::hold_unread_record(&room_id);
    let receipt = lab.receipt("$m7", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    held.reached.await.expect("the writer reaches the record");
    assert_eq!(book.published(&room_id).unwrap().counts, counts(0, 0));
    driver.abort();
    let _ = driver.await;
    drop(held.go_on);
    drop(book);
    lab.restart().await;
    assert_eq!(
        lab.book.published(&lab.room_id).map(|c| c.counts),
        Some(counts(8, 0))
    );
}

/// A record that cannot be written leaves the last one in place and is
/// tried again: a restart in between shows the last one, a restart after
/// the write the new one.
#[tokio::test]
async fn a_failed_write_keeps_the_last_record_and_is_tried_again() {
    let mut lab = Lab::on_disk("failed", owned_room_id!("!failed:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    let checkpoint = lab.book.checkpoint().unwrap();
    checkpoint
        .fail
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    assert!(!lab.keep().await);
    assert!(!lab.keep().await, "tried again, and failed again");
    assert_eq!(lab.kept().await, Some(counts(1, 0)));
    checkpoint
        .fail
        .store(false, std::sync::atomic::Ordering::SeqCst);
    assert!(lab.keep().await);
    drop(checkpoint);
    lab.restart().await;
    assert_eq!(
        lab.book.published(&lab.room_id).map(|c| c.counts),
        Some(counts(0, 0))
    );
}

/// One unread message read and another come in one sync: the count stays 1
/// with another message in it, and the record has the new one, so the
/// restart shows that row and the same count, not the old row.
#[tokio::test]
async fn an_equal_count_with_another_message_is_kept_as_such() {
    let mut lab = Lab::on_disk("equal", owned_room_id!("!equal:example.org")).await;
    let a = lab.message("$a");
    lab.sync(vec![a], (1, 0)).await;
    assert_eq!(ids(&lab.count().await), ["$a"]);
    assert!(lab.keep().await);
    let first = lab.record().await.unwrap().generation();
    let b = lab.message("$b");
    let receipt = lab.receipt("$a", None);
    lab.sync_with(vec![b], (1, 0), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert_eq!(
        (counting.counts, ids(&counting)),
        (counts(1, 0), vec!["$b".to_owned()])
    );
    assert!(lab.keep().await);
    assert!(lab.record().await.unwrap().generation() > first);
    lab.restart().await;
    let restored = lab.book.published(&lab.room_id).unwrap();
    assert_eq!(
        (restored.counts, ids(&restored)),
        (counts(1, 0), vec!["$b".to_owned()])
    );
    // Counted again once a sync is taken in, the row is the same message,
    // found again in the event cache.
    lab.sync(vec![], (1, 0)).await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$b"]);
}

/// A record of the membership before a leave never counts for the one
/// after it: the leave removes the record, and the record a writer still
/// held from before (written over the removal by a device that dies right
/// after) is not restored once the account has joined again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn old_membership_work_after_a_rejoin_restores_nothing() {
    let mut lab = Lab::on_disk("rejoin", owned_room_id!("!rejoin:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    let room_id = lab.room_id.clone();
    // The writer takes the record and is held before writing it.
    let held = crate::test_hooks::hold_unread_record(&room_id);
    let checkpoint = lab.book.checkpoint().unwrap();
    let writer = tokio::spawn(async move { checkpoint.flush().await });
    held.reached.await.expect("the writer reaches the record");
    // The account leaves and joins again meanwhile.
    let me = lab.me();
    lab.pos += 1;
    lab.server
        .mock_sync()
        .ok_json(json!({
            "next_batch": format!("s{}", lab.pos),
            "rooms": { "leave": { room_id.as_str(): {
                "timeline": { "events": [{
                    "type": "m.room.member", "state_key": me, "sender": me,
                    "event_id": "$my-leave", "origin_server_ts": lab.ts + 1,
                    "content": { "membership": "leave" },
                }], "limited": false },
            } } },
        }))
        .mock_once()
        .mount()
        .await;
    lab.client.sync_once(SyncSettings::default()).await.unwrap();
    lab.book.forget(&room_id);
    lab.ts += 10;
    let rejoin = json!({
        "type": "m.room.member", "state_key": me, "sender": me,
        "event_id": "$my-join-again", "origin_server_ts": lab.ts,
        "content": { "membership": "join" },
        "unsigned": { "prev_content": { "membership": "leave" } },
    });
    let two = lab.message("$two");
    lab.apply(json!({
        "state": { "events": [rejoin.clone()] },
        "timeline": { "events": [rejoin, two], "limited": false },
    }))
    .await;
    let counting = lab.count().await;
    assert_eq!(ids(&counting), ["$two"]);
    // The device dies as the held writer has written the old record,
    // before it goes on to the new one.
    let next = crate::test_hooks::hold_unread_record(&room_id);
    drop(held.go_on);
    next.reached
        .await
        .expect("the writer goes on to the new record");
    writer.abort();
    let _ = writer.await;
    assert_eq!(
        lab.record().await.map(|r| r.membership),
        Some(id("$my-join"))
    );
    lab.restart().await;
    assert!(!lab.book.is_restored(&room_id));
    assert!(lab.book.published(&room_id).is_none());
    // Written in order, the new membership's record is what stays, once a
    // sync of the new run brought the room.
    lab.sync(vec![], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    assert_eq!(
        lab.record().await.map(|r| r.membership),
        Some(id("$my-join-again"))
    );
}

/// A record made by other rules, or one that cannot be read, is no record.
#[tokio::test]
async fn a_record_of_other_rules_or_unreadable_is_not_restored() {
    let mut lab = Lab::on_disk("rules", owned_room_id!("!rules:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    lab.rules = Arc::new(Rules::new(UnreadRules {
        keywords: vec!["tea".to_owned()],
        ..UnreadRules::default()
    }));
    lab.restart().await;
    assert!(lab.book.published(&lab.room_id).is_none());
    // Removed: the rules may change back, and the record is no more current
    // for them than for these.
    assert!(lab.keep().await);
    assert!(lab.record().await.is_none());
    lab.client
        .state_store()
        .set_custom_value_no_read(
            format!("chat.dirac.unread.{}", lab.room_id).as_bytes(),
            b"{not a record".to_vec(),
        )
        .await
        .unwrap();
    lab.restart().await;
    assert!(lab.book.published(&lab.room_id).is_none());
}

/// A row of a restored room that the device now holds as read or removed
/// does not show in the list of unread messages, while the room's count
/// stays the record's until a sync is taken in; and a stale page of the
/// homeserver's list cannot bring back a message read before the record.
#[tokio::test]
async fn restored_rows_are_checked_against_reads_and_redactions() {
    let mut lab = Lab::on_disk("rows", owned_room_id!("!rows:example.org")).await;
    let events: Vec<Value> = ["$a", "$b", "$c"]
        .iter()
        .map(|id| lab.message(id))
        .collect();
    lab.sync(events, (3, 0)).await;
    let receipt = lab.receipt("$a", None);
    lab.sync_with(vec![], (2, 0), None, Some(receipt)).await;
    assert_eq!(ids(&lab.count().await), ["$b", "$c"]);
    assert!(lab.keep().await);
    // Stored by the SDK, but the device dies before the record of it.
    let redaction = lab.redaction("$gone", "$c");
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![redaction], (0, 0), None, Some(receipt))
        .await;
    lab.restart().await;
    let restored = lab.book.published(&lab.room_id).unwrap();
    assert_eq!(restored.counts, counts(2, 0));
    let rows: Vec<&crate::account::unread::Counted> = restored.entries.iter().collect();
    let unread = lab.book.still_unread(&lab.room(), &rows).await;
    let by_id: Vec<(String, bool)> = rows
        .iter()
        .map(|row| row.id.to_string())
        .zip(unread)
        .collect();
    assert_eq!(by_id, [("$b".to_owned(), false), ("$c".to_owned(), false)]);
    assert!(!restored.may_be_unread(&id("$a"), None, false));
    assert!(!restored.may_be_unread(&id("$a"), None, true));
}

// The fix round of the record (review of 2026-12-05).

/// A record restored, a room the SDK counted before this run did, or a
/// room with nothing to go by, is provisional: it shows, and nothing marks
/// the room read on its say (finding 1). A count of this run is not.
#[tokio::test]
async fn a_record_or_a_count_before_this_runs_is_provisional() {
    let mut lab = Lab::on_disk("provisional", owned_room_id!("!provisional:example.org")).await;
    let events: Vec<Value> = (0..3).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(events, (3, 0)).await;
    let counted = lab.count().await;
    assert!(!counted.provisional);
    assert!(!super::as_unread(&lab.rules, &lab.room(), &counted).provisional);
    assert!(lab.keep().await);

    lab.restart().await;
    let room = lab.room();
    let restored = lab.book.published(&lab.room_id).expect("restored");
    let unread = super::as_unread(&lab.rules, &room, &restored);
    assert!(unread.dot && unread.provisional);
    assert!(
        lab.count().await.provisional,
        "the record stands, provisional"
    );
    // Before this run's first sync, a room without a record: nothing.
    let other = Book::default();
    other.keep_records(&lab.client);
    let nothing = other.shown(&room, &lab.rules).await;
    assert!(nothing.provisional && nothing.counts == Counts::default());

    lab.sync(vec![], (3, 0)).await;
    // What the SDK counted, before the book counted the room.
    assert!(other.shown(&room, &lab.rules).await.provisional);
    let counted = lab.count().await;
    assert_eq!(counted.counts, counts(3, 0));
    assert!(!counted.provisional);
    assert!(!super::as_unread(&lab.rules, &room, &counted).provisional);
}

/// After a record of B and C, the device stores a receipt for B and a
/// redaction of C, and a message D read as the homeserver's list said,
/// and dies before the record of it. Started again, the homeserver's rows
/// for them, from a page fetched before or a stale one, are read (B, D) or
/// gone with their text (C) (finding 2).
#[tokio::test]
async fn a_stale_page_brings_back_no_row_read_or_redacted_since() {
    let mut lab = Lab::on_disk("stale", owned_room_id!("!stale:example.org")).await;
    // Its counts for the room stand for what is not held (Continuwuity):
    // a count after the gap is whole, and kept.
    let d = lab.mention("$d");
    lab.sync(vec![d], (1, 1)).await;
    lab.count().await;
    // D is no longer held, and the homeserver's list says it was read.
    let b = lab.mention("$b");
    let c = lab.mention("$c");
    lab.sync_with(vec![b, c], (3, 3), Some("gap"), None).await;
    lab.book.remember_read(&lab.room_id, &id("$d"));
    assert_eq!(ids(&lab.count().await), ["$b", "$c"]);
    assert!(lab.keep().await);
    // Stored by the SDK; the device dies before the record of it.
    let redaction = lab.redaction("$gone", "$c");
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![redaction], (0, 0), None, Some(receipt))
        .await;
    lab.restart().await;
    let room = lab.room();
    assert_eq!(
        ids(&lab.book.published(&lab.room_id).unwrap()),
        ["$b", "$c"]
    );
    let rows: Vec<_> = ["$b", "$c", "$d"]
        .iter()
        .map(|event| server_row(&room, event, None, None))
        .collect();
    let verdicts = lab.book.server_rows(&lab.rules, &rows).await;
    use super::Evidence::*;
    assert_eq!(verdicts, [Read, Removed, Read]);
    // C's text never comes back, from its own event or from an edit of it.
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    let page_c = json!({
        "type": "m.room.message", "event_id": "$c", "sender": FRIEND,
        "origin_server_ts": 1, "content": { "msgtype": "m.text", "body": "secret" },
    });
    assert_eq!(
        unread::listed_reads(&cache, id("$c"), false, &timeline_event(page_c), 1).await,
        None
    );
    let page_edit = json!({
        "type": "m.room.message", "event_id": "$c-edit", "sender": FRIEND,
        "origin_server_ts": 2, "content": {
            "msgtype": "m.text", "body": "* secret",
            "m.new_content": { "msgtype": "m.text", "body": "secret" },
            "m.relates_to": { "rel_type": "m.replace", "event_id": "$c" },
        },
    });
    assert_eq!(
        unread::listed_reads(&cache, id("$c"), true, &timeline_event(page_edit), 2).await,
        None
    );
}

/// The homeserver's list says a message read while its count publishes:
/// the record keeps what the count went by, never the message as unread
/// together with that read (finding 2).
#[tokio::test]
async fn a_read_from_the_list_during_a_count_is_not_kept_against_it() {
    let mut lab = Lab::on_disk("late-read", owned_room_id!("!late-read:example.org")).await;
    let a = lab.message("$a");
    lab.sync(vec![a], (1, 0)).await;
    let (book, room_id) = (lab.book.clone(), lab.room_id.clone());
    *lab.book.before_publishing.lock().unwrap() = Some(Box::new(move || {
        book.remember_read(&room_id, &id("$a"));
    }));
    assert_eq!(ids(&lab.count().await), ["$a"]);
    assert!(lab.keep().await);
    let (entries, server_read) = lab.record().await.unwrap().ids();
    assert_eq!(entries, [id("$a")]);
    assert!(server_read.is_empty(), "{server_read:?}");
    // Counted again, it is read, and kept so.
    assert!(ids(&lab.count().await).is_empty());
    assert!(lab.keep().await);
    let (entries, server_read) = lab.record().await.unwrap().ids();
    assert!(entries.is_empty());
    assert_eq!(server_read, [id("$a")]);
}

/// A record's row shows as the edit the record counted it by: one edited
/// since waits for the room to be counted (finding 3).
#[tokio::test]
async fn a_restored_row_edited_since_does_not_show() {
    let mut lab = Lab::on_disk("edited", owned_room_id!("!edited:example.org")).await;
    let a = lab.message("$a");
    lab.sync(vec![a], (1, 0)).await;
    assert_eq!(ids(&lab.count().await), ["$a"]);
    assert!(lab.keep().await);
    let edit = lab.edit_saying("$a2", "$a", "changed");
    lab.sync(vec![edit], (1, 0)).await;
    lab.restart().await;
    let room = lab.room();
    let restored = lab.book.published(&lab.room_id).unwrap();
    // A record's rows wait for a sync of this run.
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
    let shown = lab
        .book
        .rows(&room, &cache, &rows, restored.frontier.as_deref())
        .await;
    assert!(shown[0].is_none());
    drop(cache);
    lab.sync(vec![], (1, 0)).await;
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
    let shown = lab
        .book
        .rows(&room, &cache, &rows, restored.frontier.as_deref())
        .await;
    assert!(shown[0].is_none(), "shown as the original after an edit");
    // Counted by the latest edit: shown as it reads with it.
    let mut latest = restored.entries[0].clone();
    latest.revision = Some(id("$a2"));
    let shown = lab.book.rows(&room, &cache, &[&latest], None).await;
    assert_eq!(
        shown[0]
            .as_ref()
            .map(|(_, event)| event["content"]["body"].clone()),
        Some(json!("changed"))
    );
}

/// A record's edit of a message the device does not hold reads as the
/// edit's own event, looked up again by its ID (finding 3).
#[tokio::test]
async fn a_restored_edit_reads_from_its_own_event() {
    let mut lab = Lab::new().await;
    let edit = lab.edit_saying("$e", "$elsewhere", "found again");
    lab.sync(vec![edit], (0, 0)).await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let row = unread::Counted {
        id: id("$elsewhere"),
        root: None,
        ts: 1,
        counts: counts(1, 0),
        revision: Some(id("$e")),
        edit: Some((FRIEND.to_owned(), Value::Null)),
        unknown_author: false,
        encrypted: false,
        pushed: Counts::default(),
    };
    let (sender, event) = unread::as_it_reads(&cache, &row).await.expect("readable");
    assert_eq!(sender, FRIEND);
    assert_eq!(event["content"]["body"], "found again");
}

/// A receipt the record did not know, on an event the device no longer
/// holds, may be after a row the device does not hold either: the row is
/// uncertain and does not show (finding 3).
#[tokio::test]
async fn a_row_a_later_receipt_cannot_be_placed_against_does_not_show() {
    let mut lab = Lab::on_disk("place", owned_room_id!("!place:example.org")).await;
    let a = lab.message("$a");
    let b = lab.message("$b");
    lab.sync(vec![a, b], (2, 0)).await;
    assert_eq!(ids(&lab.count().await), ["$a", "$b"]);
    assert!(lab.keep().await);
    // A gap unloads both; then the receipt for B, on an event not held.
    let x = lab.message("$x");
    lab.sync_with(vec![x], (3, 0), Some("gap"), None).await;
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![], (1, 0), None, Some(receipt)).await;
    lab.restart().await;
    let room = lab.room();
    let restored = lab.book.published(&lab.room_id).unwrap();
    let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
    let evidence = lab
        .book
        .evidence(&room, &rows, Some(&restored.receipts))
        .await;
    use super::Evidence::*;
    // B is named by the receipt; A cannot be placed against it.
    assert_eq!(evidence, [Uncertain, Read]);
}

/// A record's message that starts a thread is read by a receipt in its
/// thread, as the count has it (finding 3).
#[tokio::test]
async fn a_restored_message_is_read_by_its_threads_receipt() {
    let mut lab = Lab::on_disk("root", owned_room_id!("!root:example.org")).await;
    let r = lab.message("$r");
    lab.sync(vec![r], (1, 0)).await;
    assert_eq!(ids(&lab.count().await), ["$r"]);
    assert!(lab.keep().await);
    let reply = lab.reply("$t", "$r");
    let receipt = lab.receipt("$t", Some("$r"));
    lab.sync_with(vec![reply], (0, 0), None, Some(receipt))
        .await;
    lab.restart().await;
    let room = lab.room();
    let restored = lab.book.published(&lab.room_id).unwrap();
    let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
    assert_eq!(ids(&restored), ["$r"]);
    assert_eq!(lab.book.still_unread(&room, &rows).await, [false]);
}

/// The room shows its record until its count of this run is published:
/// a list asked for while that count runs still checks the record's rows
/// (finding 3).
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_record_stands_until_the_count_that_ends_it_is_published() {
    let mut lab = Lab::on_disk("ends", owned_room_id!("!ends:example.org")).await;
    let a = lab.message("$a");
    lab.sync(vec![a], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    let receipt = lab.receipt("$a", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.restart().await;
    lab.sync(vec![], (0, 0)).await;
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
    let count = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    assert!(lab.book.is_restored(&lab.room_id));
    let restored = lab.book.published(&lab.room_id).unwrap();
    assert!(restored.provisional);
    let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
    assert_eq!(lab.book.still_unread(&lab.room(), &rows).await, [false]);
    hold.go.notify_one();
    let counting = count.await.unwrap();
    assert!(ids(&counting).is_empty());
    assert!(!lab.book.is_restored(&lab.room_id));
}

/// The account's member event in the store, as a sync brings it: a join
/// with a picture, its name unchanged.
fn my_member(lab: &Lab, id: &str, unsigned: Value) -> Value {
    let me = lab.me();
    json!({
        "type": "m.room.member", "state_key": me, "sender": me,
        "event_id": id, "origin_server_ts": lab.ts + 1,
        "content": { "membership": "join", "avatar_url": "mxc://example.org/picture" },
        "unsigned": unsigned,
    })
}

/// A member event of the account that does not say it continues the
/// membership the record was made in starts another: a rejoin while the
/// device was off, seen as a join without what came before it, or as a
/// later change of name after it, restores nothing, and the record goes. A
/// change of name right after the record's member event keeps it
/// (finding 4).
#[tokio::test]
async fn a_rejoin_seen_only_in_part_restores_nothing() {
    for (case, events, restored) in [
        ("join", vec![("$join-2", json!({}))], false),
        (
            "rename",
            vec![(
                "$rename-2",
                json!({
                    "prev_content": { "membership": "join" },
                    "replaces_state": "$join-2",
                }),
            )],
            false,
        ),
        (
            "renamed",
            vec![(
                "$rename",
                json!({
                    "prev_content": { "membership": "join" },
                    "replaces_state": "$my-join",
                }),
            )],
            true,
        ),
    ] {
        let room_id = OwnedRoomId::try_from(format!("!member-{case}:example.org")).unwrap();
        let mut lab = Lab::on_disk(&format!("member-{case}"), room_id).await;
        let one = lab.message("$one");
        lab.sync(vec![one], (1, 0)).await;
        lab.count().await;
        assert!(lab.keep().await);
        let state: Vec<Value> = events
            .iter()
            .map(|(id, unsigned)| my_member(&lab, id, unsigned.clone()))
            .collect();
        lab.apply(json!({ "state": { "events": state } })).await;
        lab.restart().await;
        assert_eq!(lab.book.is_restored(&lab.room_id), restored, "{case}");
        assert!(lab.keep().await);
        assert_eq!(lab.record().await.is_some(), restored, "{case}");
    }
}

/// A member event that does not say the account is a member is no
/// membership (finding 4).
#[test]
fn only_a_join_is_a_membership() {
    let event = |membership: &str| {
        json!({
            "type": "m.room.member", "event_id": "$m", "state_key": "@me:example.org",
            "content": { "membership": membership },
        })
    };
    assert!(super::checkpoint::Membership::parse(&event("join")).is_some());
    for other in ["leave", "invite", "ban", "knock"] {
        assert!(super::checkpoint::Membership::parse(&event(other)).is_none());
    }
}

/// A sync that brings other rooms, or none, shows the room counted from
/// what the device holds, but keeps its record: only a sync that brings
/// the room makes its count the one kept (finding 5).
#[tokio::test]
async fn a_sync_without_the_room_keeps_its_record() {
    let mut lab = Lab::on_disk("unrelated", owned_room_id!("!unrelated:example.org")).await;
    let events: Vec<Value> = (0..8).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(events, (8, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    let receipt = lab.receipt("$m7", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.restart().await;
    assert_eq!(
        lab.book.published(&lab.room_id).map(|c| c.counts),
        Some(counts(8, 0))
    );
    lab.apply_nothing().await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    assert!(lab.keep().await);
    assert_eq!(lab.kept().await, Some(counts(8, 0)), "the record stays");
    lab.sync(vec![], (0, 0)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    assert!(lab.keep().await);
    assert_eq!(lab.kept().await, Some(counts(0, 0)));
}

/// The rules change as a count by the old ones is about to publish:
/// nothing of it is published or kept (finding 6).
#[tokio::test]
async fn a_count_by_rules_changed_as_it_publishes_is_neither_published_nor_kept() {
    let mut lab = Lab::on_disk("change", owned_room_id!("!change:example.org")).await;
    let (rules_tx, rules_rx) = tokio::sync::watch::channel(lab.rules.clone());
    lab.book.follow_rules(rules_rx);
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let changed = Arc::new(Rules::new(UnreadRules {
        keywords: vec!["tea".to_owned()],
        ..UnreadRules::default()
    }));
    let next = changed.clone();
    *lab.book.before_publishing.lock().unwrap() = Some(Box::new(move || {
        let _ = rules_tx.send(next);
    }));
    lab.count().await;
    assert!(lab.book.published(&lab.room_id).is_none());
    assert!(lab.keep().await);
    assert!(lab.record().await.is_none());
}

/// While the driver follows the rules, a room counted by the old ones
/// shows that one publication to every consumer until it is counted
/// again: a list (`shown`) and a direct query (`get`) agree (finding 6).
#[tokio::test]
async fn every_consumer_shows_one_publication_across_a_change_of_rules() {
    let mut lab = Lab::new().await;
    let (rules_tx, rules_rx) = tokio::sync::watch::channel(lab.rules.clone());
    lab.book.follow_rules(rules_rx);
    let one = lab.message_from(
        FRIEND,
        "$tea",
        json!({ "msgtype": "m.text", "body": "tea time" }),
    );
    lab.sync(vec![one], (1, 0)).await;
    let old = lab.count().await;
    let changed = Arc::new(Rules::new(UnreadRules {
        keywords: vec!["tea".to_owned()],
        ..UnreadRules::default()
    }));
    rules_tx.send(changed.clone()).unwrap();
    let room = lab.room();
    let shown = lab.book.shown(&room, &changed).await;
    let got = lab.book.get(&room, &changed).await;
    assert!(Arc::ptr_eq(&shown.rules, &old.rules));
    assert!(Arc::ptr_eq(&got.rules, &old.rules));
    assert_eq!(got.counts, shown.counts);
}

/// A record made while the rules read the account's own display name (no
/// name of its own in the room) is restored before that name is known
/// again, as at a start without the homeserver (finding 6).
#[tokio::test]
async fn a_record_made_with_the_accounts_own_name_is_restored_before_it_is_known() {
    let mut lab = Lab::on_disk("fallback", owned_room_id!("!fallback:example.org")).await;
    lab.book
        .matcher
        .set_global_name(Some("Rosalind".to_owned()));
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    lab.restart().await;
    assert!(lab.book.is_restored(&lab.room_id));
    // Known again, and the same: counted as the record was.
    lab.book
        .matcher
        .set_global_name(Some("Rosalind".to_owned()));
    lab.sync(vec![], (1, 0)).await;
    assert_eq!(ids(&lab.count().await), ["$one"]);
}

/// A record of a room that has since become encrypted (or direct) is no
/// record; the user's mark on the room is the record's while it stands
/// (finding 6).
#[tokio::test]
async fn a_record_counts_only_for_a_room_of_its_kind_and_keeps_its_mark() {
    let mut lab = Lab::on_disk("kind", owned_room_id!("!kind:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    // Marked unread after the record: the record says not.
    lab.apply(json!({ "account_data": { "events": [
        { "type": "m.marked_unread", "content": { "unread": true } },
    ] } }))
    .await;
    lab.restart().await;
    let room = lab.room();
    assert!(room.is_marked_unread());
    let restored = lab.book.published(&lab.room_id).unwrap();
    assert!(!super::as_unread(&lab.rules, &room, &restored).marked_unread);
    // Encrypted after the record: no record.
    lab.ts += 1;
    let encryption = json!({
        "type": "m.room.encryption", "state_key": "", "sender": FRIEND,
        "event_id": "$encryption", "origin_server_ts": lab.ts,
        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
    });
    lab.apply(json!({ "state": { "events": [encryption] } }))
        .await;
    lab.restart().await;
    assert!(!lab.book.is_restored(&lab.room_id));
}

/// What comes in while a room shows its record changes what the room says
/// a list of its messages is (`listed`), so that the list is checked again
/// (finding 6).
#[tokio::test]
async fn a_record_looked_at_again_asks_its_list_again() {
    let mut lab = Lab::on_disk("listed", owned_room_id!("!listed:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    lab.restart().await;
    let room = lab.room();
    let before = super::as_unread(
        &lab.rules,
        &room,
        &lab.book.published(&lab.room_id).unwrap(),
    );
    let after = super::as_unread(&lab.rules, &room, &lab.count().await);
    assert_ne!(before.listed, after.listed);
    assert_eq!(before.notifications, after.notifications);
}

/// A room without a record (a profile from before, or one rejected) shows
/// nothing until a sync of this run is taken in, even where the stores
/// hold its messages: they may hold a sync of the run before in part
/// (finding 7).
#[tokio::test]
async fn a_room_without_a_record_shows_nothing_until_this_run_syncs() {
    let mut lab = Lab::on_disk("none", owned_room_id!("!none:example.org")).await;
    let events: Vec<Value> = (0..3).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(events, (3, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    lab.client
        .state_store()
        .remove_custom_value(format!("chat.dirac.unread.{}", lab.room_id).as_bytes())
        .await
        .unwrap();
    lab.restart().await;
    let room = lab.room();
    assert!(lab.book.published(&lab.room_id).is_none());
    let shown = lab.book.shown(&room, &lab.rules).await;
    assert_eq!(
        (shown.counts, shown.unknown),
        (Counts::default(), Unknown::default())
    );
    assert_eq!(
        lab.book.get(&room, &lab.rules).await.counts,
        Counts::default()
    );
    assert!(lab.book.published(&lab.room_id).is_none());
    lab.sync(vec![], (3, 0)).await;
    assert_eq!(lab.count().await.counts, counts(3, 0));
}

/// Records are read after the account started: a room counted first, once
/// a sync of this run is in, keeps its count (finding 7).
#[tokio::test]
async fn a_room_counted_before_its_record_is_read_keeps_its_count() {
    let mut lab = Lab::on_disk("late", owned_room_id!("!late:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    let receipt = lab.receipt("$one", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.restart_unrestored().await;
    lab.sync(vec![], (0, 0)).await;
    assert_eq!(lab.count().await.counts, counts(0, 0));
    lab.book.restore(&lab.client, &lab.rules).await;
    assert!(!lab.book.is_restored(&lab.room_id));
    assert_eq!(
        lab.book.published(&lab.room_id).map(|c| c.counts),
        Some(counts(0, 0))
    );
}

/// How long the records of 2,000 rooms take to read, and what an account
/// start waits for them: nothing (finding 7). Run by hand:
/// `cargo test -p dirac-core --lib -- --ignored restoring_2000_records --nocapture`.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn restoring_2000_records() {
    const ROOMS: usize = 2_000;
    let dir = std::env::temp_dir().join(format!("dirac-ledger-2000-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let server = MatrixMockServer::from_server(
        matrix_sdk::test_utils::wiremock::MockServer::builder()
            .start()
            .await,
    );
    let client = Lab::client_on(&server, Some(&dir), user_id!("@me:example.org")).await;
    let me = client.user_id().unwrap().to_string();
    let mut join = serde_json::Map::new();
    for index in 0..ROOMS {
        let messages: Vec<Value> = (0..3)
            .map(|m| {
                json!({
                    "type": "m.room.message", "event_id": format!("$m{m}-{index}"),
                    "sender": FRIEND, "origin_server_ts": 10 + m,
                    "content": { "msgtype": "m.text", "body": format!("line {m}") },
                })
            })
            .collect();
        let mut timeline = vec![member(&me, &format!("$join-{index}"), 5)];
        timeline.extend(messages);
        join.insert(
            format!("!room{index}:example.org"),
            json!({
                "state": { "events": [
                    {
                        "type": "m.room.create", "state_key": "", "sender": FRIEND,
                        "event_id": format!("$create-{index}"), "origin_server_ts": 1,
                        "content": { "creator": FRIEND, "room_version": "10" },
                    },
                    member(FRIEND, &format!("$friend-{index}"), 3),
                    member(&me, &format!("$join-{index}"), 5),
                ] },
                "timeline": { "events": timeline, "limited": false },
                "unread_notifications": { "notification_count": 3, "highlight_count": 0 },
            }),
        );
    }
    let book = Arc::new(Book::default());
    book.keep_records(&client);
    server
        .mock_sync()
        .ok_json(json!({ "next_batch": "s1", "rooms": { "join": join } }))
        .mock_once()
        .mount()
        .await;
    client.sync_once(SyncSettings::default()).await.unwrap();
    let rules = Arc::new(Rules::new(UnreadRules::default()));
    let started = std::time::Instant::now();
    stream_each(client.joined_rooms(), |room| {
        let (book, rules) = (book.clone(), rules.clone());
        async move {
            book.count(&room, &rules).await;
        }
    })
    .await;
    assert!(book.checkpoint().unwrap().flush().await);
    eprintln!("counted and kept {ROOMS} rooms in {:?}", started.elapsed());
    drop((book, client));

    let client = Lab::client_on(&server, Some(&dir), user_id!("@me:example.org")).await;
    let book = Arc::new(Book::default());
    let started = std::time::Instant::now();
    book.keep_records(&client);
    let waited = started.elapsed();
    let restoring = {
        let (book, client, rules) = (book.clone(), client.clone(), rules.clone());
        tokio::spawn(async move { book.restore(&client, &rules).await })
    };
    restoring.await.unwrap();
    let restored = started.elapsed();
    let published = client
        .joined_rooms()
        .iter()
        .filter(|room| book.is_restored(room.room_id()))
        .count();
    eprintln!("start waits {waited:?}; {published} of {ROOMS} records restored in {restored:?}");
    assert_eq!(published, ROOMS);
    drop((book, client));
    let _ = std::fs::remove_dir_all(&dir);
}

/// Runs `each` on every item, eight at a time.
async fn stream_each<T, F: Future<Output = ()>>(items: Vec<T>, each: impl FnMut(T) -> F) {
    use futures_util::StreamExt;
    futures_util::stream::iter(items)
        .for_each_concurrent(8, each)
        .await;
}

// The second fix round (re-read of 2026-12-05).

/// A recount after a sync that did not bring the room still uses the
/// record: its messages that no event held decided. It stays provisional,
/// with the record's receipts, until it rests on this run's evidence alone
/// (sequence 1.2).
#[tokio::test]
async fn a_recount_that_uses_the_record_stays_provisional() {
    let mut lab = Lab::on_disk("mixed", owned_room_id!("!mixed:example.org")).await;
    let m0 = lab.message("$m0");
    let m1 = lab.message("$m1");
    lab.sync(vec![m0, m1], (2, 0)).await;
    lab.count().await;
    // A gap: the two are no longer held, and the homeserver counts more.
    let x = lab.message("$x");
    lab.sync_with(vec![x], (5, 0), Some("gap"), None).await;
    let counting = lab.count().await;
    assert!(!counting.provisional);
    assert!(counting.unknown.total > 0);
    assert!(lab.keep().await);

    lab.restart().await;
    lab.apply_nothing().await;
    let counting = lab.count().await;
    assert!(counting.provisional, "the record's messages");
    assert!(counting.frontier.is_some());
    // Read on this device up to what it holds: nothing of the record is
    // used any more.
    let receipt = lab.receipt("$x", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let counting = lab.count().await;
    assert!(!counting.provisional);
    assert!(counting.frontier.is_none());
}

/// A notification can arrive before its message is synced or counted.
#[tokio::test]
async fn a_listed_message_ahead_of_its_room_count_is_not_read() {
    let mut lab = Lab::new().await;
    let first = lab.mention("$first");
    lab.sync(vec![first], (1, 1)).await;
    assert_eq!(ids(&lab.count().await), ["$first"]);

    let rows = [server_row(&lab.room(), "$next", None, None)];
    let verdict = lab.book.server_rows(&lab.rules, &rows).await;
    assert_eq!(verdict, [super::Evidence::Uncertain]);
    // Not known to be read: the Inbox keeps the homeserver's row.
    assert!(verdict[0].may_still_be_unread());

    let next = lab.mention("$next");
    lab.sync(vec![next], (2, 2)).await;
    let verdict = lab.book.server_rows(&lab.rules, &rows).await;
    assert_eq!(verdict, [super::Evidence::Uncertain]);

    assert_eq!(ids(&lab.count().await), ["$first", "$next"]);
    let verdict = lab.book.server_rows(&lab.rules, &rows).await;
    assert_eq!(verdict, [super::Evidence::Unread]);

    let receipt = lab.receipt("$next", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let verdict = lab.book.server_rows(&lab.rules, &rows).await;
    assert_eq!(verdict, [super::Evidence::Read]);
}

/// A message of the homeserver's list, in this thread, sent then.
fn server_row(
    room: &matrix_sdk::Room,
    event: &str,
    root: Option<&str>,
    sent: Option<u64>,
) -> super::ServerRow {
    super::ServerRow {
        room: room.clone(),
        event: id(event),
        root: root.map(id),
        sent,
    }
}

/// Mark as Read clears the list's row of a message a sync skipped, though
/// the device never held it: at once, and for good once the homeserver took
/// it. One it refuses brings the row back. A later reply, and a message sent
/// at the same time, stay.
#[tokio::test]
async fn a_room_marked_read_clears_the_rows_of_messages_a_sync_skipped() {
    use super::Evidence::Read;
    let mut lab = Lab::new().await;
    let old = lab.message("$old");
    lab.sync(vec![old], (0, 0)).await;
    lab.count().await;
    let skipped = lab.mention("$skipped");
    let later = lab.message("$later");
    let together = later["origin_server_ts"].clone();
    let reply = lab.reply("$reply", "$old");
    lab.sync_with(vec![later], (0, 0), Some("gap"), None).await;
    lab.count().await;
    let sent = |event: &Value| event["origin_server_ts"].as_u64();
    let room = lab.room();
    let rows = [
        server_row(&room, "$skipped", None, sent(&skipped)),
        server_row(&room, "$reply", Some("$old"), sent(&reply)),
        server_row(&room, "$together", None, together.as_u64()),
    ];
    let read = async |lab: &Lab| {
        let verdicts = lab.book.server_rows(&lab.rules, &rows).await;
        verdicts.into_iter().map(|v| v == Read).collect::<Vec<_>>()
    };
    assert_eq!(read(&lab).await, [false, false, false]);
    let shown = super::as_unread(&lab.rules, &room, &lab.count().await).listed;

    // Not on the homeserver yet.
    let here = lab.read_here(Scope::All, "$later").await;
    assert_eq!(read(&lab).await, [true, false, false]);
    // The inbox checks its rows again.
    let after = super::as_unread(&lab.rules, &room, &lab.count().await).listed;
    assert_ne!(shown, after);
    // Refused.
    drop(here);
    assert_eq!(read(&lab).await, [false, false, false]);

    lab.read_here(Scope::All, "$later").await.taken();
    let receipt = lab.receipt("$later", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.count().await;
    assert_eq!(read(&lab).await, [true, false, false]);
}

/// Mark as Read clears the list's row of a message that came just before,
/// which no count published has: the row is checked again when the read is
/// counted, and not when its receipt comes back, which changes no count.
#[tokio::test]
async fn a_room_marked_read_clears_the_row_of_a_message_not_counted_yet() {
    use super::Evidence::Read;
    let mut lab = Lab::new().await;
    let old = lab.message("$old");
    lab.sync(vec![old], (1, 0)).await;
    lab.count().await;
    let mention = lab.mention("$mention");
    let later = lab.message("$later");
    lab.sync(vec![mention, later], (3, 1)).await;
    let here = lab.read_here(Scope::All, "$later").await;
    let room = lab.room();
    let counted = super::as_unread(&lab.rules, &room, &lab.count().await).listed;
    let rows = [server_row(&room, "$mention", None, None)];
    let verdicts = lab.book.server_rows(&lab.rules, &rows).await;
    assert_eq!(verdicts, [Read]);
    here.taken();
    let receipt = lab.receipt("$later", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    let again = super::as_unread(&lab.rules, &room, &lab.count().await).listed;
    assert_eq!(counted, again);
}

/// The messages fetched for Mark as Read leave the memory again: what they
/// were read up to is still known.
#[tokio::test]
async fn a_row_stays_read_when_its_messages_leave_the_memory() {
    use super::Evidence::Read;
    let mut lab = Lab::new().await;
    let mention = lab.mention("$mention");
    let later = lab.message("$later");
    lab.sync(vec![mention, later], (1, 1)).await;
    lab.count().await;
    let newest = lab.message("$newest");
    lab.sync_with(vec![newest], (2, 1), Some("gap"), None).await;
    let room = lab.room();
    let rows = [server_row(&room, "$mention", None, None)];
    let verdicts = lab.book.server_rows(&lab.rules, &rows).await;
    assert_ne!(verdicts, [Read]);
    lab.read_here(Scope::All, "$later").await.taken();
    let verdicts = lab.book.server_rows(&lab.rules, &rows).await;
    assert_eq!(verdicts, [Read]);
}

/// A receipt that came after the record, on an event the device does not
/// hold, is not placed against a record's row the device holds either: the
/// homeserver's row stays uncertain until it can be placed (sequence 2.2).
#[tokio::test]
async fn a_held_row_against_a_later_receipt_not_held_is_uncertain() {
    let mut lab = Lab::on_disk("future", owned_room_id!("!future:example.org")).await;
    let a = lab.mention("$a");
    lab.sync(vec![a], (1, 1)).await;
    assert_eq!(ids(&lab.count().await), ["$a"]);
    assert!(lab.keep().await);
    // A receipt on an event that has not reached the device.
    let receipt = lab.receipt("$later", None);
    lab.sync_with(vec![], (1, 1), None, Some(receipt)).await;
    lab.restart().await;
    let room = lab.room();
    let restored = lab.book.published(&lab.room_id).unwrap();
    let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
    let evidence = lab
        .book
        .evidence(&room, &rows, restored.frontier.as_deref())
        .await;
    assert_eq!(evidence, [super::Evidence::Uncertain]);
    let verdicts = lab
        .book
        .server_rows(&lab.rules, &[server_row(&room, "$a", None, None)])
        .await;
    assert_eq!(verdicts, [super::Evidence::Uncertain]);
}

/// A message the homeserver's list has redacted, marked so or only
/// stripped, is redacted for the device too: its copy is never shown, by
/// the list's own rows or the device's (sequence 2.1).
#[tokio::test]
async fn a_message_the_list_has_redacted_is_never_shown_from_the_device() {
    let mut lab = Lab::new().await;
    let a = lab.mention("$a");
    lab.sync(vec![a], (1, 1)).await;
    let counting = lab.count().await;
    let room = lab.room();
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    let rows: Vec<&unread::Counted> = counting.entries.iter().collect();
    assert!(lab.book.rows(&room, &cache, &rows, None).await[0].is_some());
    let stripped = json!({
        "type": "m.room.message", "event_id": "$a", "sender": FRIEND,
        "origin_server_ts": 1, "content": {},
    });
    let marked = json!({
        "type": "m.room.message", "event_id": "$a", "sender": FRIEND,
        "origin_server_ts": 1, "content": {},
        "unsigned": { "redacted_because": { "type": "m.room.redaction" } },
    });
    let plain = json!({
        "type": "m.room.message", "event_id": "$a", "sender": FRIEND,
        "origin_server_ts": 1, "content": { "msgtype": "m.text", "body": "hi" },
    });
    assert!(unread::listed_redacted(&stripped) && unread::listed_redacted(&marked));
    assert!(!unread::listed_redacted(&plain));
    // The page's stripped copy never gives way to the device's.
    assert_eq!(
        unread::listed_reads(&cache, id("$a"), false, &timeline_event(stripped), 1).await,
        None
    );
    // What the list does with it: read here too.
    lab.book.remember_read(&lab.room_id, &id("$a"));
    assert!(lab.book.rows(&room, &cache, &rows, None).await[0].is_none());
}

/// An unread row made by an edit that names the account shows only as the
/// latest edit the device holds: a later edit stored after the record,
/// with the message held or never received, keeps it from showing
/// (sequence 2.3).
#[tokio::test]
async fn a_restored_edit_row_shows_only_as_the_latest_edit() {
    for (case, held) in [("held", true), ("missing", false)] {
        let room_id = OwnedRoomId::try_from(format!("!intro-{case}:example.org")).unwrap();
        let mut lab = Lab::on_disk(&format!("intro-{case}"), room_id).await;
        if held {
            let a = lab.message("$a");
            let receipt = lab.receipt("$a", None);
            lab.sync_with(vec![a], (0, 0), None, Some(receipt)).await;
        }
        let e1 = lab.edit_from(FRIEND, "$e1", "$a", true);
        lab.sync(vec![e1], (1, 1)).await;
        let counting = lab.count().await;
        assert_eq!(counting.entries.len(), 1, "{case}");
        assert!(counting.entries[0].edit.is_some(), "{case}");
        assert!(lab.keep().await);
        let e2 = lab.edit_saying("$e2", "$a", "said otherwise");
        lab.sync(vec![e2], (1, 1)).await;
        lab.restart().await;
        lab.apply_nothing().await;
        let room = lab.room();
        let restored = lab.book.published(&lab.room_id).unwrap();
        let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
        let rows: Vec<&unread::Counted> = restored.entries.iter().collect();
        let shown = lab
            .book
            .rows(&room, &cache, &rows, restored.frontier.as_deref())
            .await;
        assert!(shown[0].is_none(), "{case}: shown as the first edit");
    }
}

/// Where no records are kept (a browser without Web Locks), a restart
/// shows what the stores count at once, as before records, and that count
/// is provisional until a sync of this run is in (section 3).
#[tokio::test]
async fn without_records_a_restart_counts_from_the_stores_provisionally() {
    let mut lab = Lab::on_disk("unfenced", owned_room_id!("!unfenced:example.org")).await;
    let events: Vec<Value> = (0..3).map(|i| lab.message(&format!("$m{i}"))).collect();
    lab.sync(events, (3, 0)).await;
    lab.count().await;
    lab.restart_without_records().await;
    let room = lab.room();
    let shown = lab.book.shown(&room, &lab.rules).await;
    assert!(shown.provisional);
    assert_ne!(
        shown.counts,
        Counts::default(),
        "the SDK's counts, as before"
    );
    let counting = lab.count().await;
    assert_eq!(counting.counts, counts(3, 0));
    assert!(counting.provisional);
    assert!(super::as_unread(&lab.rules, &room, &counting).provisional);
    lab.sync(vec![], (3, 0)).await;
    let counting = lab.count().await;
    assert_eq!(counting.counts, counts(3, 0));
    assert!(!counting.provisional);
}

/// Waits until `check` gives something, for at most ten seconds.
async fn eventually<T, F: Future<Output = Option<T>>>(mut check: impl FnMut() -> F) -> T {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        if let Some(found) = check().await {
            return found;
        }
        assert!(tokio::time::Instant::now() < deadline, "never came");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The event of `json`, as a push or the sync hands it over.
fn timeline_event(json: Value) -> matrix_sdk::deserialized_responses::TimelineEvent {
    matrix_sdk::deserialized_responses::TimelineEvent::from_plaintext(
        matrix_sdk::ruma::serde::Raw::from_json_string(json.to_string()).unwrap(),
    )
}

/// A notification is read when a receipt names its event or a later one
/// the device holds, or the account wrote after it; a receipt before it
/// leaves it unread. The order of the events decides, never their times.
#[tokio::test]
async fn a_notification_is_placed_against_the_receipts_by_the_order_of_events() {
    let mut lab = Lab::new().await;
    let me = lab.me();
    let a = lab.message("$a");
    let b = lab.message("$b");
    // Sent from a homeserver whose clock is far ahead.
    let ahead = lab.event_at(
        FRIEND,
        "$ahead",
        lab.ts + 600_000,
        json!({ "body": "ahead" }),
    );
    lab.sync_with(
        vec![a.clone(), b.clone(), ahead.clone()],
        (3, 0),
        None,
        None,
    )
    .await;
    let room = lab.room();
    for event in [&a, &b, &ahead] {
        assert!(!super::notification_was_read(&room, &timeline_event(event.clone()), None).await);
    }
    // Read through `b` elsewhere: `a` and `b` are read, the later one not,
    // whatever its time says.
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![], (1, 0), None, Some(receipt)).await;
    assert!(super::notification_was_read(&room, &timeline_event(a.clone()), None).await);
    assert!(super::notification_was_read(&room, &timeline_event(b.clone()), None).await);
    assert!(!super::notification_was_read(&room, &timeline_event(ahead.clone()), None).await);
    assert!(!super::held_notification_was_read(&room, &timeline_event(ahead.clone())).await);
    // From a homeserver whose clock is behind, after the read: unread.
    let behind = lab.event_at(FRIEND, "$behind", 10, json!({ "body": "behind" }));
    lab.sync(vec![behind.clone()], (2, 0)).await;
    assert!(!super::notification_was_read(&room, &timeline_event(behind.clone()), None).await);
    // The account writes after it: read.
    let mine = lab.message_from(&me, "$mine", json!({ "body": "on it" }));
    lab.sync(vec![mine], (0, 0)).await;
    assert!(super::notification_was_read(&room, &timeline_event(behind), None).await);
    assert!(super::notification_was_read(&room, &timeline_event(ahead), None).await);
}

/// A banner is for no message read here, from the moment it is read: the
/// receipt comes back later, and the count, which drops at once, does not
/// change then. A read of one thread leaves the others and the room alone,
/// and one the homeserver refuses is taken back.
#[tokio::test]
async fn a_banner_goes_with_a_read_made_here_before_its_receipt_is_back() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let asked = lab.reply("$asked", "$root");
    let again = lab.reply("$again", "$root");
    let late = lab.reply("$late", "$root");
    let main = lab.message("$main");
    let all = [&asked, &again, &late, &main].map(|event| timeline_event(event.clone()));
    lab.sync(vec![root, asked, again, late, main], (0, 0)).await;
    lab.count().await;
    let room = lab.room();
    let read = async |lab: &Lab| {
        let mut read = Vec::new();
        for event in &all {
            let links = Links::of_event(event);
            let id = event.event_id().unwrap();
            read.push(lab.book.banner_was_read(&room, id, Some(&links), 0).await);
        }
        read
    };
    assert_eq!(read(&lab).await, [false; 4]);
    let here = lab.read_here(Scope::Thread(event("$root")), "$again").await;
    assert_eq!(read(&lab).await, [true, true, false, false]);
    drop(here);
    assert_eq!(read(&lab).await, [false; 4], "taken back");
    let here = lab.read_here(Scope::Main, "$main").await;
    assert_eq!(read(&lab).await, [false, false, false, true]);
    here.taken();
    assert_eq!(read(&lab).await, [false, false, false, true]);
}

/// A pushed event the device does not hold is placed by the homeserver's
/// order of the events after it: read where a receipt names one of them,
/// unread where none does, its time notwithstanding.
#[tokio::test]
async fn a_notification_not_held_is_placed_by_the_homeserver_s_order() {
    use matrix_sdk::test_utils::wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };
    let mut lab = Lab::new().await;
    // Pushed long ago by the clock of a homeserver that runs ahead, read
    // since through `$later`; then a gap, and only `$latest` is held.
    let old = lab.event_at(FRIEND, "$old", lab.ts + 900_000, json!({ "body": "old" }));
    let later = lab.message("$later");
    let latest = lab.message("$latest");
    // Pushed after the read, from a homeserver whose clock is behind.
    let new = lab.event_at(FRIEND, "$new", 10, json!({ "body": "new" }));
    let receipt = lab.receipt("$later", None);
    lab.sync_with(vec![latest.clone()], (1, 0), Some("gap"), Some(receipt))
        .await;
    let context = |event: &Value, after: Vec<Value>| {
        json!({
            "event": event,
            "events_before": [],
            "events_after": after,
            "state": [],
            "start": "s",
            "end": "e",
        })
    };
    Mock::given(method("GET"))
        .and(path_regex(r"/context/(%24|\$)old"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_body_json(context(&old, vec![later.clone(), latest.clone()])),
        )
        .mount(lab.server.server())
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/context/(%24|\$)new"))
        .respond_with(ResponseTemplate::new(200).set_body_json(context(&new, vec![])))
        .mount(lab.server.server())
        .await;
    let room = lab.room();
    assert!(super::notification_was_read(&room, &timeline_event(old.clone()), None).await);
    assert!(!super::notification_was_read(&room, &timeline_event(new.clone()), None).await);
    // Not held, nothing asks the homeserver for a live event.
    assert!(!super::held_notification_was_read(&room, &timeline_event(old)).await);
}

/// A receipt for the room as a whole reads nothing new on a message when
/// every reply of someone else's in a thread before it is read already, by
/// the thread's own receipt or by an answer of the account's; replies after
/// it do not matter. What the events held do not reach is not known.
#[tokio::test]
async fn a_room_receipt_reads_nothing_new_only_with_every_thread_read() {
    let mut lab = Lab::new().await;
    let root = lab.message("$root");
    let first = lab.message("$first");
    lab.sync(vec![root, first], (0, 0)).await;
    let reads_nothing_new = async |lab: &Lab, at: &str| {
        super::room_receipt_reads_nothing_new(&lab.room(), &id(at)).await
    };
    // Down to the account's join, nothing in a thread.
    assert!(reads_nothing_new(&lab, "$first").await);
    let reply = lab.reply("$reply", "$root");
    let main = lab.message("$main");
    lab.sync(vec![reply, main], (0, 0)).await;
    // An unread reply before the message: the room's receipt would read it.
    assert!(!reads_nothing_new(&lab, "$main").await);
    // Before the reply, it is not read with the message.
    assert!(reads_nothing_new(&lab, "$first").await);
    // Not held: not known.
    assert!(!reads_nothing_new(&lab, "$elsewhere").await);
    // The thread read by its own receipt.
    let thread_receipt = lab.receipt("$reply", Some("$root"));
    lab.sync_with(vec![], (0, 0), None, Some(thread_receipt))
        .await;
    assert!(reads_nothing_new(&lab, "$main").await);
    // A newer reply, after the message, changes nothing for it.
    let later = lab.reply("$later", "$root");
    let last = lab.message("$last");
    lab.sync(vec![later, last], (0, 0)).await;
    assert!(reads_nothing_new(&lab, "$main").await);
    assert!(!reads_nothing_new(&lab, "$last").await);
    // A receipt of the room as a whole after the reply reads it.
    let room_receipt = lab.receipt("$last", None);
    lab.sync_with(vec![], (0, 0), None, Some(room_receipt))
        .await;
    assert!(reads_nothing_new(&lab, "$last").await);
}

/// Without the account's join held, the history before what the syncs
/// brought is not known: a room's receipt could read a reply there.
#[tokio::test]
async fn a_room_receipt_reads_what_is_not_held() {
    let mut lab = Lab::with_join(false).await;
    let main = lab.message("$main");
    lab.sync(vec![main], (0, 0)).await;
    assert!(!super::room_receipt_reads_nothing_new(&lab.room(), &id("$main")).await);
}

/// A sync skipped a part of a room that is shown: a reply may be in what is
/// missing, though the events held before it reach the account's join. A
/// receipt for the room after it, or the thread's reads, do not change that;
/// a receipt for the room as a whole does.
#[tokio::test]
async fn a_room_receipt_reads_what_a_hole_may_hide() {
    let mut lab = Lab::new().await;
    let old = lab.message("$old");
    lab.sync(vec![old], (0, 0)).await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let _hold = cache.hold().await.unwrap();
    let new = lab.message("$new");
    lab.sync_with(vec![new], (0, 0), Some("hole"), None).await;
    let reads_nothing_new = async |lab: &Lab, at: &str| {
        super::room_receipt_reads_nothing_new(&lab.room(), &id(at)).await
    };
    assert!(!reads_nothing_new(&lab, "$new").await);
    // Before the hole nothing is missing.
    assert!(reads_nothing_new(&lab, "$old").await);
    let receipt = lab.receipt("$new", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    assert!(reads_nothing_new(&lab, "$new").await);
}

/// A cache the stopped sync left behind holds the pushed event, but the
/// receipt names a later event it does not hold: the homeserver places it,
/// page by page past the first, up to the room's newest.
#[tokio::test]
async fn a_receipt_past_what_the_device_holds_is_placed_page_by_page() {
    use matrix_sdk::test_utils::wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex, query_param},
    };
    let mut lab = Lab::new().await;
    let held = lab.message("$held");
    let lonely = lab.message("$lonely");
    lab.sync(vec![held.clone(), lonely.clone()], (2, 0)).await;
    // Read elsewhere far past what the device holds.
    let far = lab.message("$far");
    let receipt = lab.receipt("$far", None);
    lab.sync_with(vec![], (2, 0), None, Some(receipt)).await;
    let filler: Vec<Value> = (0..3)
        .map(|i| lab.message(&format!("$filler{i}")))
        .collect();
    let context = |event: &Value, after: Vec<Value>| {
        json!({
            "event": event,
            "events_before": [],
            "events_after": after,
            "state": [],
            "start": "s",
            "end": "page1",
        })
    };
    Mock::given(method("GET"))
        .and(path_regex(r"/context/(%24|\$)held"))
        .respond_with(ResponseTemplate::new(200).set_body_json(context(&held, filler.clone())))
        .mount(lab.server.server())
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/context/(%24|\$)lonely"))
        .respond_with(ResponseTemplate::new(200).set_body_json(context(&lonely, vec![])))
        .mount(lab.server.server())
        .await;
    // Past the first page: the read message, then the room's end.
    Mock::given(method("GET"))
        .and(path_regex(r"/messages$"))
        .and(query_param("from", "page1"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "start": "page1", "end": "page2", "chunk": [far],
        })))
        .mount(lab.server.server())
        .await;
    Mock::given(method("GET"))
        .and(path_regex(r"/messages$"))
        .and(query_param("from", "page2"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "start": "page2", "chunk": [],
        })))
        .mount(lab.server.server())
        .await;
    let room = lab.room();
    assert!(super::notification_was_read(&room, &timeline_event(held), None).await);
    // The live path asks nothing: it cannot tell, and tells.
    assert!(!super::held_notification_was_read(&room, &timeline_event(lonely.clone())).await);
    // Its context runs out at the same page: the read is there too.
    assert!(super::notification_was_read(&room, &timeline_event(lonely), None).await);
}

/// What the device holds says nothing of a pushed event it does not hold:
/// all of it may be older, the account's own join included.
#[tokio::test]
async fn what_the_device_holds_never_reads_an_event_it_does_not_hold() {
    use matrix_sdk::test_utils::wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path_regex},
    };
    let mut lab = Lab::new().await;
    let unseen = lab.message("$unseen");
    Mock::given(method("GET"))
        .and(path_regex(r"/context/(%24|\$)unseen"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "event": unseen,
            "events_before": [],
            "events_after": [],
            "state": [],
            "start": "s",
        })))
        .mount(lab.server.server())
        .await;
    let room = lab.room();
    assert!(!super::notification_was_read(&room, &timeline_event(unseen), None).await);
}

/// Placing a pushed event against the receipts: no answer from the
/// homeserver is not known (asked again later), never unread. Pages that run
/// out leave it to the homeserver's record of what it notified, which says
/// per event whether it was read; without it the message is told, whatever
/// the room counts: a homeserver that does not count gives zero.
#[tokio::test]
async fn a_placement_without_an_answer_is_not_known_and_a_long_one_asks_the_record() {
    use matrix_sdk::test_utils::wiremock::{
        Mock, ResponseTemplate,
        matchers::{method, path, path_regex},
    };
    let mut lab = Lab::new().await;
    let down = lab.message("$down");
    let long = lab.message("$long");
    let unread_long = lab.message("$unreadlong");
    let filler = lab.message("$filler");
    Mock::given(method("GET"))
        .and(path_regex(r"/context/(%24|\$)down"))
        .respond_with(ResponseTemplate::new(502).set_body_json(json!({ "errcode": "M_UNKNOWN" })))
        .mount(lab.server.server())
        .await;
    for event in [&long, &unread_long] {
        let id = event["event_id"]
            .as_str()
            .unwrap()
            .trim_start_matches('$')
            .to_owned();
        Mock::given(method("GET"))
            .and(path_regex(format!(r"/context/(%24|\$){id}$")))
            .respond_with(ResponseTemplate::new(200).set_body_json(json!({
                "event": event, "events_before": [], "events_after": [], "state": [],
                "start": "s", "end": "more",
            })))
            .mount(lab.server.server())
            .await;
    }
    // Pages without end.
    Mock::given(method("GET"))
        .and(path_regex(r"/messages$"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "start": "more", "end": "more", "chunk": [filler],
        })))
        .mount(lab.server.server())
        .await;
    let room = lab.room();
    let judged = async |event: &Value| {
        super::notification_judged(&room, &timeline_event(event.clone()), Some(&room)).await
    };
    assert_eq!(judged(&down).await, super::Judged::Unknown);
    // Nothing is known during the pause after a page that was not answered,
    // which is as long as that page ran.
    let me = lab.user_id();
    Walk::of_history(&me, &lab.room_id).await.finish();
    // No record: told, whatever the room counts.
    for count in [(1, 0), (0, 0)] {
        lab.sync(vec![], count).await;
        assert_eq!(judged(&long).await, super::Judged::Unread);
    }
    // A record that does not answer now may say so later.
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(502).set_body_json(json!({ "errcode": "M_UNKNOWN" })))
        .up_to_n_times(1)
        .mount(lab.server.server())
        .await;
    assert_eq!(judged(&long).await, super::Judged::Unknown);
    Walk::of_record(&me).await.finish();
    let record = |event: &Value, read: bool| {
        json!({
            "actions": ["notify"], "event": event, "read": read,
            "room_id": lab.room_id, "ts": 1,
        })
    };
    Mock::given(method("GET"))
        .and(path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "notifications": [record(&unread_long, false), record(&long, true)],
        })))
        .mount(lab.server.server())
        .await;
    assert_eq!(judged(&long).await, super::Judged::Read);
    assert_eq!(judged(&unread_long).await, super::Judged::Unread);
}

/// A count takes in the room's last notification told before it, under the
/// same syncs, and the room's unread state says it: read there, every
/// notification up to it is read. One told after is not taken in.
#[tokio::test]
async fn a_count_takes_in_the_notifications_told_before_it() {
    let mut lab = Lab::new().await;
    let message = lab.message("$m");
    lab.sync(vec![message], (1, 0)).await;
    assert_eq!(lab.count().await.told, 0);
    let first = lab.book.stamp(&lab.room_id);
    let other = lab
        .book
        .stamp(owned_room_id!("!other:example.org").as_ref());
    assert!(other > first);
    let counting = lab.count().await;
    assert_eq!(counting.told, first, "another room's is not this room's");
    assert_eq!(
        super::as_unread(&lab.rules, &lab.room(), &counting).told,
        Some(first)
    );
    let later = lab.book.stamp(&lab.room_id);
    assert!(later > other);
    assert_eq!(counting.told, first);
    assert_eq!(lab.count().await.told, later);
}

/// A room marked unread that the user read before a close, with a homeserver
/// that did not take it: its row shows no mark from the start on, also before
/// the room's record is read and before the room is counted.
#[tokio::test]
async fn a_mark_cleared_before_a_close_does_not_show_before_the_room_is_counted() {
    let mut lab = Lab::on_disk("cleared", owned_room_id!("!cleared:example.org")).await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    lab.sync_with(vec![], (0, 0), None, Some(lab.receipt("$one", None)))
        .await;
    lab.marked(&[true]).await;
    lab.restart_unrestored().await;
    let room = lab.room();
    assert!(room.is_marked_unread());
    let shown = async |lab: &Lab| {
        let counting = lab.book.shown(&lab.room(), &lab.rules).await;
        let unread = super::as_unread(&lab.rules, &lab.room(), &counting);
        assert_eq!(unread.dot, unread.marked_unread);
        (unread.marked_unread, unread.provisional)
    };
    assert_eq!(shown(&lab).await, (true, true), "as the homeserver has it");

    // Taken up from the acts kept, which the lists hear of.
    let mut changes = lab.book.changes();
    let clear = lab.book.mark_here(&room, false).unwrap();
    assert_eq!(changes.try_recv().as_ref(), Ok(&lab.room_id));
    assert_eq!(shown(&lab).await, (false, true), "no record read");
    // There is none of this room, and without a connection it stays so.
    lab.book.restore(&lab.client, &lab.rules).await;
    assert!(lab.book.published(&lab.room_id).is_none());
    assert_eq!(shown(&lab).await, (false, true), "no record, not connected");

    // A sync came, and the next one is being taken in.
    lab.sync(vec![], (0, 0)).await;
    assert_eq!(shown(&lab).await, (false, true), "not counted");
    let held = lab.client.applying_sync().await;
    assert_eq!(shown(&lab).await, (false, true), "a sync is taken in");
    held.commit();

    lab.count().await;
    assert!(!shown(&lab).await.0, "counted");
    drop(clear);
    assert!(shown(&lab).await.0, "refused");
}

/// The user's unread mark shows as they set or clear it, with the homeserver
/// still to answer, and goes by the homeserver's word once that is in.
#[tokio::test]
async fn an_unread_mark_shows_at_once_and_goes_back_only_if_refused() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    lab.sync_with(vec![], (0, 0), None, Some(lab.receipt("$one", None)))
        .await;
    let shown = async |lab: &Lab| {
        let counting = lab.count().await;
        super::as_unread(&lab.rules, &lab.room(), &counting).marked_unread
    };
    assert!(!shown(&lab).await);

    // Refused, either way: as it was.
    let set = lab.book.mark_here(&lab.room(), true).unwrap();
    assert!(shown(&lab).await);
    assert!(lab.book.mark_here(&lab.room(), true).is_none());
    drop(set);
    assert!(!shown(&lab).await);
    lab.marked(&[true]).await;
    assert!(shown(&lab).await);
    let clear = lab.book.mark_here(&lab.room(), false).unwrap();
    assert!(!shown(&lab).await);
    drop(clear);
    assert!(shown(&lab).await);

    // Taken: it stands until its sync, and then another device's shows.
    let clear = lab.book.mark_here(&lab.room(), false).unwrap();
    clear.taken();
    assert!(!shown(&lab).await);
    lab.sync(vec![], (0, 0)).await;
    assert!(!shown(&lab).await);
    lab.marked(&[false]).await;
    assert!(!shown(&lab).await);
    lab.marked(&[true]).await;
    assert!(shown(&lab).await);

    // Its sync came before the answer, and another device's after it.
    let clear = lab.book.mark_here(&lab.room(), false).unwrap();
    lab.marked(&[false]).await;
    lab.marked(&[true]).await;
    clear.taken();
    assert!(shown(&lab).await);

    // One that undid another before that came back: the first one's sync
    // changes nothing.
    lab.marked(&[false]).await;
    lab.book.mark_here(&lab.room(), true).unwrap().taken();
    assert!(lab.book.may_be_marked(&lab.room()));
    assert!(shown(&lab).await);
    lab.book.mark_here(&lab.room(), false).unwrap().taken();
    assert!(!shown(&lab).await);
    lab.marked(&[true]).await;
    assert!(!shown(&lab).await);
    lab.marked(&[false]).await;
    assert!(!shown(&lab).await);
    assert!(!lab.book.may_be_marked(&lab.room()));
    lab.marked(&[true]).await;
    assert!(shown(&lab).await);
}

/// The mark changes just as the room's record is restored, or as a list takes
/// the room's state: the clearing kept from the run before is given up, by a
/// new mark the homeserver takes at once or by its refusal. The room shows
/// marked, not as it was before.
#[tokio::test]
async fn a_mark_that_changes_as_the_room_is_shown_is_not_taken_back() {
    for again in [true, false] {
        for restored in [true, false] {
            let name = format!("mark-{again}-{restored}");
            let mut lab = Lab::on_disk(&name, owned_room_id!("!mark:example.org")).await;
            let one = lab.message("$one");
            lab.sync(vec![one], (0, 0)).await;
            lab.marked(&[true]).await;
            lab.count().await;
            assert!(lab.keep().await);
            lab.restart_unrestored().await;

            let clearing = lab.book.cleared_before(&lab.room());
            let (book, room) = (lab.book.clone(), lab.room());
            let change: Box<dyn FnOnce() + Send> = Box::new(move || {
                if again {
                    book.mark_here(&room, true).unwrap().taken();
                }
                drop(clearing);
            });
            if restored {
                *lab.book.before_publishing.lock().unwrap() = Some(change);
                lab.book.restore(&lab.client, &lab.rules).await;
            } else {
                lab.book.restore(&lab.client, &lab.rules).await;
                *lab.book.before_marks.lock().unwrap() = Some(change);
            }
            assert!(lab.book.is_restored(&lab.room_id));
            let shown = lab.book.shown(&lab.room(), &lab.rules).await;
            let unread = super::as_unread(&lab.rules, &lab.room(), &shown);
            assert!(unread.marked_unread, "again {again}, restored {restored}");
        }
    }
}

/// The user reads the room as its record is restored, up to the first message
/// or the last, before the record is looked at or just before it shows, with
/// the homeserver taking the read, still to answer, or refusing it: the room
/// shows what is left unread, and not what the record has.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_as_the_record_is_restored_is_not_taken_back() {
    #[derive(Clone, Copy, Debug)]
    enum Answer {
        Taken,
        None,
        Refused,
    }
    for (upto, left) in [("$one", 1), ("$two", 0)] {
        for before in [true, false] {
            for answer in [Answer::Taken, Answer::None, Answer::Refused] {
                let name = format!("read-{left}-{before}-{answer:?}");
                let mut lab = Lab::on_disk(&name, owned_room_id!("!read:example.org")).await;
                let messages = vec![lab.message("$one"), lab.message("$two")];
                lab.sync(messages, (2, 0)).await;
                assert_eq!(lab.count().await.counts, counts(2, 0));
                assert!(lab.keep().await);
                lab.restart_unrestored().await;

                let read = {
                    let (book, room) = (lab.book.clone(), lab.room());
                    async move { book.read_here(&room, Scope::Main, &event(upto), None).await }
                };
                let (sent, on_its_way) = std::sync::mpsc::channel();
                let answered = move |read: ReadHere| match answer {
                    Answer::Taken => read.taken(),
                    Answer::None => sent.send(read).unwrap(),
                    Answer::Refused => drop(read),
                };
                let change: Box<dyn FnOnce() + Send> = if before {
                    let read = read.await;
                    match answer {
                        // Refused only once the room was counted with it.
                        Answer::Refused => Box::new(move || answered(read)),
                        _ => {
                            answered(read);
                            Box::new(|| {})
                        }
                    }
                } else {
                    let here = tokio::runtime::Handle::current();
                    Box::new(move || {
                        tokio::task::block_in_place(|| answered(here.block_on(read)));
                    })
                };
                *lab.book.before_publishing.lock().unwrap() = Some(change);
                lab.book.restore(&lab.client, &lab.rules).await;
                assert!(lab.book.is_restored(&lab.room_id));
                let left = match answer {
                    Answer::Refused => 2,
                    _ => left,
                };
                let shown = lab.book.published(&lab.room_id).unwrap();
                assert_eq!(shown.counts, counts(left, 0), "{name}");
                drop(on_its_way);
            }
        }
    }
}

/// Of three reads the second was refused before; the first is refused just
/// before the record shows, and the third still stands: the room shows what
/// that one leaves.
#[tokio::test]
async fn an_older_read_refused_after_a_newer_one_is_taken_back() {
    let mut lab = Lab::on_disk("refused", owned_room_id!("!refused:example.org")).await;
    let messages = vec![lab.message("$one"), lab.message("$two")];
    lab.sync(messages, (2, 0)).await;
    lab.count().await;
    assert!(lab.keep().await);
    lab.restart_unrestored().await;
    let first = lab.read_here(Scope::Main, "$two").await;
    drop(lab.read_here(Scope::Main, "$two").await);
    let _third = lab.read_here(Scope::Main, "$one").await;
    *lab.book.before_publishing.lock().unwrap() = Some(Box::new(move || drop(first)));
    lab.book.restore(&lab.client, &lab.rules).await;
    let shown = lab.book.published(&lab.room_id).unwrap();
    assert_eq!(ids(&shown), ["$two"]);
}

/// A room not counted yet, and with no record, that the user reads: a list
/// shows it read once the homeserver has taken the read as well, until its
/// receipt or something newer comes.
#[tokio::test]
async fn a_read_taken_before_the_room_is_counted_shows() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    let shown = async |lab: &Lab| {
        assert!(lab.book.published(&lab.room_id).is_none());
        lab.book
            .shown(&lab.room(), &lab.rules)
            .await
            .counts
            .messages
    };
    assert_eq!(shown(&lab).await, 1);
    let read = lab.read_here(Scope::Main, "$one").await;
    assert_eq!(shown(&lab).await, 0, "on its way");
    read.taken();
    assert_eq!(shown(&lab).await, 0, "taken");
    let two = lab.message("$two");
    lab.sync(vec![two], (2, 0)).await;
    assert!(shown(&lab).await > 0, "a new message");

    // The receipt and a new message in one sync: as many unread as before.
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (1, 0)).await;
    lab.read_here(Scope::Main, "$one").await.taken();
    assert_eq!(shown(&lab).await, 0);
    let (two, receipt) = (lab.message("$two"), lab.receipt("$one", None));
    lab.sync_with(vec![two], (1, 0), None, Some(receipt)).await;
    assert_eq!(shown(&lab).await, 1, "its receipt and a new message");
}

/// The user marks a room unread again while the clearing of the mark before is
/// still on its way: the new mark shows, in whichever order the homeserver
/// takes it, its sync comes and that clearing is given up.
#[tokio::test]
async fn a_mark_set_again_outlasts_a_clearing_on_its_way() {
    const ORDERS: [[&str; 3]; 6] = [
        ["taken", "sync", "given up"],
        ["taken", "given up", "sync"],
        ["sync", "taken", "given up"],
        ["sync", "given up", "taken"],
        ["given up", "taken", "sync"],
        ["given up", "sync", "taken"],
    ];
    // Whether the room's info has the mark that is cleared.
    for known in [true, false] {
        for order in ORDERS {
            let mut lab = Lab::new().await;
            let one = lab.message("$one");
            lab.sync(vec![one], (0, 0)).await;
            lab.count().await;
            let shown = |lab: &Lab| {
                let counting = lab.book.published(&lab.room_id).expect("counted");
                super::as_unread(&lab.rules, &lab.room(), &counting).marked_unread
            };
            if known {
                lab.marked(&[true]).await;
            }
            let mut clearing = Some(lab.book.cleared_before(&lab.room()));
            assert!(!shown(&lab));
            let mut set = lab.book.mark_here(&lab.room(), true);
            assert!(shown(&lab));
            for step in order {
                match step {
                    "taken" => set.take().unwrap().taken(),
                    "sync" => lab.marked(&[true]).await,
                    // Which counts as done.
                    _ => clearing.take().unwrap().taken(),
                }
                lab.count().await;
                assert!(shown(&lab), "{order:?}, {known}: gone at {step}");
            }
            // Nothing is left that would hide another device's word.
            lab.marked(&[false]).await;
            lab.count().await;
            assert!(!shown(&lab), "{order:?}, {known}");
        }
    }
}

/// A mark the homeserver took and whose sync is still to come stays as it
/// shows when syncs were missed on the way here, and Mark as Read clears it
/// at once (it showed marked while the read found nothing to clear, and the
/// room stayed marked on the homeserver).
#[tokio::test]
async fn a_mark_waiting_for_its_sync_outlasts_missed_syncs() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    lab.sync_with(vec![], (0, 0), None, Some(lab.receipt("$one", None)))
        .await;
    let published = |lab: &Lab| {
        let counting = lab.book.published(&lab.room_id).expect("counted");
        super::as_unread(&lab.rules, &lab.room(), &counting).marked_unread
    };
    lab.count().await;
    assert!(!published(&lab));

    // Taken, and its sync not here yet when syncs are missed.
    lab.book.mark_here(&lab.room(), true).unwrap().taken();
    assert!(published(&lab));
    let flag = |lab: &Lab| {
        let room = lab.room();
        move |_: &matrix_sdk::ruma::RoomId| Some(room.is_marked_unread())
    };
    lab.book.marks.missed(flag(&lab));
    lab.count().await;
    assert!(published(&lab), "the mark still shows");
    assert!(lab.book.may_be_marked(&lab.room()));

    // The user reads: the mark goes at once.
    let clear = lab.book.mark_here(&lab.room(), false);
    assert!(clear.is_some(), "Mark as Read found no mark to clear");
    assert!(!published(&lab));
    clear.unwrap().taken();
    assert!(!published(&lab));

    // Its sync came and was missed here: the room's info has it, and the
    // mark no longer waits for it.
    lab.marked(&[true]).await;
    lab.marked(&[false]).await;
    lab.book.mark_here(&lab.room(), true).unwrap().taken();
    lab.apply(json!({ "account_data": { "events": [
        { "type": "m.marked_unread", "content": { "unread": true } }
    ] } }))
    .await;
    lab.book.marks.missed(flag(&lab));
    assert_eq!(lab.book.marks.of(&lab.room_id), None);
    lab.count().await;
    assert!(published(&lab));
}

/// The user's unread mark changes no count: it shows the moment it is set
/// or taken back, also while a count of the room is under way (one that
/// waited on a busy store kept it off the screen for over half a second),
/// and a count that read the marks before it does not take it back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unread_mark_does_not_wait_for_a_count() {
    let mut lab = Lab::new().await;
    let one = lab.message("$one");
    lab.sync(vec![one], (0, 0)).await;
    lab.sync_with(vec![], (0, 0), None, Some(lab.receipt("$one", None)))
        .await;
    lab.count().await;
    let published = |lab: &Lab| {
        let counting = lab.book.published(&lab.room_id).expect("published");
        super::as_unread(&lab.rules, &lab.room(), &counting).marked_unread
    };
    assert!(!published(&lab));

    // Set while a count holds the room.
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
    let held = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    let mark = lab.book.mark_here(&lab.room(), true).unwrap();
    assert!(published(&lab), "the mark waited for a count");
    hold.go.notify_one();
    held.await.unwrap();
    assert!(published(&lab));

    // Taken back, refused, while a count holds the room.
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    let (book, room, rules) = (lab.book.clone(), lab.room(), lab.rules.clone());
    let held = tokio::spawn(async move { book.count(&room, &rules).await });
    hold.reached.notified().await;
    drop(mark);
    assert!(!published(&lab), "the refusal waited for a count");
    hold.go.notify_one();
    held.await.unwrap();
    assert!(!published(&lab));

    // Set after a count read the marks, before it publishes.
    let (book, room) = (lab.book.clone(), lab.room());
    let late = Arc::new(std::sync::Mutex::new(None));
    let keep = late.clone();
    *lab.book.before_publishing.lock().unwrap() = Some(Box::new(move || {
        *keep.lock().unwrap() = book.mark_here(&room, true);
    }));
    lab.count().await;
    assert!(late.lock().unwrap().is_some());
    assert!(published(&lab), "a count took the mark back");
    late.lock().unwrap().take().unwrap().taken();
}

/// On a fresh sign-in the list of people blocked from mentioning comes with
/// the account's data of the first sync, which is taken in after its rooms.
/// Until the list is known, rooms count as if nobody were blocked: a
/// mention shows at once, in the room's first showing and in its count.
#[tokio::test]
async fn a_mention_shows_before_the_blocked_list_is_known() {
    let mut lab = Lab::new().await;
    let me = lab.me();
    let ping = lab.message_from(
        OTHER,
        "$ping",
        json!({ "msgtype": "m.text", "body": "ping", "m.mentions": { "user_ids": [me] } }),
    );
    lab.sync(vec![ping], (1, 1)).await;
    let unknown = Arc::new(Rules::new(UnreadRules::default()).with_blocked_known(false));
    let room = lab.room();
    let shown = lab.book.shown(&room, &unknown).await;
    assert_eq!(super::as_unread(&unknown, &room, &shown).mentions, 1);
    lab.rules = unknown.clone();
    let counted = lab.count().await;
    let unread = super::as_unread(&unknown, &room, &counted);
    assert_eq!((unread.mentions, unread.messages), (1, 1));
    assert!(!counted.provisional);

    // Known, with nobody blocked: the mention shows.
    lab.rules = Arc::new(unknown.with_blocked_mentions(Arc::default()));
    let counted = lab.count().await;
    assert_eq!(super::as_unread(&lab.rules, &room, &counted).mentions, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn blocked_mentions_recount_in_place_across_messages_edits_and_threads() {
    use dirac_protocol::notifications::{MessageLevel, RoomUnreadRule};
    use std::collections::BTreeSet;

    let mut lab = Lab::new().await;
    let base = lab.message_from(
        FRIEND,
        "$base",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    let root = lab.message_from(
        FRIEND,
        "$root",
        json!({ "msgtype": "m.text", "body": "thread root" }),
    );
    lab.sync(vec![base, root], (0, 0)).await;
    // Mark base and root read.
    lab.sync_with(vec![], (0, 0), None, Some(lab.receipt("$root", None)))
        .await;

    let me = lab.me();
    let f_mention = lab.message_from(
        FRIEND,
        "$f_mention",
        json!({ "msgtype": "m.text", "body": "hey", "m.mentions": { "user_ids": [me] } }),
    );
    let f_room = lab.message_from(
        FRIEND,
        "$f_room",
        json!({ "msgtype": "m.text", "body": "@room", "m.mentions": { "room": true } }),
    );
    let f_edit = lab.edit_from(FRIEND, "$f_edit", "$base", true);
    let f_thread = lab.reply_mention("$f_thread", "$root");
    let o_mention = lab.message_from(
        OTHER,
        "$o_mention",
        json!({ "msgtype": "m.text", "body": "ping", "m.mentions": { "user_ids": [me] } }),
    );
    lab.sync(vec![f_mention, f_room, f_edit, f_thread, o_mention], (0, 0))
        .await;

    let before = lab.count().await;
    let unread_before = super::as_unread(&lab.rules, &lab.room(), &before);
    assert_eq!(unread_before.mentions, 5);

    // Block FRIEND: only OTHER's mention remains; FRIEND's messages still
    // leave the room unread as ordinary messages.
    let blocked: Arc<BTreeSet<String>> = Arc::new([FRIEND.to_owned()].into());
    lab.rules = Arc::new(lab.rules.with_blocked_mentions(blocked.clone()));
    let after = lab.count().await;
    let unread_after = super::as_unread(&lab.rules, &lab.room(), &after);
    assert_eq!(unread_after.mentions, 1);
    assert_eq!(unread_after.notifications, 1);
    assert!(unread_after.dot);
    assert_ne!(unread_before.listed, unread_after.listed);

    // Under NotifySilent room level, FRIEND's 3 ordinary messages (f_mention,
    // f_room, f_thread) + OTHER's 1 mention = 4 notifications, but only 1 mention
    // (OTHER's), and FRIEND's edit adds nothing.
    let silent = UnreadRules {
        rooms: vec![RoomUnreadRule {
            room_id: lab.room_id.to_string(),
            level: Some(MessageLevel::NotifySilent),
            special: None,
            suppress_at_room: false,
            muted: false,
        }],
        ..UnreadRules::default()
    };
    lab.rules = Arc::new(Rules::new_with_blocked(silent, blocked));
    let silent_count = lab.count().await;
    let unread_silent = super::as_unread(&lab.rules, &lab.room(), &silent_count);
    assert_eq!(unread_silent.notifications, 4);
    assert_eq!(unread_silent.mentions, 1);

    // Unblock FRIEND: all 5 mentions come back immediately in place.
    lab.rules = Arc::new(Rules::new(UnreadRules::default()));
    let restored = lab.count().await;
    let unread_restored = super::as_unread(&lab.rules, &lab.room(), &restored);
    assert_eq!(unread_restored.mentions, 5);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn unloaded_mentions_use_notification_list_and_keep_badge_when_unsupported() {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    use std::collections::BTreeSet;

    // Server supporting /notifications?only=highlight (Synapse / Tuwunel).
    let mut lab = Lab::with_join(false).await;
    let newest = lab.message_from(
        OTHER,
        "$newest",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![newest], (3, 2)).await;

    let blocked: Arc<BTreeSet<String>> = Arc::new([FRIEND.to_owned()].into());
    lab.rules = Arc::new(lab.rules.with_blocked_mentions(blocked.clone()));

    // Before the first answer, the unexplained highlights show as the
    // homeserver counts them: nothing waits for it.
    let before = lab.count().await;
    assert_eq!(before.unknown.highlight, 2);
    assert_eq!(
        super::as_unread(&lab.rules, &lab.room(), &before).mentions,
        2
    );

    // Mock /notifications?only=highlight returning one from OTHER and one from FRIEND.
    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .and(matchers::query_param("only", "highlight"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "notifications": [
                {
                    "room_id": lab.room_id,
                    "read": false,
                    "ts": 900,
                    "actions": ["notify", { "set_tweak": "highlight" }],
                    "event": {
                        "type": "m.room.message",
                        "event_id": "$gap_other",
                        "sender": OTHER,
                        "origin_server_ts": 900,
                        "content": { "msgtype": "m.text", "body": "hi" }
                    }
                },
                {
                    "room_id": lab.room_id,
                    "read": false,
                    "ts": 800,
                    "actions": ["notify", { "set_tweak": "highlight" }],
                    "event": {
                        "type": "m.room.message",
                        "event_id": "$gap_friend",
                        "sender": FRIEND,
                        "origin_server_ts": 800,
                        "content": { "msgtype": "m.text", "body": "yo" }
                    }
                }
            ]
        })))
        .mount(lab.server.server())
        .await;

    lab.book.highlights.fetch_now(&lab.client).await;
    let after = lab.count().await;
    assert_eq!(after.unknown.highlight, 1, "FRIEND subtracted, OTHER kept");
    assert_eq!(after.unknown.total, 2, "ordinary message total preserved");
    let unread = super::as_unread(&lab.rules, &lab.room(), &after);
    assert_eq!(
        unread.mentions, 1,
        "floor did not hold up blocked highlight"
    );

    // Server without /notifications (Continuwuity 404): badge is kept.
    let mut lab404 = Lab::with_join(false).await;
    let newest = lab404.message_from(
        OTHER,
        "$newest404",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab404.sync(vec![newest], (2, 1)).await;
    lab404.rules = Arc::new(lab404.rules.with_blocked_mentions(blocked));

    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_UNRECOGNIZED",
            "error": "Unrecognized request"
        })))
        .mount(lab404.server.server())
        .await;

    lab404.book.highlights.fetch_now(&lab404.client).await;
    let kept = lab404.count().await;
    assert_eq!(kept.unknown.highlight, 1, "unsupported server keeps badge");
}

/// Unexplained highlights show while the list is looked up, and stay where
/// the homeserver has no list; the run of the lookups goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn highlights_show_where_the_homeserver_has_no_list() {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    use std::collections::BTreeSet;

    let mut lab = Lab::with_join(false).await;
    let newest = lab.message_from(
        OTHER,
        "$newest_held",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![newest], (2, 1)).await;
    let blocked: Arc<BTreeSet<String>> = Arc::new([FRIEND.to_owned()].into());
    lab.rules = Arc::new(lab.rules.with_blocked_mentions(blocked));

    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_UNRECOGNIZED",
            "error": "Unrecognized request"
        })))
        .mount(lab.server.server())
        .await;

    let shown = lab.count().await;
    assert_eq!(shown.unknown.highlight, 1, "shown meanwhile");
    assert!(!shown.provisional);

    // The ledger's run of the lookups never ends, not even where the
    // homeserver has no list: counting stops with it.
    let ran = tokio::time::timeout(
        Duration::from_millis(250),
        lab.book.highlights.run(&lab.client),
    );
    assert!(ran.await.is_err(), "the run of the lookups ended");
    assert_eq!(list_requests(&lab).await, 1);
    let again = tokio::time::timeout(
        Duration::from_millis(100),
        lab.book.highlights.run(&lab.client),
    );
    assert!(
        again.await.is_err(),
        "the run goes on with nothing to look up"
    );

    let shown = lab.count().await;
    assert_eq!(shown.unknown.highlight, 1, "unsupported server keeps badge");
}

// The fix round of blocked mentions' counting (review of 2026-12-17).

/// The homeserver's list of unread highlights of the lab's room, newest
/// first: `(event, sender, ts, highlight)`. A row that is no highlight is
/// what a homeserver that ignores `only=highlight` lists.
async fn list_highlights(lab: &Lab, rows: &[(&str, &str, u64, bool)]) {
    list_highlights_in(lab, rows, &[], 5).await;
}

/// The same, with the thread of each row named in `roots` (`(event,
/// root)`), answered before lists mounted at a lower `priority`.
async fn list_highlights_in(
    lab: &Lab,
    rows: &[(&str, &str, u64, bool)],
    roots: &[(&str, &str)],
    priority: u8,
) {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    let notifications: Vec<Value> = rows
        .iter()
        .map(|(id, sender, ts, highlight)| {
            let actions = if *highlight {
                json!(["notify", { "set_tweak": "highlight" }])
            } else {
                json!(["notify"])
            };
            let mut content = json!({ "msgtype": "m.text", "body": "hi" });
            if let Some((_, root)) = roots.iter().find(|(event, _)| event == id) {
                content["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": root });
            }
            json!({
                "room_id": lab.room_id,
                "read": false,
                "ts": ts,
                "actions": actions,
                "event": {
                    "type": "m.room.message",
                    "event_id": id,
                    "sender": sender,
                    "origin_server_ts": ts,
                    "content": content,
                }
            })
        })
        .collect();
    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(
            ResponseTemplate::new(200).set_body_json(json!({ "notifications": notifications })),
        )
        .with_priority(priority)
        .mount(lab.server.server())
        .await;
}

/// How many times the lab's homeserver was asked for its notification list.
async fn list_requests(lab: &Lab) -> usize {
    let requests = lab.server.server().received_requests().await.unwrap();
    requests
        .iter()
        .filter(|request| request.url.path().ends_with("/notifications"))
        .count()
}

fn blocking_friend(lab: &mut Lab) {
    let blocked: Arc<std::collections::BTreeSet<String>> = Arc::new([FRIEND.to_owned()].into());
    lab.rules = Arc::new(lab.rules.with_blocked_mentions(blocked));
}

fn mentions_shown(lab: &Lab, counting: &Counting) -> u32 {
    super::as_unread(&lab.rules, &lab.room(), counting).mentions
}

/// alpha.8's policy of a record, as alpha.8 had it.
fn alpha8_policy(rules: &Rules, room_id: &matrix_sdk::ruma::RoomId, name: Option<&str>) -> u64 {
    let inputs = serde_json::json!({
        "defaults": rules.rules.defaults,
        "specials": rules.rules.specials,
        "keywords": rules.rules.keywords,
        "keywordMatch": rules.rules.keyword_match,
        "room": rules.room(room_id.as_str()),
        "name": name,
    });
    let bytes = serde_json::to_vec(&inputs).unwrap_or_default();
    bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x0000_0100_0000_01b3)
    })
}

/// Finding 1: a record alpha.8 wrote, of someone who never blocked
/// anyone, is restored offline as it was, and the next record written is
/// the same as alpha.8 would write.
#[tokio::test]
async fn an_alpha8_record_is_restored_for_someone_who_never_blocked_anyone() {
    let mut lab = Lab::on_disk("alpha8", owned_room_id!("!alpha8:example.org")).await;
    let mut events: Vec<Value> = (0..6).map(|i| lab.message(&format!("$m{i}"))).collect();
    events.push(lab.mention("$p0"));
    events.push(lab.mention("$p1"));
    lab.sync(events, (8, 2)).await;
    assert_eq!(lab.count().await.counts, counts(8, 2));
    assert!(lab.keep().await);

    let key = format!("chat.dirac.unread.{}", lab.room_id);
    let store = lab.client.state_store();
    let bytes = store
        .get_custom_value(key.as_bytes())
        .await
        .unwrap()
        .expect("a record");
    let mut record: Value = serde_json::from_slice(&bytes).unwrap();
    let alpha8 = alpha8_policy(&lab.rules, &lab.room_id, None);
    assert_eq!(
        record["policy"],
        json!(alpha8),
        "written as alpha.8 wrote it"
    );
    assert_eq!(record["policy_unnamed"], json!(alpha8));
    // As alpha.8 left it on the device.
    record["policy"] = json!(alpha8);
    record["policy_unnamed"] = json!(alpha8);
    store
        .set_custom_value_no_read(key.as_bytes(), serde_json::to_vec(&record).unwrap())
        .await
        .unwrap();

    lab.restart().await;
    assert!(lab.book.is_restored(&lab.room_id));
    assert_eq!(
        lab.book.published(&lab.room_id).map(|c| c.counts),
        Some(counts(8, 2))
    );
    let shown = lab.book.shown(&lab.room(), &lab.rules).await;
    assert_eq!(shown.counts, counts(8, 2));
    assert!(lab.record().await.is_some(), "the record stays");
}

/// Rule of the fix round: someone who never blocked anyone never asks the
/// homeserver's notification list, and a highlight nothing held explains
/// shows as it did before.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn someone_who_never_blocked_anyone_never_asks_the_list() {
    let mut lab = Lab::with_join(false).await;
    let newest = lab.message_from(
        OTHER,
        "$plain",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![newest], (2, 1)).await;
    let counted = lab.count().await;
    assert_eq!(counted.unknown.highlight, 1);
    assert_eq!(mentions_shown(&lab, &counted), 1);
    assert!(lab.book.highlights.wanted().is_empty());
    let run = tokio::time::timeout(
        Duration::from_millis(120),
        lab.book.highlights.run(&lab.client),
    );
    assert!(run.await.is_err());
    assert_eq!(list_requests(&lab).await, 0);
}

/// Finding 5: a blocked person's mention held from before a gap is
/// already counted; the list, naming it first, does not take it again
/// for the other person's mention nothing held explains.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_blocked_mention_held_from_before_a_gap_is_not_taken_from_the_list_again() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    // OTHER's mention is older than anything held; FRIEND's comes now.
    let blocked = lab.mention("$b");
    lab.sync(vec![blocked], (2, 2)).await;
    lab.count().await;
    let plain = lab.message_from(
        OTHER,
        "$two",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync_with(vec![plain], (3, 2), Some("gap"), None).await;
    let b_ts = lab.ts - 1_000;
    list_highlights(&lab, &[("$b", FRIEND, b_ts, true), ("$a", OTHER, 1, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    let counted = lab.count().await;
    assert!(
        ids(&counted).iter().any(|id| id == "$b"),
        "held from before the gap"
    );
    assert_eq!(counted.unknown.highlight, 1, "OTHER's stays unexplained");
    assert_eq!(mentions_shown(&lab, &counted), 1, "and shows");
}

/// Finding 9: an answer holds for the state of the room it answered. Read
/// past FRIEND's mention since, a new mention of OTHER that nothing held
/// explains shows when the next lookup fails; and a row the homeserver
/// lists that is no highlight is never taken for one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_old_answer_or_an_ordinary_row_never_hides_a_new_mention() {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    lab.sync(vec![], (1, 1)).await;
    list_highlights(&lab, &[("$b", FRIEND, 5, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 0, "FRIEND's");

    // Read on another device past FRIEND's, at a message this device never
    // got; since, OTHER named the account in another it never got; the
    // next lookup fails.
    let receipt = lab.receipt("$read", None);
    lab.sync_with(vec![], (1, 1), None, Some(receipt)).await;
    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(500))
        .with_priority(1)
        .mount(lab.server.server())
        .await;
    lab.count().await;
    assert_eq!(lab.book.highlights.wanted(), [lab.room_id.clone()]);
    lab.book.highlights.fetch_now(&lab.client).await;
    let counted = lab.count().await;
    assert_eq!(counted.unknown.highlight, 1);
    assert_eq!(mentions_shown(&lab, &counted), 1, "OTHER's shows");

    // A homeserver that lists FRIEND's ordinary message first.
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    lab.sync(vec![], (2, 1)).await;
    list_highlights(
        &lab,
        &[("$plain", FRIEND, 9, false), ("$c", OTHER, 5, true)],
    )
    .await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1, "OTHER's shows");
}

/// Finding 4: a lookup the homeserver fails is made once, without the
/// SDK's retries, and releases the count at once; and a room whose count
/// needs none, as once nobody is blocked, no longer asks.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failing_lookup_is_one_request_and_stops_once_nobody_is_blocked() {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    lab.sync(vec![], (1, 1)).await;
    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(503))
        .mount(lab.server.server())
        .await;
    lab.count().await;
    assert_eq!(lab.book.highlights.wanted(), [lab.room_id.clone()]);
    tokio::time::timeout(
        Duration::from_secs(5),
        lab.book.highlights.fetch_now(&lab.client),
    )
    .await
    .expect("no retries");
    assert_eq!(list_requests(&lab).await, 1);
    assert_eq!(
        mentions_shown(&lab, &lab.count().await),
        1,
        "shown while unknown"
    );

    lab.rules = Arc::new(lab.rules.with_blocked_mentions(Arc::default()));
    lab.count().await;
    assert!(lab.book.highlights.wanted().is_empty());
}

/// Finding 10: an ordinary message does not ask the list again, nor take
/// the allowed mention off while it is asked; a new mention waits for the
/// answer while the one shown stays.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_ordinary_message_never_takes_an_allowed_mention_off() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    let first = lab.message_from(
        OTHER,
        "$first",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![first], (3, 2)).await;
    list_highlights(&lab, &[("$b", FRIEND, 9, true), ("$a", OTHER, 5, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1, "OTHER's");
    let asked = list_requests(&lab).await;

    let plain = lab.message_from(
        OTHER,
        "$plain",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![plain], (4, 2)).await;
    let counted = lab.count().await;
    assert_eq!(mentions_shown(&lab, &counted), 1, "stays");
    assert!(lab.book.highlights.wanted().is_empty(), "nothing to ask");

    // A third mention nothing held explains: the homeserver's count shows
    // until an answer accounts for it.
    lab.sync(vec![], (5, 3)).await;
    let counted = lab.count().await;
    assert_eq!(
        mentions_shown(&lab, &counted),
        3,
        "as the homeserver counts"
    );
    assert!(!counted.provisional);
    assert_eq!(list_requests(&lab).await, asked);
}

/// Finding 10, the floor: the homeserver's answer, arriving while a floor
/// holds the room's count up, takes off the blocked person's mention and
/// nothing else; the messages the floor holds up stay shown.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_leaves_the_floor_of_the_messages_standing() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    let shown = |lab: &Lab, counting: &Counting| {
        let unread = super::as_unread(&lab.rules, &lab.room(), counting);
        (unread.messages, unread.mentions)
    };
    // As in `r4_only_a_removal_or_a_read_takes_anything_back`, with two not
    // held mentions: FRIEND's and OTHER's.
    let messages = ["$one", "$two", "$three"].map(|id| lab.message(id));
    lab.sync(messages.to_vec(), (5, 2)).await;
    lab.count().await;
    lab.sync(vec![], (3, 2)).await;
    let counting = lab.count().await;
    assert!(counting.floor.is_some(), "{counting:?}");
    assert_eq!(shown(&lab, &counting).0, 5);

    list_highlights(&lab, &[("$x", FRIEND, 2, true), ("$y", OTHER, 1, true)]).await;
    lab.book.highlights.fetch_now(&lab.client).await;
    let counting = lab.count().await;
    assert_eq!(counting.attributed_blocked, 1, "{counting:?}");
    assert_eq!(shown(&lab, &counting), (5, 1), "{counting:?}");
}

/// A read elsewhere at a message this device never got: the room asks the
/// list again, and shows the homeserver's count meanwhile.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_elsewhere_shows_the_homeservers_count_until_answered() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    lab.sync(vec![], (2, 2)).await;
    list_highlights(&lab, &[("$b", FRIEND, 9, true), ("$a", OTHER, 5, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1, "OTHER's");

    let receipt = lab.receipt("$elsewhere", None);
    lab.sync_with(vec![], (2, 2), None, Some(receipt)).await;
    let counted = lab.count().await;
    assert_eq!(lab.book.highlights.wanted(), [lab.room_id.clone()]);
    assert_eq!(
        mentions_shown(&lab, &counted),
        2,
        "as the homeserver counts"
    );
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1, "OTHER's");
}

// The second review of blocked mentions' counting: a count is lowered only
// on proof, and nothing waits for it.

/// A list that does not account for exactly the unexplained highlights
/// proves nothing: one that names more rows than there are, or whose only
/// row this device knows was read.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_list_that_does_not_account_for_the_count_lowers_nothing() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    lab.sync(vec![], (1, 1)).await;
    // FRIEND's came after the room was counted: one highlight, two rows.
    list_highlights(&lab, &[("$b", FRIEND, 9, true), ("$a", OTHER, 5, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1);

    // The only row is FRIEND's, which a receipt here names.
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    let receipt = lab.receipt("$b", None);
    lab.sync_with(vec![], (1, 1), None, Some(receipt)).await;
    list_highlights(&lab, &[("$b", FRIEND, 9, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1);
}

/// A gap starts a new generation: an answer from before it is not used,
/// even where the counts are the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_from_before_a_gap_is_not_used() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    let one = lab.message_from(
        OTHER,
        "$one",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![one], (2, 1)).await;
    list_highlights(&lab, &[("$b", FRIEND, 9, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 0, "FRIEND's");

    let two = lab.message_from(
        OTHER,
        "$two",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync_with(vec![two], (2, 1), Some("gap"), None).await;
    let counted = lab.count().await;
    assert_eq!(mentions_shown(&lab, &counted), 1, "{counted:?}");
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(
        mentions_shown(&lab, &lab.count().await),
        0,
        "answered again"
    );
}

/// A busy room never waits: each count shows the homeserver's highlights
/// at once, also while lookups run and are overtaken.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_busy_room_shows_its_highlights_at_once() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    list_highlights(&lab, &[("$a", OTHER, 5, true)]).await;
    for n in 1..=3u64 {
        lab.sync(vec![], (n, n)).await;
        let counted = lab.count().await;
        assert_eq!(mentions_shown(&lab, &counted), u32::try_from(n).unwrap());
        assert!(!counted.provisional);
        lab.book.highlights.fetch_now(&lab.client).await;
    }
}

// The final check of the second round: lowered only on full proof.

/// The homeserver's one count of the room stands for its threads too: a list
/// whose rows of the room's own timeline alone match it proves nothing while
/// one of its threads has another.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_count_of_the_whole_room_is_matched_against_the_whole_room() {
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    lab.sync(vec![], (1, 1)).await;
    list_highlights_in(
        &lab,
        &[("$b", FRIEND, 9, true), ("$a", OTHER, 5, true)],
        &[("$a", "$thread")],
        5,
    )
    .await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    let counted = lab.count().await;
    assert_eq!(mentions_shown(&lab, &counted), 1, "{counted:?}");
}

/// Where the homeserver has no list, a blocked person's mention loaded by
/// paging back explains the highlight shown: it goes, also from the floor.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_loaded_blocked_mention_takes_its_highlight_off_the_floor() {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    let mut lab = Lab::with_join(false).await;
    blocking_friend(&mut lab);
    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(ResponseTemplate::new(404).set_body_json(json!({
            "errcode": "M_UNRECOGNIZED",
            "error": "Unrecognized request"
        })))
        .mount(lab.server.server())
        .await;
    let plain = lab.message_from(
        OTHER,
        "$plain",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    lab.sync(vec![plain], (2, 1)).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    assert_eq!(mentions_shown(&lab, &lab.count().await), 1, "shown");

    // FRIEND's mention the homeserver counted comes in: no more counted.
    let blocked = lab.mention("$b");
    lab.sync(vec![blocked], (2, 1)).await;
    let counted = lab.count().await;
    assert!(ids(&counted).iter().any(|id| id == "$b"), "{counted:?}");
    assert_eq!(counted.unknown.highlight, 0, "{counted:?}");
    assert_eq!(mentions_shown(&lab, &counted), 0, "{counted:?}");
}

/// A count skipped because a sync is applied in part is made again once the
/// SDK has applied it whole, also for a room the next sync does not bring:
/// here the homeserver's counts of a room whose history is not held, which a
/// sync takes into the stores and which stops in the event cache at another
/// room. Giving the event cache what it missed then tells of nothing in this
/// room, and the next sync brings no room.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_count_skipped_while_a_sync_is_applied_in_part_is_made_once_it_is_whole() {
    count_skipped_in_part(true).await;
}

/// The same before the room list has loaded, for a room a consumer asked for
/// and whose first count was the skipped one: nothing is published of it yet,
/// and it is counted all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_first_count_skipped_before_the_room_list_loads_is_made_once_the_sync_is_whole() {
    count_skipped_in_part(false).await;
}

async fn count_skipped_in_part(list_loaded: bool) {
    let mut lab = Lab::with_join(false).await;
    let other_room = owned_room_id!("!other:example.org");
    let plain = lab.message_from(
        OTHER,
        "$plain",
        json!({ "msgtype": "m.text", "body": "plain" }),
    );
    let elsewhere = lab.message_from(
        OTHER,
        "$elsewhere",
        json!({ "msgtype": "m.text", "body": "elsewhere" }),
    );
    let joined = lab.joined_room(true);
    let mut other = joined.clone();
    other["timeline"]["events"]
        .as_array_mut()
        .unwrap()
        .push(elsewhere);
    lab.pos += 1;
    lab.server
        .mock_sync()
        .ok_json(json!({
            "next_batch": format!("s{}", lab.pos),
            "rooms": { "join": {
                lab.room_id.as_str(): {
                    "timeline": { "events": [plain], "limited": false },
                    "unread_notifications": { "notification_count": 1, "highlight_count": 0 },
                },
                other_room.as_str(): other,
            } },
        }))
        .mock_once()
        .mount()
        .await;
    lab.client.sync_once(SyncSettings::default()).await.unwrap();
    let _driver = lab.drive_until(async move {
        if !list_loaded {
            std::future::pending::<()>().await;
        }
    });
    let highlights = |lab: &Lab| {
        lab.book
            .published(&lab.room_id)
            .map(|counting| counting.unknown.highlight)
    };
    let until = async |lab: &Lab, what: &str, check: &dyn Fn(&Lab) -> bool| {
        tokio::time::timeout(Duration::from_secs(10), async {
            while !check(lab) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "{what}: {:?}, applied syncs held: {}",
                *lab.client.sync_applied().borrow(),
                lab.client.try_hold_applied_sync().is_none(),
            )
        });
    };
    let first = list_loaded.then_some(0);
    until(&lab, "counted at first", &|lab| highlights(lab) == first).await;
    // The other room's first count reads its events under what the syncs
    // applied: held up by the reader below, it would hold off the next sync.
    if list_loaded {
        until(&lab, "the other room was never counted", &|lab| {
            lab.book.published(&other_room).is_some()
        })
        .await;
    }

    // A reader holds the other room's events: the next sync cannot reach
    // them.
    let room = lab.client.get_room(&other_room).unwrap();
    let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
    let (release, released) = std::sync::mpsc::channel::<()>();
    let (entered, reading) = tokio::sync::oneshot::channel();
    let reader = tokio::spawn(async move {
        let mut entered = Some(entered);
        cache
            .rfind_map_event_in_memory_by(move |_| {
                if let Some(entered) = entered.take() {
                    entered.send(()).unwrap();
                    released.recv().unwrap();
                }
                None::<()>
            })
            .await
            .unwrap();
    });
    reading.await.unwrap();

    // A sync: the homeserver counts a mention in the lab's room, and the
    // other room has a message. Once the room shows the counts, the stores
    // hold the sync, and it stops there.
    let more = lab.message_from(
        OTHER,
        "$more",
        json!({ "msgtype": "m.text", "body": "more" }),
    );
    lab.pos += 1;
    lab.server
        .mock_sync()
        .ok_json(json!({
            "next_batch": format!("s{}", lab.pos),
            "rooms": { "join": {
                lab.room_id.as_str(): {
                    "unread_notifications": { "notification_count": 2, "highlight_count": 1 },
                },
                other_room.as_str(): {
                    "timeline": { "events": [more], "limited": false },
                },
            } },
        }))
        .mock_once()
        .mount()
        .await;
    let sync = tokio::spawn({
        let client = lab.client.clone();
        async move { client.sync_once(SyncSettings::default()).await }
    });
    until(&lab, "the stores never took the sync", &|lab| {
        lab.room().unread_notification_counts().highlight_count == 1
    })
    .await;
    sync.abort();
    assert!(sync.await.unwrap_err().is_cancelled());
    let state = *lab.client.sync_applied().borrow();
    assert_eq!(state.unrecovered, 1, "{state:?}");
    // Something has the room counted meanwhile (an answer of the
    // list, the room's info; a consumer, where nothing is published yet):
    // the count finds the sync in part and publishes nothing.
    if list_loaded {
        let _ = lab.book.again.send(lab.room_id.clone());
    } else {
        lab.count().await;
    }
    until(&lab, "no count skipped", &|lab| {
        lab.book
            .skipped_unsettled
            .load(std::sync::atomic::Ordering::SeqCst)
            > 0
    })
    .await;
    assert_eq!(highlights(&lab), first);
    release.send(()).unwrap();
    reader.await.unwrap();

    // The next sync brings no room: the SDK gives the event cache the one
    // in part first, and the lab's room is counted again.
    lab.apply_nothing().await;
    assert!(lab.client.sync_applied().borrow().settled());
    until(&lab, "the room was never counted again", &|lab| {
        highlights(lab) == Some(1)
    })
    .await;
}

/// A blocked person's mention the homeserver's list took off stays off after
/// a restart without a connection; an allowed one still shows. So it is with
/// a record of an earlier version, which held more.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_blocked_mention_stays_off_after_an_offline_restart() {
    let room_id = owned_room_id!("!blockedkept:example.org");
    let mut lab = Lab::on_disk_held("blocked-kept", room_id, false).await;
    blocking_friend(&mut lab);
    let main = lab.message("$main");
    lab.sync(vec![main], (3, 2)).await;
    list_highlights(&lab, &[("$a", OTHER, 2, true), ("$u", FRIEND, 1, true)]).await;
    lab.count().await;
    lab.book.highlights.fetch_now(&lab.client).await;
    let before = lab.count().await;
    assert_eq!(mentions_shown(&lab, &before), 1, "{before:?}");
    assert!(lab.keep().await);

    let key = format!("chat.dirac.unread.{}", lab.room_id);
    let store = lab.client.state_store();
    let bytes = store.get_custom_value(key.as_bytes()).await.unwrap();
    let mut record: Value = serde_json::from_slice(&bytes.expect("a record")).unwrap();
    for (field, value) in [
        ("parts", json!([[2, 2], [0, 0]])),
        ("parts_current", json!(true)),
        ("unknown_threads", json!([1, 1])),
        ("unknown_by_thread", json!({ "$thread": [1, 1] })),
        ("blocked_by_thread", json!({ "$thread": 1 })),
    ] {
        record[field] = value;
    }
    let earlier = serde_json::to_vec(&record).unwrap();
    store
        .set_custom_value_no_read(key.as_bytes(), earlier)
        .await
        .unwrap();

    lab.restart().await;
    assert!(lab.book.is_restored(&lab.room_id));
    for restored in [lab.book.published(&lab.room_id).unwrap(), lab.count().await] {
        assert_eq!(mentions_shown(&lab, &restored), 1, "{restored:?}");
        assert_eq!(restored.attributed_blocked, 1, "{restored:?}");
    }
}

// What nobody here holds, by the homeserver's list of notifications.

/// A row of the homeserver's list for this event.
fn row(lab: &Lab, event: &Value, read: bool) -> Value {
    let named = event["content"]["m.mentions"]["user_ids"].is_array();
    let actions = match named {
        true => json!(["notify", { "set_tweak": "highlight" }]),
        false => json!(["notify"]),
    };
    json!({
        "room_id": lab.room_id, "read": read, "actions": actions,
        "ts": event["origin_server_ts"], "event": event,
    })
}

/// The homeserver answers a request for its list with `status` and these
/// rows, `after` a while.
async fn list(lab: &Lab, status: u16, rows: Vec<Value>, after: Duration) {
    list_times(lab, status, rows, after, u64::MAX).await;
}

/// `list`, for so many requests; the next one mounted answers after that.
async fn list_times(lab: &Lab, status: u16, rows: Vec<Value>, after: Duration, times: u64) {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    let body = match status {
        200 => json!({ "notifications": rows, "next_token": "more" }),
        404 => json!({ "errcode": "M_UNRECOGNIZED", "error": "none" }),
        429 => json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "later", "retry_after_ms": 10 }),
        _ => json!({ "errcode": "M_UNKNOWN", "error": "no" }),
    };
    Mock::given(matchers::method("GET"))
        .and(matchers::path("/_matrix/client/v3/notifications"))
        .respond_with(
            ResponseTemplate::new(status)
                .set_body_json(body)
                .set_delay(after),
        )
        .up_to_n_times(times)
        .mount(lab.server.server())
        .await;
}

/// What the homeserver was asked for its list with, each time.
async fn asked(lab: &Lab) -> Vec<String> {
    let requests = lab.server.server().received_requests().await.unwrap();
    requests
        .iter()
        .filter(|request| request.url.path().ends_with("/notifications"))
        .map(|request| request.url.query().unwrap_or_default().to_owned())
        .collect()
}

/// Waits until the homeserver was asked for its list this often.
async fn until_asked(lab: &Lab, times: usize) {
    for _ in 0..200 {
        if asked(lab).await.len() >= times {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(asked(lab).await.len(), times);
}

/// The homeserver's answer to who asks for the message a receipt names,
/// sent at `ts`.
async fn event_sent(lab: &Lab, event: &str, status: u16, ts: u64, after: Duration) {
    use matrix_sdk::test_utils::wiremock::{Mock, ResponseTemplate, matchers};
    let body = match status {
        200 => json!({
            "type": "m.room.message", "event_id": event, "room_id": lab.room_id,
            "sender": FRIEND, "origin_server_ts": ts,
            "content": { "msgtype": "m.text", "body": "quiet" },
        }),
        _ => json!({ "errcode": "M_UNKNOWN", "error": "no" }),
    };
    let name = event.trim_start_matches('$');
    Mock::given(matchers::method("GET"))
        .and(matchers::path_regex(format!("/event/(\\$|%24){name}$")))
        .respond_with(
            ResponseTemplate::new(status)
                .set_body_json(body)
                .set_delay(after),
        )
        // The message, once there, goes before an earlier failure.
        .with_priority(if status == 200 { 1 } else { 2 })
        .mount(lab.server.server())
        .await;
}

/// How often the homeserver was asked for a single message.
async fn events_asked(lab: &Lab) -> usize {
    let requests = lab.server.server().received_requests().await.unwrap();
    let single = |path: &str| path.contains("/event/") || path.contains("/context/");
    requests.iter().filter(|r| single(r.url.path())).count()
}

/// Waits until the room is published with these messages, in any order.
async fn shows(lab: &Lab, wanted: &[&str]) -> Counting {
    let mut wanted: Vec<String> = wanted.iter().map(|id| (*id).to_owned()).collect();
    wanted.sort();
    let mut shown = Vec::new();
    for _ in 0..200 {
        if let Some(counting) = lab.book.published(&lab.room_id) {
            shown = ids(&counting);
            shown.sort();
            if shown == wanted {
                return counting;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("shows {shown:?} instead of {wanted:?}");
}

/// A room of which only the newest of these messages came with the sync, on
/// a homeserver whose sync counts nothing.
async fn newest_of(events: &[Value], lab: &mut Lab) {
    let newest = events.last().unwrap().clone();
    lab.sync_with(vec![newest], (0, 0), Some("before"), None)
        .await;
}

fn listed_rows(lab: &Lab, events: &[Value]) -> Vec<Value> {
    events.iter().rev().map(|e| row(lab, e, false)).collect()
}

/// The unread messages the homeserver lists count, mentions and threads
/// too, and what is no unread message there does not. One request does it,
/// for one page; and no message counts twice once the room is opened.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn messages_nobody_holds_count_as_the_homeserver_lists_them() {
    let mut lab = Lab::with_join(false).await;
    let me = lab.me();
    let seen = lab.message("$seen");
    let mine = lab.message_from(&me, "$mine", json!({ "msgtype": "m.text", "body": "hi" }));
    let mut removed = lab.message("$removed");
    removed["content"] = json!({});
    let events = [
        lab.message("$one"),
        lab.mention("$two"),
        lab.reply_mention("$reply", "$root"),
        lab.message("$newest"),
    ];
    let edit = lab.edit("$edit", "$one");
    newest_of(&events, &mut lab).await;
    let mut rows = listed_rows(&lab, &events);
    rows.extend([&edit, &removed, &mine].map(|event| row(&lab, event, false)));
    rows.push(row(&lab, &seen, true));
    list(&lab, 200, rows, Duration::ZERO).await;

    let driver = lab.drive();
    let all = ["$one", "$two", "$reply", "$newest"];
    let counting = shows(&lab, &all).await;
    assert_eq!(counting.counts, counts(4, 2), "{counting:?}");
    assert!(!counting.provisional);
    assert_eq!(*counting.unread_threads, [id("$root")]);
    assert_eq!(asked(&lab).await, ["limit=100"]);

    // The room is opened: the same messages, now held.
    let mut history: Vec<Value> = events[..3].iter().rev().cloned().collect();
    history.push(seen);
    lab.history("before", history, None).await;
    let receipt = lab.receipt("$seen", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.page_back().await;
    tokio::time::sleep(Duration::from_millis(800)).await;
    let counting = shows(&lab, &all).await;
    assert_eq!(counting.counts, counts(4, 2), "{counting:?}");
    assert!(counting.whole);
    assert_eq!(asked(&lab).await.len(), 1);
    driver.abort();
}

/// A room muted here, and what someone ignored wrote, count as they do with
/// their messages held.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_the_homeserver_lists_counts_by_the_rules() {
    use dirac_protocol::notifications::RoomUnreadRule;
    let mut lab = Lab::with_join(false).await;
    lab.rules = Arc::new(Rules::new(UnreadRules {
        rooms: vec![RoomUnreadRule {
            room_id: lab.room_id.to_string(),
            level: None,
            special: None,
            suppress_at_room: false,
            muted: true,
        }],
        ..UnreadRules::default()
    }));
    let ignored = json!({ "msgtype": "m.text", "body": "psst" });
    let events = [
        lab.message_from(OTHER, "$ignored", ignored),
        lab.mention("$one"),
        lab.message("$newest"),
    ];
    lab.pos += 1;
    let ignoring = json!({
        "type": "m.ignored_user_list", "content": { "ignored_users": { OTHER: {} } },
    });
    lab.server
        .mock_sync()
        .ok_json(json!({
            "next_batch": format!("s{}", lab.pos),
            "account_data": { "events": [ignoring] },
        }))
        .mock_once()
        .mount()
        .await;
    lab.client.sync_once(SyncSettings::default()).await.unwrap();
    newest_of(&events, &mut lab).await;
    list(&lab, 200, listed_rows(&lab, &events), Duration::ZERO).await;
    let driver = lab.drive();
    let counting = shows(&lab, &["$one", "$newest"]).await;
    assert_eq!(counting.counts.mentions, 0, "{counting:?}");
    assert_eq!(
        super::as_unread(&lab.rules, &lab.room(), &counting).mentions,
        0
    );
    driver.abort();
}

/// A receipt of another device reads what the homeserver listed: up to a
/// message listed what is not newer, in its own scope, and on one that
/// neither this device nor the homeserver knows nothing. The receipt known
/// before reads nothing, however often the homeserver sends it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_on_another_device_reads_what_the_homeserver_listed() {
    for (event, thread, left) in [
        ("$two", None, &["$newest"][..]),
        ("$two", Some("main"), &["$reply", "$newest"]),
        ("$reply", Some("$root"), &["$one", "$two", "$newest"]),
        ("$unknown", None, &["$one", "$reply", "$two", "$newest"]),
        ("$before", None, &["$one", "$reply", "$two", "$newest"]),
    ] {
        let mut lab = Lab::with_join(false).await;
        let events = [
            lab.message("$one"),
            lab.reply("$reply", "$root"),
            lab.message("$two"),
            lab.message("$newest"),
        ];
        let known = lab.receipt("$before", None);
        lab.sync_with(vec![], (0, 0), None, Some(known)).await;
        newest_of(&events, &mut lab).await;
        list(&lab, 200, listed_rows(&lab, &events), Duration::ZERO).await;
        let driver = lab.drive();
        shows(&lab, &["$one", "$reply", "$two", "$newest"]).await;
        let receipt = lab.receipt(event, thread);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        shows(&lab, left).await;
        tokio::time::sleep(Duration::from_millis(600)).await;
        shows(&lab, left).await;
        let requests = usize::from(event == "$unknown");
        assert_eq!(events_asked(&lab).await, requests, "{event}");
        driver.abort();
    }
}

/// A direct chat read on another device, up to a message that is neither
/// listed nor held, is read here too, also where no mention is left: the
/// homeserver tells when that message was sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_chat_read_up_to_an_unknown_message_is_read_here() {
    for thread in [None, Some("main")] {
        let mut lab = Lab::with_join(false).await;
        let one = lab.message("$one");
        listed_and_reaction(&mut lab, one).await;
        event_sent(&lab, "$quiet", 200, lab.ts + 1, Duration::ZERO).await;
        let driver = lab.drive();
        shows(&lab, &["$one"]).await;
        let receipt = lab.receipt("$quiet", thread);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        shows(&lab, &[]).await;
        assert_eq!(events_asked(&lab).await, 1);
        driver.abort();
    }
}

/// A receipt that comes while the homeserver works on its list reads it too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_while_the_list_is_on_its_way_reads_it() {
    let mut lab = Lab::with_join(false).await;
    let events = [
        lab.message("$one"),
        lab.reply("$reply", "$root"),
        lab.message("$two"),
        lab.message("$newest"),
    ];
    newest_of(&events, &mut lab).await;
    let slow = Duration::from_millis(500);
    list(&lab, 200, listed_rows(&lab, &events), slow).await;
    let driver = lab.drive();
    while asked(&lab).await.is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let receipt = lab.receipt("$two", Some("main"));
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    // The reply comes with the list, and nothing reads it.
    shows(&lab, &["$reply", "$newest"]).await;
    driver.abort();
}

/// In a room that is shown, what a sync skipped is between what is held: the
/// read of the messages before it does not read it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_is_listed_between_the_messages_held_is_unread() {
    let mut lab = Lab::new().await;
    let read = lab.message("$read");
    let receipt = lab.receipt("$read", None);
    lab.sync_with(vec![read], (0, 0), None, Some(receipt)).await;
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let _hold = cache.hold().await.unwrap();
    let events = [
        lab.message("$one"),
        lab.mention("$two"),
        lab.message("$newest"),
    ];
    newest_of(&events, &mut lab).await;
    list(&lab, 200, listed_rows(&lab, &events), Duration::ZERO).await;
    let driver = lab.drive();
    let counting = shows(&lab, &["$one", "$two", "$newest"]).await;
    assert_eq!(counting.counts, counts(3, 1));
    let receipt = lab.receipt("$newest", None);
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    shows(&lab, &[]).await;
    driver.abort();
}

/// The homeserver is asked again after an absence whose sync skipped
/// messages, not before its time, and for nothing else: not for a sync that
/// skips some in the middle of the use, nor an absence without any.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_list_is_asked_for_after_an_absence_only() {
    let mut lab = Lab::with_join(false).await;
    let first = lab.message("$first");
    newest_of(&[first], &mut lab).await;
    list(&lab, 200, vec![], Duration::ZERO).await;
    let driver = lab.drive();
    let apart = Duration::from_millis(1000);
    until_asked(&lab, 1).await;
    tokio::time::sleep(apart).await;

    let busy = lab.message("$busy");
    newest_of(&[busy], &mut lab).await;
    tokio::time::sleep(apart).await;
    assert_eq!(asked(&lab).await.len(), 1, "in use");

    lab.book.listed.pretend_absence();
    let next = lab.message("$next");
    lab.sync(vec![next], (0, 0)).await;
    tokio::time::sleep(apart).await;
    assert_eq!(asked(&lab).await.len(), 1, "nothing was skipped");

    // The sync that brings nothing yet does not hide the one that does.
    lab.book.listed.pretend_absence();
    lab.apply_nothing().await;
    for id in ["$back", "$more"] {
        let event = lab.message(id);
        newest_of(&[event], &mut lab).await;
    }
    until_asked(&lab, 2).await;

    // Again at once: it waits its time.
    lab.book.listed.pretend_absence();
    let again = lab.message("$again");
    newest_of(&[again], &mut lab).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(asked(&lab).await.len(), 2, "too soon");
    until_asked(&lab, 3).await;
    driver.abort();
}

/// A request that fails is not repeated and changes nothing shown; a
/// homeserver without a list is not asked again, one whose sync counts not
/// at all.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_list_that_fails_or_is_not_needed_is_not_asked_for_again() {
    for (status, given, requests) in [(429, 0, 2), (500, 0, 2), (404, 0, 1), (200, 3, 0)] {
        let mut lab = Lab::with_join(false).await;
        let newest = lab.mention("$newest");
        lab.sync_with(vec![newest], (given, given), Some("before"), None)
            .await;
        list(&lab, status, vec![], Duration::ZERO).await;
        let driver = lab.drive();
        let before = shown_as(&lab, &shows(&lab, &["$newest"]).await);
        until_asked(&lab, requests.min(1)).await;
        tokio::time::sleep(Duration::from_millis(1000)).await;
        lab.book.listed.pretend_absence();
        lab.sync_with(vec![], (given, given), Some("later"), None)
            .await;
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(asked(&lab).await.len(), requests, "{status}");
        let after = lab.book.published(&lab.room_id).unwrap();
        assert_eq!(shown_as(&lab, &after), before, "{status}");
        driver.abort();
    }
}

fn shown_as(lab: &Lab, counting: &Counting) -> (u32, u32, u32) {
    let unread = super::as_unread(&lab.rules, &lab.room(), counting);
    (unread.messages, unread.notifications, unread.mentions)
}

/// A sealed message the homeserver lists counts as one held does, and no
/// key is asked for.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sealed_message_listed_counts_without_its_key() {
    let mut lab = Lab::with_join(false).await;
    let events = [lab.sealed("$sealed"), lab.message("$newest")];
    newest_of(&events, &mut lab).await;
    list(&lab, 200, listed_rows(&lab, &events), Duration::ZERO).await;
    let driver = lab.drive();
    let counting = shows(&lab, &["$sealed", "$newest"]).await;
    assert_eq!(counting.unknown.total, 1);
    let requests = lab.server.server().received_requests().await.unwrap();
    assert!(!requests.iter().any(|r| r.url.path().contains("room_keys")));
    driver.abort();
}

/// A list that has only a mention and the newest message, of a room whose
/// messages before and between notify nobody.
async fn mention_listed(lab: &mut Lab) {
    let events = [lab.mention("$mention"), lab.message("$newest")];
    newest_of(&events, lab).await;
    list(lab, 200, listed_rows(lab, &events), Duration::ZERO).await;
}

/// Another device read a part of the room, up to a message nobody here
/// knows: a mention that may be after it stays, also once a sync skipped
/// messages again. The homeserver is asked for that message once. Everything
/// read there, it goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_part_read_on_another_device_keeps_a_mention_listed() {
    for thread in [None, Some("main")] {
        let mut lab = Lab::with_join(false).await;
        event_sent(&lab, "$quiet", 200, 1, Duration::ZERO).await;
        mention_listed(&mut lab).await;
        let driver = lab.drive();
        shows(&lab, &["$mention", "$newest"]).await;

        let mut part = lab.receipt("$quiet", thread);
        let me = lab.me();
        part["content"]["$quiet"]["m.read"][&me]["ts"] = json!(lab.ts + 1);
        lab.sync_with(vec![], (0, 0), None, Some(part.clone()))
            .await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        let counting = shows(&lab, &["$mention", "$newest"]).await;
        assert_eq!(counting.counts.mentions, 1);

        let later = lab.message("$later");
        lab.sync_with(vec![later], (0, 0), Some("again"), Some(part))
            .await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        shows(&lab, &["$mention", "$newest", "$later"]).await;
        assert_eq!(events_asked(&lab).await, 1);

        let all = lab.receipt("$later", thread);
        lab.sync_with(vec![], (0, 0), None, Some(all)).await;
        shows(&lab, &[]).await;
        driver.abort();
    }
}

async fn mention_and_reaction(lab: &mut Lab) {
    let mention = lab.mention("$mention");
    listed_and_reaction(lab, mention).await;
}

/// A room of which only a reaction to `$quiet` is held, and this message is
/// listed.
async fn listed_and_reaction(lab: &mut Lab, message: Value) {
    let mut reaction = lab.message("$reaction");
    reaction["type"] = json!("m.reaction");
    reaction["content"] = json!({
        "m.relates_to": { "rel_type": "m.annotation", "event_id": "$quiet", "key": "+" },
    });
    newest_of(&[message.clone(), reaction], lab).await;
    list(lab, 200, listed_rows(lab, &[message]), Duration::ZERO).await;
}

/// Another device read up to a message nobody here knows, long after the
/// mention was sent. Only when that message was sent says whether the mention
/// was read with it, whatever is held: it stays until the homeserver told,
/// and where both were sent at the same time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_up_to_an_unknown_message_is_settled_by_when_it_was_sent() {
    let kept = &["$mention"][..];
    for (sent, left) in [("before", kept), ("together", kept), ("after", &[])] {
        for thread in [None, Some("main")] {
            let mut lab = Lab::with_join(false).await;
            let before = lab.ts;
            mention_and_reaction(&mut lab).await;
            let ts = match sent {
                "before" => before,
                "together" => before + 1_000,
                _ => lab.ts + 1,
            };
            let slow = Duration::from_millis(300);
            event_sent(&lab, "$quiet", 200, ts, slow).await;
            let driver = lab.drive();
            shows(&lab, &["$mention"]).await;
            let receipt = lab.receipt("$quiet", thread);
            lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
            tokio::time::sleep(Duration::from_millis(150)).await;
            assert_eq!(shows(&lab, &["$mention"]).await.counts.mentions, 1);
            tokio::time::sleep(Duration::from_millis(500)).await;
            shows(&lab, left).await;
            assert_eq!(events_asked(&lab).await, 1, "{sent}");
            driver.abort();
        }
    }
}

/// Where the homeserver does not tell of the message, the mention stays, and
/// it is not asked again, whatever the syncs bring; nor is it for a receipt
/// from before the mention.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_message_is_asked_for_once() {
    for (status, made, requests) in [(500, 1_000_000, 1), (404, 1_000_000, 1), (200, 0, 0)] {
        let mut lab = Lab::with_join(false).await;
        let before = lab.ts;
        mention_and_reaction(&mut lab).await;
        event_sent(&lab, "$quiet", status, before, Duration::ZERO).await;
        let driver = lab.drive();
        shows(&lab, &["$mention"]).await;
        let mut receipt = lab.receipt("$quiet", None);
        let me = lab.me();
        receipt["content"]["$quiet"]["m.read"][&me]["ts"] = json!(before + made);
        for id in ["$one", "$two"] {
            let event = lab.message(id);
            lab.sync_with(vec![event], (0, 0), None, Some(receipt.clone()))
                .await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        shows(&lab, &["$mention", "$one", "$two"]).await;
        assert_eq!(events_asked(&lab).await, requests, "{status}");
        driver.abort();
    }
}

/// Where asking for the message failed for a reason that passes, it is asked
/// for again once something comes in the room, a while later; where the
/// homeserver has no such message, never.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unknown_message_is_asked_for_again_after_a_failure_that_passes() {
    for (status, requests) in [(500, 2), (404, 1)] {
        let mut lab = Lab::with_join(false).await;
        mention_and_reaction(&mut lab).await;
        let after = lab.ts + 1;
        event_sent(&lab, "$quiet", status, after, Duration::ZERO).await;
        let driver = lab.drive();
        shows(&lab, &["$mention"]).await;
        let receipt = lab.receipt("$quiet", None);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(events_asked(&lab).await, 1, "{status}");
        event_sent(&lab, "$quiet", 200, after, Duration::ZERO).await;

        tokio::time::sleep(Duration::from_millis(800)).await;
        assert_eq!(events_asked(&lab).await, 1, "{status}: nothing came");
        let later = lab.message("$later");
        lab.sync(vec![later], (0, 0)).await;
        let left: &[&str] = match status {
            500 => &["$later"],
            _ => &["$mention", "$later"],
        };
        tokio::time::sleep(Duration::from_millis(300)).await;
        shows(&lab, left).await;
        assert_eq!(events_asked(&lab).await, requests, "{status}");
        driver.abort();
    }
}

/// Everything read on another device clears what is listed, also where the
/// receipt is here before the message it is on.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn all_read_on_another_device_clears_a_mention_listed() {
    let mut lab = Lab::with_join(false).await;
    mention_listed(&mut lab).await;
    let driver = lab.drive();
    shows(&lab, &["$mention", "$newest"]).await;
    let last = lab.message("$last");
    let receipt = lab.receipt("$last", Some("main"));
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    lab.sync(vec![last], (0, 0)).await;
    shows(&lab, &[]).await;
    driver.abort();
}

/// A receipt on a message from before what the sync skipped, which only the
/// device's stores still have, reads nothing listed after it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_up_to_an_old_message_keeps_a_mention_listed() {
    let mut lab = Lab::with_join(false).await;
    let old = lab.message("$old");
    lab.sync_with(vec![old], (0, 0), Some("older"), None).await;
    mention_and_reaction(&mut lab).await;
    let driver = lab.drive();
    until_asked(&lab, 1).await;
    let mentions = async |lab: &Lab| lab.count().await.counts.mentions;
    for _ in 0..200 {
        if mentions(&lab).await == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let receipt = lab.receipt("$old", Some("main"));
    lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(mentions(&lab).await, 1);
    driver.abort();
}

/// What the next list has as read is read here too.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mention_the_next_list_has_as_read_goes() {
    let mut lab = Lab::with_join(false).await;
    let events = [lab.mention("$mention"), lab.message("$newest")];
    newest_of(&events, &mut lab).await;
    list_times(&lab, 200, listed_rows(&lab, &events), Duration::ZERO, 1).await;
    let driver = lab.drive();
    shows(&lab, &["$mention", "$newest"]).await;
    let read = events.iter().rev().map(|event| row(&lab, event, true));
    list(&lab, 200, read.collect(), Duration::ZERO).await;
    lab.book.listed.pretend_absence();
    let later = lab.message("$later");
    newest_of(&[later], &mut lab).await;
    until_asked(&lab, 2).await;
    let counting = shows(&lab, &["$newest", "$later"]).await;
    assert_eq!(
        super::as_unread(&lab.rules, &lab.room(), &counting).mentions,
        0
    );
    driver.abort();
}

/// Nothing is kept of a list once its messages are read, nor of a room that
/// is gone by the time its rows come, however many receipts the syncs bring.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn nothing_is_kept_of_a_list_that_was_read() {
    let mut lab = Lab::with_join(false).await;
    let events = [lab.mention("$mention"), lab.message("$newest")];
    newest_of(&events, &mut lab).await;
    let mut rows = listed_rows(&lab, &events);
    let mut gone = rows[0].clone();
    gone["room_id"] = json!("!gone:example.org");
    gone["event"]["event_id"] = json!("$gone");
    rows.push(gone);
    list(&lab, 200, rows, Duration::ZERO).await;
    let driver = lab.drive();
    shows(&lab, &["$mention", "$newest"]).await;
    for id in ["$one", "$two", "$newest"] {
        let receipt = lab.receipt(id, None);
        lab.sync_with(vec![], (0, 0), None, Some(receipt)).await;
    }
    shows(&lab, &[]).await;
    assert_eq!(lab.book.listed.kept(), 0);
    driver.abort();
}

/// A mention sealed with a key of its own, and that key.
fn sealed_mention(lab: &mut Lab) -> (Value, matrix_sdk_base::crypto::olm::ExportedRoomKey) {
    use matrix_sdk_base::crypto::vodozemac::{
        Curve25519PublicKey, Curve25519SecretKey,
        megolm::{GroupSession, InboundGroupSession, SessionConfig},
    };
    let mut session = GroupSession::new(SessionConfig::version_1());
    let sender_key = Curve25519PublicKey::from(&Curve25519SecretKey::new()).to_base64();
    let mut inbound = InboundGroupSession::new(&session.session_key(), SessionConfig::version_1());
    let key = serde_json::from_value(json!({
        "algorithm": "m.megolm.v1.aes-sha2",
        "room_id": lab.room_id,
        "sender_key": sender_key,
        "session_id": session.session_id(),
        "session_key": inbound.export_at(0).unwrap().to_base64(),
        "sender_claimed_keys": {},
        "forwarding_curve25519_key_chain": [],
    }))
    .unwrap();
    let mention = lab.mention("$sealed");
    let plain = json!({
        "room_id": lab.room_id, "type": "m.room.message", "content": mention["content"],
    });
    let mut sealed = lab.sealed("$sealed");
    sealed["content"]["ciphertext"] = json!(session.encrypt(plain.to_string()).to_base64());
    sealed["content"]["session_id"] = json!(session.session_id());
    sealed["content"]["sender_key"] = json!(sender_key);
    (sealed, key)
}

async fn key_comes(lab: &Lab, key: matrix_sdk_base::crypto::olm::ExportedRoomKey) {
    let machine = lab.client.olm_machine_for_testing().await;
    let store = machine.as_ref().unwrap().store();
    let imported = store.import_exported_room_keys(vec![key], |_, _| {}).await;
    assert_eq!(imported.unwrap().imported_count, 1);
}

/// Waits until the room counts one mention and nothing sealed.
async fn mention_read(lab: &Lab) -> Counting {
    let mut counting = None;
    for _ in 0..200 {
        counting = lab.book.published(&lab.room_id);
        let read = |c: &Counting| c.counts.mentions == 1 && c.unknown.total == 0;
        if counting.as_ref().is_some_and(read) {
            return counting.unwrap();
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the mention is not read: {counting:?}");
}

/// Once its key comes, a sealed message listed counts by what it says: here
/// a mention. Also after another list that does not have it any more.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_sealed_message_listed_is_read_once_its_key_comes() {
    for listed_again in [false, true] {
        let mut lab = Lab::with_join(false).await;
        let (sealed, key) = sealed_mention(&mut lab);
        let events = [sealed, lab.message("$newest")];
        newest_of(&events, &mut lab).await;
        list_times(&lab, 200, listed_rows(&lab, &events), Duration::ZERO, 1).await;
        let driver = lab.drive();
        let counting = shows(&lab, &["$sealed", "$newest"]).await;
        assert_eq!((counting.unknown.total, counting.counts.mentions), (1, 0));
        let mut all = vec!["$sealed", "$newest"];
        if listed_again {
            let later = [lab.message("$between"), lab.message("$later")];
            list(&lab, 200, listed_rows(&lab, &later), Duration::ZERO).await;
            lab.book.listed.pretend_absence();
            newest_of(&later, &mut lab).await;
            all.extend(["$between", "$later"]);
            shows(&lab, &all).await;
        }
        key_comes(&lab, key).await;
        mention_read(&lab).await;
        shows(&lab, &all).await;
        driver.abort();
    }
}

/// The key comes while the messages listed are being counted: it is not
/// missed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_key_that_comes_while_the_list_is_counted_is_used() {
    let mut lab = Lab::with_join(false).await;
    let (sealed, key) = sealed_mention(&mut lab);
    let events = [sealed, lab.message("$newest")];
    newest_of(&events, &mut lab).await;
    let slow = Duration::from_millis(500);
    list(&lab, 200, listed_rows(&lab, &events), slow).await;
    let driver = lab.drive();
    until_asked(&lab, 1).await;
    shows(&lab, &["$newest"]).await;
    let hold = Arc::new(Hold::default());
    *lab.book.hold.lock().unwrap() = Some(hold.clone());
    hold.reached.notified().await;
    key_comes(&lab, key).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    hold.go.notify_one();
    mention_read(&lab).await;
    driver.abort();
}
