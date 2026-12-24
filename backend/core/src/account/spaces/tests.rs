//! Marking rooms as read, against a homeserver that is slow, busy or refuses.

use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};

use dirac_protocol::{
    rooms::{MarkRoomsReadParams, SetAccountDataParams},
    timeline::{Focus, MarkReadParams},
};
use matrix_sdk::{config::SyncSettings, ruma::RoomId};
use serde_json::{Value, json};

use super::{
    super::{Active, auth::tests::signed_in, fake::Received, walks::Walk},
    MarkRoomReadParams,
};

/// The database of the state store somewhere below `dir`.
fn state_database(dir: &std::path::Path) -> Option<std::path::PathBuf> {
    std::fs::read_dir(dir).ok()?.flatten().find_map(|entry| {
        let path = entry.path();
        if path.is_dir() {
            state_database(&path)
        } else {
            path.ends_with("matrix-sdk-state.sqlite3").then_some(path)
        }
    })
}

/// The rooms of a space stay in it while the store cannot say which they are,
/// and a space first read then is not told of as having none.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_space_keeps_its_rooms_when_a_read_fails() {
    use super::super::members_told::tests::{me, sync};
    use dirac_protocol::Down;

    let (account, active, dir, _) = signed_in(|_| None).await;
    let state = |event_type: &str, key: &str, content: Value| {
        json!({
            "type": event_type, "event_id": format!("${event_type}{key}"), "sender": ME,
            "state_key": key, "origin_server_ts": 1, "content": content,
        })
    };
    let child = |key: &str| state("m.space.child", key, json!({ "via": ["example.org"] }));
    let created = state(
        "m.room.create",
        "",
        json!({ "room_version": "11", "type": "m.space" }),
    );
    sync(&active, &[], &[created, me()], false).await;
    sync(&active, &[], &[child("!one:example.org")], false).await;

    let open = || {
        let (sender, messages) = tokio::sync::mpsc::unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let active = active.clone();
        let stream = tokio::spawn(async move {
            let emitter = crate::conn::Emitter::new(connection, 1);
            active.spaces_stream(&emitter).await
        });
        (stream, messages)
    };
    // What the next message says: whether it is a whole snapshot, and the
    // children of each space in it.
    type Told = (bool, Vec<Vec<String>>);
    async fn next(messages: &mut tokio::sync::mpsc::UnboundedReceiver<Down>) -> Option<Told> {
        let wait = std::time::Duration::from_millis(700);
        let message = tokio::time::timeout(wait, messages.recv()).await.ok()??;
        let (whole, rows) = match message {
            Down::Snap { data, partial, .. } => (!partial, data.as_array().cloned().unwrap()),
            Down::Diff { ops, .. } => (false, ops),
            _ => panic!("the stream ended"),
        };
        let children = rows.iter().map(|row| {
            let row = row.get("value").unwrap_or(row);
            let children = row["children"].as_array().expect("children");
            children
                .iter()
                .map(|child| child["roomId"].as_str().unwrap().to_owned())
                .collect()
        });
        Some((whole, children.collect()))
    }
    let (stream, mut messages) = open();
    let first = vec![vec!["!one:example.org".to_owned()]];
    assert_eq!(next(&mut messages).await, Some((true, first)));

    // What is stored of the child, the newest there is, cannot be read for a
    // while.
    let database = rusqlite::Connection::open(state_database(&dir).expect("a store")).unwrap();
    let (row, stored): (i64, Vec<u8>) = database
        .query_row(
            "SELECT rowid, data FROM state_event ORDER BY rowid DESC LIMIT 1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let store = |data: &[u8]| {
        let sql = "UPDATE state_event SET data = ?1 WHERE rowid = ?2";
        let changed = database.execute(sql, rusqlite::params![data, row]).unwrap();
        assert_eq!(changed, 1);
    };
    store(b"nothing");
    sync(&active, &[message("$said")], &[], false).await;
    assert_eq!(next(&mut messages).await, None, "nothing is known anew");
    let (late, mut told_late) = open();
    assert_eq!(next(&mut told_late).await, Some((false, vec![])));

    store(&stored);
    sync(&active, &[], &[child("!two:example.org")], false).await;
    let both = vec![vec![
        "!one:example.org".to_owned(),
        "!two:example.org".to_owned(),
    ]];
    assert_eq!(next(&mut messages).await, Some((false, both.clone())));
    assert_eq!(next(&mut told_late).await, Some((true, both)));

    stream.abort();
    late.abort();
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

const ME: &str = "@me:example.org";
const MARKED_UNREAD: &str = "m.marked_unread";

fn message(id: &str) -> Value {
    json!({
        "type": "m.room.message", "event_id": id, "sender": "@other:example.org",
        "origin_server_ts": 1_000, "content": { "msgtype": "m.text", "body": "words" },
    })
}

/// A room as a sync brings it, with an older part not brought.
fn room(events: Vec<Value>) -> Value {
    json!({
        "timeline": { "events": events, "limited": true, "prev_batch": "before" },
        "ephemeral": { "events": [] },
        "account_data": { "events": [] },
        "unread_notifications": { "notification_count": 1, "highlight_count": 0 },
    })
}

fn marked_unread(room: &mut Value) {
    room["account_data"]["events"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "type": "m.marked_unread", "content": { "unread": true } }));
}

/// The account read up to `event`, by its marker and its room-wide receipt.
fn read_to(room: &mut Value, event: &str) {
    room["account_data"]["events"]
        .as_array_mut()
        .unwrap()
        .push(json!({ "type": "m.fully_read", "content": { "event_id": event } }));
    room["ephemeral"]["events"] = json!([{
        "type": "m.receipt",
        "content": { event: { "m.read": { ME: { "ts": 2_000 } } } },
    }]);
}

/// Whether the request is the sync these tests bring their rooms with.
fn brings_rooms(received: &Received) -> bool {
    received.method == "GET" && received.path == "/_matrix/client/v3/sync"
}

/// A sync's answer, with a token of its own: the SDK skips one it had.
fn rooms(rooms: Value) -> Option<(u16, Value)> {
    static TOKEN: AtomicUsize = AtomicUsize::new(1);
    let token = format!("s{}", TOKEN.fetch_add(1, Ordering::SeqCst));
    Some((
        200,
        json!({ "next_batch": token, "rooms": { "join": rooms } }),
    ))
}

async fn brought(active: &Arc<Active>, room_ids: &[&str]) {
    active
        .client
        .sync_once(SyncSettings::default())
        .await
        .unwrap();
    for room_id in room_ids {
        let room = active
            .client
            .get_room(&RoomId::parse(room_id).unwrap())
            .unwrap();
        // The room's events reach the cache after the sync.
        let held = async {
            loop {
                let (cache, _handles) = crate::util::room_event_cache(&room).await.unwrap();
                let any = cache.rfind_map_event_in_memory_by(|_| Some(())).await;
                if any.unwrap().is_some() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), held)
            .await
            .expect("the room's events");
    }
}

fn list(room_ids: &[&str]) -> MarkRoomsReadParams {
    MarkRoomsReadParams {
        room_ids: room_ids.iter().map(|id| id.to_string()).collect(),
        private: false,
    }
}

fn one(room_id: &str) -> MarkRoomReadParams {
    MarkRoomReadParams {
        room_id: room_id.to_owned(),
        private: false,
        main_only: false,
        keep_marked_unread: false,
    }
}

/// A room marked as read whose mark the homeserver does not clear for a
/// while, marked unread by the user meanwhile: the older clear is given
/// up, and the room stays marked.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mark_set_while_an_older_clear_waits_stays() {
    const ROOM: &str = "!hall:example.org";
    let busy = Arc::new(AtomicBool::new(true));
    let refused = Arc::new(tokio::sync::Notify::new());
    let cleared = Arc::new(AtomicUsize::new(0));
    let (account, active, dir, _) = signed_in({
        let (busy, refused, cleared) = (busy.clone(), refused.clone(), cleared.clone());
        move |received: &Received| {
            if brings_rooms(received) {
                let mut hall = room(vec![message("$one")]);
                marked_unread(&mut hall);
                return rooms(json!({ ROOM: hall }));
            }
            if received.path.ends_with("/read_markers") {
                return Some((200, json!({})));
            }
            if received.path.ends_with(MARKED_UNREAD) {
                if received.body["unread"] == false {
                    if busy.load(Ordering::SeqCst) {
                        refused.notify_one();
                        return Some((502, json!({ "errcode": "M_UNKNOWN", "error": "busy" })));
                    }
                    cleared.fetch_add(1, Ordering::SeqCst);
                }
                return Some((200, json!({})));
            }
            None
        }
    })
    .await;
    brought(&active, &[ROOM]).await;
    let reading = tokio::spawn({
        let active = active.clone();
        async move { active.mark_room_read(one(ROOM)).await }
    });
    refused.notified().await;
    active
        .set_account_data(SetAccountDataParams {
            room_id: Some(ROOM.to_owned()),
            event_type: MARKED_UNREAD.to_owned(),
            content: json!({ "unread": true }),
        })
        .await
        .unwrap();
    busy.store(false, Ordering::SeqCst);
    reading.await.unwrap().unwrap();
    assert_eq!(
        cleared.load(Ordering::SeqCst),
        0,
        "the newer mark is cleared"
    );
    // The next read clears that one.
    active.mark_room_read(one(ROOM)).await.unwrap();
    assert_eq!(cleared.load(Ordering::SeqCst), 1);
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// A room of which only thread replies are held, whose history does not
/// come: it is told as not marked as read, though its manual mark goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_room_whose_latest_message_is_not_found_is_not_told_as_read() {
    const ROOM: &str = "!hall:example.org";
    let found = Arc::new(AtomicBool::new(false));
    let (account, active, dir, log) = signed_in({
        let found = found.clone();
        move |received: &Received| {
            if brings_rooms(received) {
                let mut reply = message("$reply");
                reply["content"]["m.relates_to"] =
                    json!({ "rel_type": "m.thread", "event_id": "$root" });
                let mut hall = room(vec![reply]);
                marked_unread(&mut hall);
                return rooms(json!({ ROOM: hall }));
            }
            if received.path.ends_with("/messages") {
                return Some(match found.load(Ordering::SeqCst) {
                    true => (
                        200,
                        json!({ "start": "before", "chunk": [message("$main")] }),
                    ),
                    false => (404, json!({ "errcode": "M_NOT_FOUND", "error": "gone" })),
                });
            }
            (received.path.ends_with("/read_markers") || received.path.ends_with(MARKED_UNREAD))
                .then(|| (200, json!({})))
        }
    })
    .await;
    brought(&active, &[ROOM]).await;
    assert_eq!(active.mark_rooms_read(list(&[ROOM])).await, [ROOM]);
    let asked = |what: &str| {
        let log = log.lock().unwrap();
        log.iter().filter(|line| line.ends_with(what)).count()
    };
    assert_eq!(asked("/read_markers"), 0);
    assert_eq!(asked(MARKED_UNREAD), 1, "the manual mark goes all the same");
    found.store(true, Ordering::SeqCst);
    assert!(active.mark_rooms_read(list(&[ROOM])).await.is_empty());
    assert_eq!(asked("/read_markers"), 1);
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// A list of rooms, more of them than are written at once refused by the
/// homeserver for now: the others are marked as read all the same.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rooms_the_homeserver_does_not_take_hold_up_no_other() {
    const STUCK: [&str; 5] = [
        "!stuck1:example.org",
        "!stuck2:example.org",
        "!stuck3:example.org",
        "!stuck4:example.org",
        "!stuck5:example.org",
    ];
    const FREE: &str = "!free:example.org";
    const READ: &str = "!read:example.org";
    let stuck = Arc::new(AtomicBool::new(true));
    let taken = Arc::new(tokio::sync::Notify::new());
    let (account, active, dir, log) = signed_in({
        let (stuck, taken) = (stuck.clone(), taken.clone());
        move |received: &Received| {
            if brings_rooms(received) {
                let mut all = serde_json::Map::new();
                for room_id in STUCK.into_iter().chain([FREE]) {
                    all.insert(room_id.to_owned(), room(vec![message("$one")]));
                }
                let mut read = room(vec![message("$one")]);
                read_to(&mut read, "$one");
                read["unread_notifications"]["notification_count"] = json!(0);
                all.insert(READ.to_owned(), read);
                return rooms(Value::Object(all));
            }
            if !received.path.ends_with("/read_markers") {
                return None;
            }
            if received.path.contains("stuck") && stuck.load(Ordering::SeqCst) {
                return Some((502, json!({ "errcode": "M_UNKNOWN", "error": "busy" })));
            }
            if received.path.contains("free") {
                taken.notify_one();
            }
            Some((200, json!({})))
        }
    })
    .await;
    let all: Vec<&str> = STUCK.into_iter().chain([FREE, READ]).collect();
    brought(&active, &all).await;
    let reading = tokio::spawn({
        let active = active.clone();
        async move { active.mark_rooms_read(list(&all)).await }
    });
    tokio::time::timeout(std::time::Duration::from_secs(10), taken.notified())
        .await
        .expect("the room the homeserver takes is marked as read");
    stuck.store(false, Ordering::SeqCst);
    assert!(reading.await.unwrap().is_empty());
    let asked = log.lock().unwrap().clone();
    assert!(
        !asked
            .iter()
            .any(|line| line.contains("read%3A") || line.contains("!read:")),
        "a read the homeserver has is not written again: {asked:?}"
    );
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// Another device read the room further, on an event not held here. Mark
/// as Read stays there once the homeserver says where that is, also past
/// a page of its history with nothing in it; where it takes too long,
/// the read goes out as it is, and the further one is put back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_does_not_move_another_devices_further_read_back() {
    const ROOM: &str = "!hall:example.org";
    for slow in [false, true] {
        let targets = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (account, active, dir, _) = signed_in({
            let targets = targets.clone();
            move |received: &Received| {
                if brings_rooms(received) {
                    let mut hall = room(vec![message("$one")]);
                    read_to(&mut hall, "$further");
                    return rooms(json!({ ROOM: hall }));
                }
                if received.path.contains("/context/") {
                    if slow {
                        std::thread::sleep(2 * super::KEEP_READ_WITHIN);
                    }
                    return Some((
                        200,
                        json!({
                            "event": message("$one"), "events_before": [],
                            "events_after": [], "state": [], "start": "s", "end": "t1",
                        }),
                    ));
                }
                if received.path.ends_with("/messages") {
                    return Some((
                        200,
                        match received.target.contains("from=t1") {
                            true => json!({ "start": "t1", "end": "t2", "chunk": [] }),
                            false => json!({ "start": "t2", "chunk": [message("$further")] }),
                        },
                    ));
                }
                if received.path.ends_with("/read_markers") {
                    targets
                        .lock()
                        .unwrap()
                        .push(received.body["m.fully_read"].clone());
                    return Some((200, json!({})));
                }
                None
            }
        })
        .await;
        brought(&active, &[ROOM]).await;
        active.mark_room_read(one(ROOM)).await.unwrap();
        let expected = match slow {
            true => vec![json!("$one"), json!("$further")],
            false => vec![json!("$further")],
        };
        assert_eq!(*targets.lock().unwrap(), expected, "slow: {slow}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Another device's receipt is on an event not held here, and the room's
/// history was just asked for in vain, so the homeserver is not asked again
/// for a while. A read the page makes on its own waits for that: given up,
/// it would show the room unread until the page tries again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_waits_while_the_rooms_history_cannot_be_asked_for() {
    const ROOM: &str = "!hall:example.org";
    let (account, active, dir, log) = signed_in(move |received: &Received| {
        if brings_rooms(received) {
            let mut hall = room(vec![message("$one")]);
            read_to(&mut hall, "$further");
            return rooms(json!({ ROOM: hall }));
        }
        if received.path.contains("/context/") {
            return Some((
                200,
                json!({
                    "event": message("$one"), "events_before": [],
                    "events_after": [message("$further")], "state": [],
                }),
            ));
        }
        received
            .path
            .ends_with("/read_markers")
            .then(|| (200, json!({})))
    })
    .await;
    brought(&active, &[ROOM]).await;
    let asked = |what: &str| {
        let log = log.lock().unwrap();
        log.iter().filter(|line| line.contains(what)).count()
    };
    let failed = Walk::of_history(&active.user_id, &RoomId::parse(ROOM).unwrap()).await;
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    drop(failed);
    active
        .mark_read(seen(ROOM, "$one"))
        .await
        .expect("the read waits");
    assert_eq!(asked("/context/"), 1, "placed once the pause is over");
    assert_eq!(asked("/read_markers"), 0, "the further read stands");
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// A read the page makes on its own, up to a message that was seen.
fn seen(room_id: &str, event_id: &str) -> MarkReadParams {
    MarkReadParams {
        room_id: room_id.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        private: false,
        up_to: Some(event_id.to_owned()),
        seen_ago: None,
    }
}

/// The read of a message seen waits for the homeserver, and the user marks
/// the room unread meanwhile: the read leaves that mark, and the next one
/// clears it with one request.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mark_set_while_a_message_seen_is_read_stays() {
    const ROOM: &str = "!hall:example.org";
    let busy = Arc::new(AtomicBool::new(true));
    let refused = Arc::new(tokio::sync::Notify::new());
    let cleared = Arc::new(AtomicUsize::new(0));
    let (account, active, dir, _) = signed_in({
        let (busy, refused, cleared) = (busy.clone(), refused.clone(), cleared.clone());
        move |received: &Received| {
            if brings_rooms(received) {
                let mut hall = room(vec![message("$one")]);
                marked_unread(&mut hall);
                return rooms(json!({ ROOM: hall }));
            }
            if received.path.ends_with("/read_markers") && busy.load(Ordering::SeqCst) {
                refused.notify_one();
                return Some((502, json!({ "errcode": "M_UNKNOWN", "error": "busy" })));
            }
            if received.path.ends_with(MARKED_UNREAD) && received.body["unread"] == false {
                cleared.fetch_add(1, Ordering::SeqCst);
            }
            (received.method != "GET").then_some((200, json!({})))
        }
    })
    .await;
    brought(&active, &[ROOM]).await;
    let reading = tokio::spawn({
        let active = active.clone();
        async move { active.mark_read(seen(ROOM, "$one")).await }
    });
    refused.notified().await;
    active
        .set_account_data(SetAccountDataParams {
            room_id: Some(ROOM.to_owned()),
            event_type: MARKED_UNREAD.to_owned(),
            content: json!({ "unread": true }),
        })
        .await
        .unwrap();
    busy.store(false, Ordering::SeqCst);
    reading.await.unwrap().unwrap();
    assert_eq!(
        cleared.load(Ordering::SeqCst),
        0,
        "the newer mark is cleared"
    );
    active.mark_read(seen(ROOM, "$one")).await.unwrap();
    assert_eq!(cleared.load(Ordering::SeqCst), 1);
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// A read that failed goes out again late, and the room was marked unread
/// since its message was seen, here or on another device: it is read, and
/// stays marked. A mark that was there before is cleared, also when the
/// homeserver tells of it again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_late_read_leaves_a_mark_set_since_its_message_was_seen() {
    const ROOM: &str = "!hall:example.org";
    for marked in ["elsewhere", "here", "before"] {
        let cleared = Arc::new(AtomicUsize::new(0));
        let (account, active, dir, log) = signed_in({
            let (cleared, syncs) = (cleared.clone(), AtomicUsize::new(0));
            move |received: &Received| {
                if brings_rooms(received) {
                    let first = syncs.fetch_add(1, Ordering::SeqCst) == 0;
                    let mut hall = room(vec![message(if first { "$one" } else { "$two" })]);
                    hall["timeline"]["limited"] = json!(first);
                    if marked == "before" || (marked == "elsewhere" && !first) {
                        marked_unread(&mut hall);
                    }
                    return rooms(json!({ ROOM: hall }));
                }
                if received.path.ends_with(MARKED_UNREAD) && received.body["unread"] == false {
                    cleared.fetch_add(1, Ordering::SeqCst);
                }
                (received.method != "GET").then_some((200, json!({})))
            }
        })
        .await;
        brought(&active, &[ROOM]).await;
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let saw = std::time::Instant::now();
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        brought(&active, &[ROOM]).await;
        if marked == "here" {
            let mark = SetAccountDataParams {
                room_id: Some(ROOM.to_owned()),
                event_type: MARKED_UNREAD.to_owned(),
                content: json!({ "unread": true }),
            };
            active.set_account_data(mark).await.unwrap();
        }
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        let late = MarkReadParams {
            seen_ago: Some(saw.elapsed().as_millis() as u64),
            ..seen(ROOM, "$one")
        };
        // The room takes longer to open than the mark is old.
        let held = active.timelines.hold().await;
        let reading = tokio::spawn({
            let active = active.clone();
            async move { active.mark_read(late).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(600)).await;
        drop(held);
        reading.await.unwrap().unwrap();
        let read = |line: &&String| line.contains("read_markers") || line.contains("/receipt/");
        assert!(
            log.lock().unwrap().iter().any(|line| read(&line)),
            "{marked}: not read"
        );
        let expected = usize::from(marked == "before");
        assert_eq!(cleared.load(Ordering::SeqCst), expected, "{marked}");
        if marked != "before" {
            // With a message seen after it, the mark goes.
            active.mark_read(seen(ROOM, "$two")).await.unwrap();
            assert_eq!(cleared.load(Ordering::SeqCst), 1, "{marked}");
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// Another device marks the room unread while the read of a message seen
/// waits for the homeserver: the mark stays, and shows.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mark_set_elsewhere_while_a_message_seen_is_read_stays() {
    const ROOM: &str = "!hall:example.org";
    let busy = Arc::new(AtomicBool::new(true));
    let refused = Arc::new(tokio::sync::Notify::new());
    let cleared = Arc::new(AtomicUsize::new(0));
    let (account, active, dir, _) = signed_in({
        let (busy, refused, cleared) = (busy.clone(), refused.clone(), cleared.clone());
        let syncs = AtomicUsize::new(0);
        move |received: &Received| {
            if brings_rooms(received) {
                let sync = syncs.fetch_add(1, Ordering::SeqCst);
                let mut hall = room(vec![message(&format!("$sync-{sync}"))]);
                hall["timeline"]["limited"] = json!(sync == 0);
                let told = json!([{ "type": MARKED_UNREAD, "content": { "unread": false } }]);
                match sync {
                    0 | 2 => marked_unread(&mut hall),
                    _ => hall["account_data"]["events"] = told,
                }
                return rooms(json!({ ROOM: hall }));
            }
            if received.path.ends_with("/read_markers") && busy.load(Ordering::SeqCst) {
                refused.notify_one();
                return Some((502, json!({ "errcode": "M_UNKNOWN", "error": "busy" })));
            }
            if received.path.ends_with(MARKED_UNREAD) && received.body["unread"] == false {
                cleared.fetch_add(1, Ordering::SeqCst);
            }
            (received.method != "GET").then_some((200, json!({})))
        }
    })
    .await;
    brought(&active, &[ROOM]).await;
    let pause = || tokio::time::sleep(std::time::Duration::from_millis(300));
    pause().await;
    let reading = tokio::spawn({
        let active = active.clone();
        async move { active.mark_read(seen(ROOM, "$sync-0")).await }
    });
    refused.notified().await;
    // Another device reads the room, and marks it unread again.
    for _ in 0..2 {
        brought(&active, &[ROOM]).await;
        pause().await;
    }
    busy.store(false, Ordering::SeqCst);
    reading.await.unwrap().unwrap();
    assert_eq!(
        cleared.load(Ordering::SeqCst),
        0,
        "the newer mark is cleared"
    );
    let hall = active.client.get_room(&RoomId::parse(ROOM).unwrap());
    let hall = hall.unwrap();
    let counting = active.book.count(&hall, &active.rules()).await;
    assert!(counting.marked_unread.unwrap_or(hall.is_marked_unread()));
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// The homeserver refuses a room's reads for good: what the user has seen
/// there stays read here, so that the badge does not come back with each
/// try, and the page is told once. Mark as Read is taken back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_refused_for_good_does_not_bring_the_badge_back() {
    const ROOM: &str = "!hall:example.org";
    let (account, active, dir, log) = signed_in(move |received: &Received| {
        if brings_rooms(received) {
            return rooms(json!({ ROOM: room(vec![message("$one")]) }));
        }
        (received.method != "GET").then(|| {
            (
                403,
                json!({ "errcode": "M_FORBIDDEN", "error": "read-only" }),
            )
        })
    })
    .await;
    brought(&active, &[ROOM]).await;
    let hall = active
        .client
        .get_room(&RoomId::parse(ROOM).unwrap())
        .unwrap();
    let unread = async || {
        let counting = active.book.count(&hall, &active.rules()).await;
        counting.entries.len()
    };
    assert_eq!(unread().await, 1);
    let error = active.mark_room_read(one(ROOM)).await.unwrap_err();
    assert_eq!(error.matrix.unwrap().status, 403);
    assert_eq!(unread().await, 1, "a refused Mark as Read stands");

    let error = active.mark_read(seen(ROOM, "$one")).await.unwrap_err();
    assert_eq!(error.matrix.unwrap().status, 403);
    assert_eq!(unread().await, 0, "the message seen shows unread again");
    let asked = log.lock().unwrap().clone();
    let reads = asked.iter().filter(|line| line.contains("read_markers"));
    assert_eq!(reads.count(), 2, "{asked:?}");
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// Mark as Read of a list of rooms, more of them than are looked up at once:
/// a message that comes to a room before its turn was not there when the
/// user asked, and stays unread.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_room_looked_up_late_is_read_up_to_what_was_there() {
    const FIRST: [&str; super::LOOKUPS] = [
        "!first1:example.org",
        "!first2:example.org",
        "!first3:example.org",
        "!first4:example.org",
    ];
    const LATE: &str = "!late:example.org";
    let held = Arc::new(AtomicBool::new(true));
    let looked = Arc::new(tokio::sync::Semaphore::new(0));
    let syncs = Arc::new(AtomicUsize::new(0));
    let targets = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (account, active, dir, _) = signed_in({
        let (held, looked) = (held.clone(), looked.clone());
        let targets = targets.clone();
        move |received: &Received| {
            if brings_rooms(received) {
                if syncs.fetch_add(1, Ordering::SeqCst) > 0 {
                    let mut late = room(vec![message("$new")]);
                    late["timeline"]["limited"] = json!(false);
                    let (status, mut answer) = rooms(json!({ LATE: late })).unwrap();
                    answer["next_batch"] = json!("s2");
                    return Some((status, answer));
                }
                // Only a reply of a thread is held of each.
                let mut reply = message("$reply");
                reply["content"]["m.relates_to"] =
                    json!({ "rel_type": "m.thread", "event_id": "$root" });
                let mut all = serde_json::Map::new();
                for room_id in FIRST.into_iter().chain([LATE]) {
                    all.insert(room_id.to_owned(), room(vec![reply.clone()]));
                }
                return rooms(Value::Object(all));
            }
            if received.path.ends_with("/messages") {
                looked.add_permits(1);
                while held.load(Ordering::SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(5));
                }
                return Some((
                    200,
                    json!({ "start": "before", "chunk": [message("$main")] }),
                ));
            }
            if received.path.ends_with("/read_markers") && received.path.contains("late") {
                let target = received.body["m.fully_read"].clone();
                targets.lock().unwrap().push(target);
            }
            (received.method != "GET").then_some((200, json!({})))
        }
    })
    .await;
    let all: Vec<&str> = FIRST.into_iter().chain([LATE]).collect();
    brought(&active, &all).await;
    let reading = tokio::spawn({
        let active = active.clone();
        async move { active.mark_rooms_read(list(&all)).await }
    });
    let _ = looked.acquire_many(FIRST.len() as u32).await.unwrap();
    let synced = active.client.sync_once(SyncSettings::default()).await;
    let late = active
        .client
        .get_room(&RoomId::parse(LATE).unwrap())
        .unwrap();
    let (cache, _handles) = crate::util::room_event_cache(&late).await.unwrap();
    let came = async {
        let newest = |event: &matrix_sdk::deserialized_responses::TimelineEvent| {
            Some(event.event_id().is_some_and(|id| id == "$new"))
        };
        while cache.rfind_map_event_in_memory_by(newest).await.unwrap() != Some(true) {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    };
    let came = tokio::time::timeout(std::time::Duration::from_secs(20), came).await;
    held.store(false, Ordering::SeqCst);
    synced.unwrap();
    came.expect("the new message");
    assert!(reading.await.unwrap().is_empty());
    assert_eq!(*targets.lock().unwrap(), [json!("$main")]);
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}

/// The page asks for the read of the same message again while no sync has
/// brought the first one back yet: it is written once. Asked for much later,
/// with the marker still elsewhere (another device moved it), it is written
/// again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_just_written_is_not_written_again() {
    const ROOM: &str = "!hall:example.org";
    let (account, active, dir, log) = signed_in(move |received: &Received| {
        if brings_rooms(received) {
            return rooms(json!({ ROOM: room(vec![message("$one"), message("$two")]) }));
        }
        let read = received.path.ends_with("/read_markers") || received.path.contains("/receipt/");
        read.then(|| (200, json!({})))
    })
    .await;
    brought(&active, &[ROOM]).await;
    let read = |up_to: &str| MarkReadParams {
        room_id: ROOM.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        private: false,
        up_to: Some(up_to.to_owned()),
        seen_ago: None,
    };
    let written = || {
        let log = log.lock().unwrap();
        let read = |line: &&String| line.contains("/read_markers") || line.contains("/receipt/");
        log.iter().filter(read).count()
    };
    active.mark_read(read("$one")).await.unwrap();
    let once = written();
    assert!(once > 0);
    active.mark_read(read("$one")).await.unwrap();
    assert_eq!(written(), once, "the same read again");
    active.mark_read(read("$two")).await.unwrap();
    let twice = written();
    assert!(twice > once, "a newer message");
    active.timelines.forget_when_read_was_written();
    active.mark_read(read("$two")).await.unwrap();
    assert!(written() > twice, "much later");
    account.shutdown().await;
    let _ = std::fs::remove_dir_all(dir);
}
