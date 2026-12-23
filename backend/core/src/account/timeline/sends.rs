//! What becomes of a message between the call that hands it over and the
//! room, against a homeserver that keeps what it is given.

use std::sync::atomic::{AtomicUsize, Ordering};

use matrix_sdk::{config::SyncSettings, send_queue::LocalEchoContent};

use super::{
    super::{auth::tests::signed_in, fake::Received},
    *,
};
use crate::AccountBackend;

const ROOM: &str = "!hall:example.org";

/// A homeserver with one unencrypted room, which keeps the first event sent
/// under each transaction ID, as homeservers do.
#[derive(Default)]
struct Server {
    /// The events it has, by transaction ID, in the order they came.
    events: Mutex<Vec<(String, Value)>>,
    /// How often it was given an event.
    asked: AtomicUsize,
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
            let events: Vec<Value> = (self.events.lock().unwrap().iter().enumerate())
                .map(|(at, (txn_id, content))| {
                    json!({
                        "type": "m.room.message", "event_id": format!("$e{at}"),
                        "sender": "@me:example.org", "origin_server_ts": 1_000 + at,
                        "content": content, "unsigned": { "transaction_id": txn_id },
                    })
                })
                .collect();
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
        if received.method != "PUT" || !path.contains("/send/") {
            return None;
        }
        self.asked.fetch_add(1, Ordering::SeqCst);
        let txn_id = path.rsplit('/').next().unwrap();
        let mut events = self.events.lock().unwrap();
        let at = match events.iter().position(|(id, _)| id == txn_id) {
            Some(at) => at,
            None => {
                events.push((txn_id.to_owned(), received.body.clone()));
                events.len() - 1
            }
        };
        Some((200, json!({ "event_id": format!("$e{at}") })))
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
            .filter_map(super::super::send_queue::echo_content)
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
                let shown = item.as_event().and_then(|event| event.transaction_id());
                if shown.is_some_and(|id| id.as_str() == txn_id) {
                    return item.unique_id().0.clone();
                }
            }
            sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("{txn_id} is not shown");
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
