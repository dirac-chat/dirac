//! An account with messages stored in more rooms than the SDK keeps loaded:
//! counting one of them unloads another.

use std::time::Duration;

use dirac_protocol::rooms::MarkRoomReadParams;
use matrix_sdk::{config::SyncSettings, ruma::time::Instant, sleep::sleep};
use serde_json::{Value, json};

use super::{
    super::{
        Active,
        auth::tests::{restarted, signed_in},
        fake::Received,
    },
    *,
};

const ME: &str = "@me:example.org";
const PATIENCE: Duration = Duration::from_secs(30);
/// 32 stay loaded, and whoever listens for the updates of the rooms falls
/// behind after 128 and counts them all.
const ROOMS: usize = 200;

fn room_id(room: usize) -> OwnedRoomId {
    format!("!room{room}:example.org").try_into().unwrap()
}

fn message(id: &str, body: &str) -> Value {
    json!({
        "type": "m.room.message", "event_id": id, "sender": "@other:example.org",
        "origin_server_ts": 1_000, "content": { "msgtype": "m.text", "body": body },
    })
}

/// Read up to its first message, with a second one.
fn as_first_synced(room: usize) -> Value {
    let read = format!("$read{room}");
    json!({
        "state": { "events": [{
            "type": "m.room.member", "state_key": ME, "event_id": format!("$joined{room}"),
            "sender": ME, "origin_server_ts": 500, "content": { "membership": "join" },
        }] },
        "timeline": {
            "events": [message(&read, "one"), message(&format!("$unread{room}"), "two")],
            "limited": true, "prev_batch": "before",
        },
        "ephemeral": { "events": [{
            "type": "m.receipt", "content": { &read: { "m.read": { ME: { "ts": 2_000 } } } },
        }] },
        "account_data": { "events": [
            { "type": "m.fully_read", "content": { "event_id": read } },
        ] },
    })
}

/// What the next sync of the rooms brings.
type News = Arc<Mutex<Option<Value>>>;

/// How long a sync with nothing new is held: as long as the client asks for,
/// up to two seconds. Were each answered at once, more would come in during a
/// round of counts on a busy machine than the counter can fall behind, and it
/// would count every room again each time.
fn held(target: &str) -> Duration {
    let timeout = target.split(['?', '&']).find_map(|part| {
        let millis = part.strip_prefix("timeout=")?;
        millis.parse().ok()
    });
    Duration::from_millis(timeout.unwrap_or(0).clamp(50, 2_000))
}

fn answer(news: &News, received: &Received) -> Option<(u16, Value)> {
    if received.method == "GET" && received.path == "/_matrix/client/v3/sync" {
        let rooms: serde_json::Map<_, _> = (0..ROOMS)
            .map(|room| (room_id(room).to_string(), as_first_synced(room)))
            .collect();
        let answer = json!({ "next_batch": "s1", "rooms": { "join": rooms } });
        return Some((200, answer));
    }
    if received.path.ends_with("/read_markers") {
        return Some((200, json!({})));
    }
    if !received.path.ends_with("simplified_msc3575/sync") {
        return None;
    }
    let lists = received.body["conn_id"] == "room-list";
    let until = Instant::now() + held(&received.target);
    let news = loop {
        let news = lists.then(|| news.lock().unwrap().take()).flatten();
        if news.is_some() || Instant::now() >= until {
            break news;
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    static POS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(1);
    let pos = POS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let mut answer = news.unwrap_or_else(|| json!({ "rooms": {} }));
    answer["pos"] = json!(pos.to_string());
    answer["lists"] = json!({ "all_rooms": { "count": ROOMS } });
    Some((200, answer))
}

async fn eventually(what: &str, is: impl Fn() -> bool) {
    let until = Instant::now() + PATIENCE;
    while !is() {
        assert!(Instant::now() < until, "not in time: {what}");
        sleep(Duration::from_millis(10)).await;
    }
}

/// The room's unread messages by this run's own count.
fn unread(active: &Active, room: usize) -> Option<u32> {
    let counting = active.book.published(&room_id(room))?;
    (!counting.pending && !counting.provisional).then_some(counting.counts.messages)
}

/// Waits until no room is counted any more for a second.
async fn rests(active: &Active) {
    let counted = || active.book.publications.lock().unwrap().len();
    let (began, until) = (counted(), Instant::now() + PATIENCE);
    let mut before = began;
    loop {
        sleep(Duration::from_secs(1)).await;
        let now = counted();
        if now == before {
            return;
        }
        let in_all = now - began;
        assert!(Instant::now() < until, "{in_all} counts and no end");
        before = now;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_start_comes_to_rest_and_what_comes_after_counts() {
    let news = News::default();
    let (account, active, dir, _log) = signed_in({
        let news = news.clone();
        move |received| answer(&news, received)
    })
    .await;
    let settings = SyncSettings::default();
    active.client.sync_once(settings).await.unwrap();
    let all = |active: &Active| (0..ROOMS).all(|room| unread(active, room) == Some(1));
    eventually("every room counted", || all(&active)).await;

    drop(active);
    let (account, active) = restarted(account, &dir).await;
    eventually("every room counted again", || all(&active)).await;
    rests(&active).await;

    // Whichever of them are not loaded.
    let came: serde_json::Map<_, _> = (0..ROOMS)
        .map(|room| {
            let timeline = json!([message(&format!("$news{room}"), "three")]);
            let update = json!({ "timeline": timeline, "limited": false, "num_live": 1 });
            (room_id(room).to_string(), update)
        })
        .collect();
    *news.lock().unwrap() = Some(json!({ "rooms": came }));
    eventually("the news in every room", || {
        (0..ROOMS).all(|room| unread(&active, room) == Some(2))
    })
    .await;
    rests(&active).await;

    for room in [0, ROOMS - 1] {
        let read = MarkRoomReadParams {
            room_id: room_id(room).to_string(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        };
        active.mark_room_read(read).await.unwrap();
        eventually("the room read", || unread(&active, room) == Some(0)).await;
    }
    rests(&active).await;
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}
