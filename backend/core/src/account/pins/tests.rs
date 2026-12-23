//! Changes of a room's pins, against a homeserver that is slow or refuses.

use std::sync::{Condvar, atomic::AtomicUsize};

use matrix_sdk::config::SyncSettings;

use super::{
    super::{auth::tests::signed_in, fake::Received},
    *,
};
use crate::AccountBackend;

const ROOM: &str = "!hall:example.org";

/// A homeserver with one room and its pins.
#[derive(Default)]
struct Server {
    /// The room's list there, and how often it was asked for.
    pins: Mutex<Vec<String>>,
    asked: AtomicUsize,
    writes: Mutex<Vec<Vec<String>>>,
    /// The answers of the next writes, in place of taking them.
    refusals: Mutex<Vec<u16>>,
    /// Writes wait while it is set.
    held: Mutex<bool>,
    let_go: Condvar,
    /// The pins event the next sync brings.
    synced: Mutex<(String, Vec<String>)>,
}

fn list(ids: &[&str]) -> Vec<String> {
    ids.iter().map(|id| id.to_string()).collect()
}

impl Server {
    fn answer(&self, received: &Received) -> Option<(u16, Value)> {
        let path = &received.path;
        if path.ends_with("simplified_msc3575/sync") {
            std::thread::sleep(Duration::from_millis(50));
            let mut lists = json!({});
            if received.body["conn_id"] == "room-list" {
                lists = json!({ "all_rooms": { "count": 1 } });
            }
            return Some((200, json!({ "pos": "1", "lists": lists, "rooms": {} })));
        }
        if path == "/_matrix/client/v3/sync" {
            static TOKEN: AtomicUsize = AtomicUsize::new(1);
            let (id, pinned) = self.synced.lock().unwrap().clone();
            let state = json!([{
                "type": PINS, "state_key": "", "event_id": id,
                "sender": "@other:example.org", "origin_server_ts": 1_000,
                "content": { "pinned": pinned },
            }]);
            return Some((
                200,
                json!({
                    "next_batch": format!("s{}", TOKEN.fetch_add(1, Ordering::SeqCst)),
                    "rooms": { "join": { ROOM: { "state": { "events": state } } } },
                }),
            ));
        }
        if !path.contains(PINS) {
            return None;
        }
        if received.method == "GET" {
            self.asked.fetch_add(1, Ordering::SeqCst);
            return Some((200, json!({ "pinned": *self.pins.lock().unwrap() })));
        }
        let held = self.held.lock().unwrap();
        drop(self.let_go.wait_while(held, |held| *held).unwrap());
        let mut refusals = self.refusals.lock().unwrap();
        if !refusals.is_empty() {
            let errcode = match refusals[0] {
                403 => "M_FORBIDDEN",
                _ => "M_UNKNOWN",
            };
            return Some((
                refusals.remove(0),
                json!({ "errcode": errcode, "error": "" }),
            ));
        }
        let pinned = ids(&received.body);
        *self.pins.lock().unwrap() = pinned.clone();
        let mut writes = self.writes.lock().unwrap();
        writes.push(pinned);
        Some((200, json!({ "event_id": format!("$w{}", writes.len()) })))
    }

    fn hold(&self, held: bool) {
        *self.held.lock().unwrap() = held;
        self.let_go.notify_all();
    }
}

struct Lab {
    server: Arc<Server>,
    account: AccountBackend,
    active: Arc<Active>,
    dir: std::path::PathBuf,
}

impl Lab {
    async fn new(pinned: &[&str]) -> Self {
        let server = Arc::new(Server::default());
        *server.pins.lock().unwrap() = list(pinned);
        let answers = server.clone();
        let (account, active, dir, _) = signed_in(move |received| answers.answer(received)).await;
        let lab = Self {
            server,
            account,
            active,
            dir,
        };
        lab.syncs("$s1", pinned).await;
        lab.active.whole_list().await;
        lab
    }

    /// Sync brings the room's pins, as this event has them.
    async fn syncs(&self, event: &str, pinned: &[&str]) {
        *self.server.synced.lock().unwrap() = (event.to_owned(), list(pinned));
        let settings = SyncSettings::default();
        self.active.client.sync_once(settings).await.unwrap();
        // What follows the room hears of it.
        sleep(Duration::from_millis(100)).await;
    }

    async fn pins(&self, event: &str, pinned: bool) -> Result<()> {
        self.active
            .set_pinned(SetPinnedParams {
                room_id: ROOM.to_owned(),
                event_id: event.to_owned(),
                pinned,
            })
            .await
    }

    fn writes(&self) -> Vec<Vec<String>> {
        self.server.writes.lock().unwrap().clone()
    }

    fn asked(&self) -> usize {
        self.server.asked.load(Ordering::SeqCst)
    }

    async fn ends(self) {
        self.account.shutdown().await;
        let _ = std::fs::remove_dir_all(self.dir);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_changes_made_at_once_are_both_kept() {
    let lab = Lab::new(&["$old"]).await;
    let (pinned, unpinned) = tokio::join!(lab.pins("$new", true), lab.pins("$old", false));
    pinned.unwrap();
    unpinned.unwrap();
    assert_eq!(lab.writes(), [list(&["$old", "$new"]), list(&["$new"])]);
    assert_eq!(lab.asked(), 0, "the list held here is the room's");
    lab.ends().await;
}

/// The list held here is behind until sync brings a change back; from then
/// on what others do to it stands.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_is_made_to_each_list_until_sync_brings_it() {
    let lab = Lab::new(&["$1"]).await;
    lab.pins("$2", true).await.unwrap();
    lab.pins("$3", true).await.unwrap();
    assert_eq!(lab.writes()[1], list(&["$1", "$2", "$3"]));
    lab.syncs("$w2", &["$1", "$2", "$3"]).await;
    lab.syncs("$theirs", &["$1", "$3"]).await;
    lab.pins("$4", true).await.unwrap();
    assert_eq!(lab.writes()[2], list(&["$1", "$3", "$4"]));
    lab.ends().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_message_someone_pins_again_stays_pinned() {
    let lab = Lab::new(&["$1", "$2", "$3"]).await;
    let (third, second) = tokio::join!(lab.pins("$3", false), lab.pins("$2", false));
    third.unwrap();
    second.unwrap();
    assert_eq!(lab.writes(), [list(&["$1", "$2"]), list(&["$1"])]);
    lab.syncs("$w2", &["$1"]).await;
    lab.syncs("$theirs", &["$1", "$3"]).await;
    lab.pins("$1", false).await.unwrap();
    assert_eq!(lab.writes()[2], list(&["$3"]));
    lab.ends().await;
}

/// The latest wish for a message stands: the one before it, still waiting
/// for its turn, is not written.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_latest_wish_for_a_message_stands() {
    let lab = Lab::new(&[]).await;
    lab.server.hold(true);
    let (first, pinned, unpinned, ()) = tokio::join!(
        lab.pins("$1", true),
        lab.pins("$2", true),
        lab.pins("$2", false),
        async {
            sleep(Duration::from_millis(300)).await;
            lab.server.hold(false);
        }
    );
    first.unwrap();
    pinned.unwrap();
    unpinned.unwrap();
    assert_eq!(*lab.server.pins.lock().unwrap(), list(&["$1"]));
    lab.ends().await;
}

/// A change that did not go through is made to the list the homeserver has
/// when it is tried again, which sync may not have brought.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_try_is_made_to_the_homeservers_own_list() {
    let lab = Lab::new(&["$1"]).await;
    *lab.server.refusals.lock().unwrap() = vec![502];
    *lab.server.pins.lock().unwrap() = list(&["$1", "$theirs"]);
    lab.pins("$2", true).await.unwrap();
    assert_eq!(lab.writes(), [list(&["$1", "$theirs", "$2"])]);
    assert_eq!(lab.asked(), 1);
    lab.ends().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refusal_is_told_and_the_next_change_goes_without_it() {
    let lab = Lab::new(&[]).await;
    *lab.server.refusals.lock().unwrap() = vec![403];
    let refused = lab.pins("$1", true).await.unwrap_err();
    assert_eq!(refused.matrix.unwrap().errcode, "M_FORBIDDEN");
    lab.pins("$2", true).await.unwrap();
    assert_eq!(lab.writes(), [list(&["$2"])]);
    lab.ends().await;
}

/// The user sees what they ask for while the homeserver has not taken it,
/// and the list as it was once it refuses.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_shows_at_once_and_until_it_is_refused() {
    let lab = Lab::new(&["$1", "$2"]).await;
    let room: OwnedRoomId = ROOM.try_into().unwrap();
    let shown = || lab.active.pins.shown(&room, list(&["$1", "$2"]));
    let mut news = lab.active.book.changes();
    lab.server.hold(true);
    *lab.server.refusals.lock().unwrap() = vec![502, 403];
    let (unpinned, ()) = tokio::join!(lab.pins("$1", false), async {
        while news.recv().await.unwrap() != room {}
        assert_eq!(shown(), ["$2"], "not at once");
        lab.server.hold(false);
        while lab.server.refusals.lock().unwrap().len() == 2 {
            sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(shown(), ["$2"], "back while it is tried again");
    });
    unpinned.unwrap_err();
    assert_eq!(shown(), ["$1", "$2"]);
    let told = tokio::time::timeout(Duration::from_secs(1), news.recv()).await;
    assert_eq!(told.unwrap().unwrap(), room, "nothing looks again");

    lab.pins("$3", true).await.unwrap();
    assert_eq!(shown(), ["$1", "$2", "$3"]);
    lab.ends().await;
}

/// An error of the homeserver's own that comes again each time ends it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_failure_that_does_not_pass_ends_a_change() {
    let lab = Lab::new(&[]).await;
    *lab.server.refusals.lock().unwrap() = vec![500; 20];
    lab.pins("$1", true).await.unwrap_err();
    let left = lab.server.refusals.lock().unwrap().len();
    assert_eq!(20 - left as u32, DOUBTFUL_TRIES + 1);
    lab.ends().await;
}
