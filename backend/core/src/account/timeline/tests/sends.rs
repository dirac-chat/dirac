//! What becomes of a message between the call that hands it over and the
//! room, against a homeserver that keeps what it is given.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use matrix_sdk::{config::SyncSettings, send_queue::LocalEchoContent};

use super::super::*;
use crate::{
    AccountBackend,
    account::{
        auth::tests::{restarted, signed_in},
        fake::Received,
        send_queue::echo_content,
    },
};

const ROOM: &str = "!hall:example.org";

/// A homeserver with one unencrypted room, which keeps the first event sent
/// under each transaction ID, as homeservers do.
#[derive(Default)]
struct Server {
    /// The events it has, by transaction ID, in the order they came.
    events: Mutex<Vec<(String, Value)>>,
    /// What the next sync brings.
    news: Mutex<Vec<Value>>,
    /// How often it was given an event.
    asked: AtomicUsize,
    /// How many files it is being given, which it takes once `takes_files`.
    files: AtomicUsize,
    takes_files: AtomicBool,
}

impl Server {
    fn answer(&self, received: &Received) -> Option<(u16, Value)> {
        let path = &received.path;
        if path.ends_with("simplified_msc3575/sync") {
            std::thread::sleep(std::time::Duration::from_millis(50));
            let mut lists = json!({});
            if received.body["conn_id"] == "room-list" {
                lists = json!({ "all_rooms": { "count": 1 } });
            }
            return Some((200, json!({ "pos": "1", "lists": lists, "rooms": {} })));
        }
        if path == "/_matrix/client/v3/sync" {
            static TOKEN: AtomicUsize = AtomicUsize::new(1);
            let events = std::mem::take(&mut *self.news.lock().unwrap());
            return Some((
                200,
                json!({
                    "next_batch": format!("s{}", TOKEN.fetch_add(1, Ordering::SeqCst)),
                    "rooms": { "join": { ROOM: { "timeline": { "events": events } } } },
                }),
            ));
        }
        if path.contains("/state/m.room.encryption") {
            return Some((404, json!({ "errcode": "M_NOT_FOUND", "error": "none" })));
        }
        if path.ends_with("/media/config") || path.ends_with("/media/v3/config") {
            return Some((200, json!({ "m.upload.size": 1_000_000 })));
        }
        if path.ends_with("/media/v3/upload") {
            self.files.fetch_add(1, Ordering::SeqCst);
            for _ in 0..800 {
                if self.takes_files.load(Ordering::SeqCst) {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            return Some((200, json!({ "content_uri": "mxc://example.org/file" })));
        }
        if path.contains("/redact/") {
            let event_id = path.rsplit('/').nth(1).unwrap().replace("%24", "$");
            self.deletes(&event_id);
            return Some((200, json!({ "event_id": format!("$deletes-{event_id}") })));
        }
        if received.method != "PUT" || !path.contains("/send/") {
            return None;
        }
        self.asked.fetch_add(1, Ordering::SeqCst);
        let txn_id = path.rsplit('/').next().unwrap();
        let mut events = self.events.lock().unwrap();
        let at = match events.iter().position(|(id, _)| id == txn_id) {
            Some(at) => at,
            None => {
                let at = events.len();
                self.news.lock().unwrap().push(json!({
                    "type": "m.room.message", "event_id": format!("$e{at}"),
                    "sender": "@me:example.org", "origin_server_ts": 1_000 + at,
                    "content": received.body, "unsigned": { "transaction_id": txn_id },
                }));
                events.push((txn_id.to_owned(), received.body.clone()));
                at
            }
        };
        Some((200, json!({ "event_id": format!("$e{at}") })))
    }

    /// The user deletes a message, from here or from another device.
    fn deletes(&self, event_id: &str) {
        self.news.lock().unwrap().push(json!({
            "type": "m.room.redaction", "event_id": format!("$deletes-{event_id}"),
            "sender": "@me:example.org", "origin_server_ts": 2_000,
            "redacts": event_id, "content": { "redacts": event_id },
        }));
    }
}

struct Lab {
    server: Arc<Server>,
    account: AccountBackend,
    active: Arc<Active>,
    dir: std::path::PathBuf,
}

impl Lab {
    async fn new() -> Self {
        let server = Arc::new(Server::default());
        let answers = server.clone();
        let (account, active, dir, _) = signed_in(move |received| answers.answer(received)).await;
        let lab = Self {
            server,
            account,
            active,
            dir,
        };
        lab.syncs().await;
        lab.active.queue_gate.released().await.unwrap();
        lab
    }

    /// Sync brings what the homeserver has.
    async fn syncs(&self) {
        let settings = SyncSettings::default();
        self.active.client.sync_once(settings).await.unwrap();
    }

    fn room(&self) -> matrix_sdk::Room {
        self.active.room(ROOM).unwrap()
    }

    /// Hands a text over, as the page does.
    async fn send(&self, body: &str, reply_to: Option<&str>, txn_id: &str) -> Sent {
        let params = SendParams {
            room_id: ROOM.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": body }),
            event_type: None,
            reply_to: reply_to.map(str::to_owned),
            txn_id: Some(txn_id.to_owned()),
        };
        self.active.send(params).await.expect("handed over")
    }

    /// The contents in the room's queue.
    async fn queued(&self) -> Vec<Value> {
        let (echoes, _) = self.room().send_queue().subscribe().await.unwrap();
        echoes
            .iter()
            .filter(|echo| matches!(echo.content, LocalEchoContent::Event { .. }))
            .filter_map(echo_content)
            .collect()
    }

    /// Waits until the room's queue is empty.
    async fn sent(&self) {
        for _ in 0..1_200 {
            if self.queued().await.is_empty() {
                return;
            }
            sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("never sent");
    }

    /// The `id` of the row that shows the message sent as `txn_id`.
    async fn row(&self, txn_id: &str) -> String {
        for _ in 0..400 {
            let timeline = self.active.timeline(ROOM, &Focus::Live, Some(false)).await;
            for item in timeline.unwrap().items().await.iter() {
                let shown = item
                    .as_event()
                    .and_then(|event| event.sent_transaction_id());
                if shown.is_some_and(|id| id.as_str() == txn_id) {
                    return item.unique_id().0.clone();
                }
            }
            sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("{txn_id} is not shown");
    }

    /// Takes a message back, by its row or its transaction ID.
    async fn cancel(&self, item_id: &str) -> Result<Cancelled> {
        let params = ItemParams {
            room_id: ROOM.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: item_id.to_owned(),
        };
        self.active.cancel(params).await
    }

    async fn delete(&self, item_id: String) {
        let params = RedactParams {
            room_id: ROOM.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
            reason: None,
        };
        self.active.redact(params).await.expect("deleted");
    }

    async fn edit(&self, item_id: String, body: &str) {
        let params = EditParams {
            room_id: ROOM.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
            content: json!({ "msgtype": "m.text", "body": body }),
            mentions: None,
            edit_id: None,
        };
        self.active.edit(params, None).await.expect("edited");
    }

    /// Waits until the deletion of the message sent as `txn_id` is taken in:
    /// nothing in the room says any more that it is the one.
    async fn deleted(&self, txn_id: &str) {
        let txn_id = txn_id.into();
        for _ in 0..400 {
            if !self.active.came_back(&self.room(), &txn_id).await {
                return;
            }
            sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("{txn_id} is still there");
    }

    /// The app closes and opens again.
    async fn restart(self) -> Self {
        let Self {
            server,
            account,
            active,
            dir,
        } = self;
        account.shutdown().await;
        drop(active);
        let (account, active) = restarted(account, &dir).await;
        active.queue_gate.released().await.unwrap();
        Self {
            server,
            account,
            active,
            dir,
        }
    }

    async fn ends(self) {
        self.account.shutdown().await;
        let _ = std::fs::remove_dir_all(self.dir);
    }
}

/// A page that was stopped before it wrote down that its message was handed
/// over hands it over again, maybe days later, when the homeserver may have
/// forgotten the transaction ID: a message that came back with it is not
/// sent a second time.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_the_room_has_is_not_sent_again() {
    let lab = Lab::new().await;
    assert!(!lab.send("once", None, "first").await.already);
    lab.sent().await;
    lab.syncs().await;
    lab.row("first").await;
    let lab = lab.restart().await;
    let again = lab.send("once", None, "first").await;
    assert!(again.already, "queued a second time");
    assert_eq!(again.txn_id, "first");
    // Another message with the same words goes.
    assert!(!lab.send("once", None, "second").await.already);
    lab.sent().await;
    assert_eq!(lab.server.asked.load(Ordering::SeqCst), 2);
    assert_eq!(lab.server.events.lock().unwrap().len(), 2);
    lab.ends().await;
}

/// Nor is one that was deleted since, on another device or here: a deleted
/// message no longer says which transaction ID it was sent under.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deleted_message_is_not_sent_again() {
    let lab = Lab::new().await;
    lab.send("a slip", None, "elsewhere").await;
    lab.send("another", None, "here").await;
    lab.sent().await;
    lab.syncs().await;
    lab.row("here").await;
    lab.server.deletes("$e0");
    lab.syncs().await;
    lab.deleted("elsewhere").await;
    assert!(lab.send("a slip", None, "elsewhere").await.already);

    // Sent by the run before.
    let lab = lab.restart().await;
    lab.delete(lab.row("here").await).await;
    for _ in 0..400 {
        if !lab.server.news.lock().unwrap().is_empty() {
            break;
        }
        sleep(std::time::Duration::from_millis(25)).await;
    }
    lab.syncs().await;
    lab.deleted("here").await;
    assert!(lab.send("another", None, "here").await.already);
    assert!(lab.queued().await.is_empty());
    assert_eq!(lab.server.asked.load(Ordering::SeqCst), 2);
    lab.ends().await;
}

/// The page hands a message over again when it does not know that the queue
/// has it. One the user took back meanwhile, by canceling it or by deleting
/// it before it went, is not queued again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_taken_back_is_not_queued_again() {
    let lab = Lab::new().await;
    lab.room().send_queue().set_enabled(false);
    lab.send("wrong room", None, "canceled").await;
    let row = lab.row("canceled").await;
    assert!(lab.cancel(&row).await.unwrap().cancelled);
    lab.send("wrong room", None, "deleted").await;
    lab.delete(lab.row("deleted").await).await;
    // By its transaction ID, before a row is known.
    lab.send("wrong room", None, "at once").await;
    assert!(lab.cancel("at once").await.unwrap().cancelled);
    assert!(lab.queued().await.is_empty());
    for txn_id in ["canceled", "deleted", "at once"] {
        let again = lab.send("wrong room", None, txn_id).await;
        assert!(again.already, "{txn_id} is queued again");
    }
    assert!(lab.queued().await.is_empty());
    // The same words under another ID go.
    assert!(!lab.send("wrong room", None, "meant").await.already);
    assert_eq!(lab.queued().await.len(), 1);
    lab.ends().await;
}

/// The user can take a message back while the call that hands it over is
/// still under way, or was lost before it came here: it is not queued after
/// that.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_taken_back_before_it_is_queued_never_is() {
    let lab = Lab::new().await;
    assert!(lab.cancel("lost").await.is_err(), "nothing to cancel yet");
    assert!(lab.send("wrong room", None, "lost").await.already);

    let params = SendAttachmentParams {
        room_id: ROOM.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        file: dirac_protocol::media::FileRef { id: "x".to_owned() },
        filename: "photo.txt".to_owned(),
        mime_type: "text/plain".to_owned(),
        content: json!({}),
        thumbnail: None,
        reply_to: None,
        txn_id: Some("photo".to_owned()),
        direct: Some("photo".to_owned()),
    };
    let going = (lab.active).send_attachment_direct(
        params,
        b"photo".to_vec(),
        None,
        SharedObservable::new(TransmissionProgress::default()),
        || true,
    );
    let taken_back = async {
        for _ in 0..2_000 {
            if lab.server.files.load(Ordering::SeqCst) > 0 {
                break;
            }
            sleep(std::time::Duration::from_millis(5)).await;
        }
        assert!(lab.cancel("photo").await.is_err(), "nothing to cancel yet");
        lab.server.takes_files.store(true, Ordering::SeqCst);
    };
    let (handed, ()) = futures_util::future::join(going, taken_back).await;
    assert!(handed.expect("handed over").already, "queued all the same");
    assert!(lab.queued().await.is_empty());
    assert_eq!(lab.server.asked.load(Ordering::SeqCst), 0);
    lab.ends().await;
}

/// A reply edited before it went stays a reply, however much was written
/// elsewhere while it waited.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_waiting_reply_edited_late_stays_a_reply() {
    let lab = Lab::new().await;
    lab.room().send_queue().set_enabled(false);
    lab.send("yes", Some("$question"), "reply").await;
    let row = lab.row("reply").await;
    for other in 0..REMEMBERED {
        let content = json!({ "msgtype": "m.text", "body": "elsewhere" });
        lab.active
            .timelines
            .remember(&format!("other{other}"), content);
    }
    lab.edit(row, "yes, please").await;
    let queued = lab.queued().await;
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0]["body"], "yes, please");
    assert_eq!(
        queued[0]["m.relates_to"],
        json!({ "m.in_reply_to": { "event_id": "$question" } }),
    );
    lab.ends().await;
}
