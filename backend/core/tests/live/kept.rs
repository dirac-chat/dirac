//! What the homeserver did not take before Dirac was closed.

use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use super::{
    support::{Seen, tokio, wait_closed},
    *,
};
use dirac_protocol::rooms::SetPinnedParams;
use matrix_sdk::reqwest::Method;

/// A room read, marked as not unread any more, and a message pinned, while
/// the homeserver refuses all three until the app is closed: the next start
/// shows them from its first moment on, with the homeserver still refusing,
/// and finishes each once, the pin on the list someone else changed since.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_taken_before_the_close_is_finished_at_the_next_start() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let away = Arc::new(AtomicBool::new(false));
    // The writes the homeserver was not given, and those it was.
    let writes = Arc::new([Mutex::new(Vec::<String>::new()), Mutex::default()]);
    let proxy = Proxy::start(&homeserver, {
        let (away, writes) = (away.clone(), writes.clone());
        move |seen: &Seen<'_>| {
            let read = seen.path.ends_with("/read_markers");
            let mark = seen.path.ends_with("/m.marked_unread");
            let pin = seen.method == "PUT" && seen.path.contains("/m.room.pinned_events");
            if !(read || mark || pin) {
                return Verdict::Forward;
            }
            let refused = away.load(SeqCst);
            let kind = [("read", read), ("mark", mark), ("pin", pin)];
            let kind = kind.into_iter().find(|(_, is)| *is).unwrap().0;
            writes[usize::from(!refused)]
                .lock()
                .unwrap()
                .push(kind.to_owned());
            match refused {
                true => Verdict::Answer(502, json!({})),
                false => Verdict::Forward,
            }
        }
    })
    .await;
    let refused = |kind: &str| writes[0].lock().unwrap().iter().any(|one| one == kind);
    let taken = || {
        let mut taken = writes[1].lock().unwrap().clone();
        taken.sort();
        taken
    };

    let friend = OtherClient::login(&homeserver, &accounts[1]).await;
    let dir = data_dir("kept-acts");
    let mut backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let made = json!({
        "name": "Kept", "preset": "public_chat",
        "power_level_content_override": { "events": { "m.room.pinned_events": 0 } },
    });
    let made = friend.ask(Method::POST, "/createRoom", made).await;
    let room_id = made["room_id"].as_str().unwrap().to_owned();
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let join = JoinParams {
        id_or_alias: room_id.clone(),
        via: Vec::new(),
    };
    ui.request::<p::RoomJoin>(Some(&me), join).await;
    let path = format!("/rooms/{}", urlencode(&room_id));
    let mut events = Vec::new();
    for text in ["one", "two"] {
        let send = format!("{path}/send/m.room.message/{text}");
        let content = json!({ "msgtype": "m.text", "body": text });
        let sent = friend.ask(Method::PUT, &send, content).await;
        events.push(sent["event_id"].as_str().unwrap().to_owned());
    }
    let (first, latest) = (&events[0], &events[1]);
    ui.wait(rooms, "two unread messages", |r| {
        (r.keyed.get(&room_id)?["unread"]["messages"] == 2).then_some(())
    })
    .await;
    let mark = SetAccountDataParams {
        room_id: Some(room_id.clone()),
        event_type: "m.marked_unread".to_owned(),
        content: json!({ "unread": true }),
    };
    ui.request::<p::AccountSetData>(Some(&me), mark).await;
    // Let the room's record be written.
    ui.pump_for(Duration::from_secs(3)).await;

    away.store(true, SeqCst);
    writes[1].lock().unwrap().clear();
    let read = MarkRoomReadParams {
        room_id: room_id.clone(),
        private: false,
        main_only: false,
        keep_marked_unread: false,
    };
    ui.start::<p::RoomMarkRead>(Some(&me), read);
    let pin = SetPinnedParams {
        room_id: room_id.clone(),
        event_id: latest.clone(),
        pinned: true,
    };
    ui.start::<p::RoomSetPinned>(Some(&me), pin);
    ui.until("all three to be refused", |_| {
        (refused("read") && refused("mark") && refused("pin")).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    wait_closed(&dir).await;

    let pins = format!("{path}/state/m.room.pinned_events/");
    let theirs = json!({ "pinned": [first] });
    friend.ask(Method::PUT, &pins, theirs).await;

    backend = start(&dir).await;
    ui = Ui::connect(&backend);
    let started = Instant::now();
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let params = RoomParams {
        room_id: room_id.clone(),
    };
    let room = ui.subscribe::<p::RoomStream>(Some(&me), params).await;
    let mut looks = 0;
    let mut pinned = Value::Null;
    while started.elapsed() < Duration::from_secs(5) {
        ui.pump(Duration::from_millis(20)).await;
        if let Some(shown) = ui.replica(rooms).keyed.get(&room_id) {
            let unread = &shown["unread"];
            assert_eq!(unread["messages"], 0, "unread again: {unread}");
            assert_eq!(unread["dot"], false, "unread again: {unread}");
            assert_eq!(unread["markedUnread"], false, "marked again: {unread}");
        }
        let details = &ui.replica(room).value;
        if details.is_object() {
            looks += 1;
            pinned = details["pinnedEventIds"].clone();
            let mine = pinned.as_array().unwrap().iter().any(|id| id == latest);
            assert!(mine, "the pin is not there: {pinned}");
            if details["fullyReadPending"] != true {
                assert_eq!(details["fullyReadEventId"], *latest);
            }
        }
    }
    assert!(looks > 0, "the room was not shown");
    assert_eq!(pinned, json!([first, latest]));
    assert_eq!(taken(), Vec::<String>::new());

    away.store(false, SeqCst);
    ui.until("all three to be taken", |_| {
        (taken() == ["mark", "pin", "read"]).then_some(())
    })
    .await;
    ui.pump_for(Duration::from_secs(3)).await;
    assert_eq!(taken(), ["mark", "pin", "read"], "once is enough");
    let there = friend.ask(Method::GET, &pins, json!({})).await;
    assert_eq!(there["pinned"], json!([first, latest]));
    let raw = OtherClient::login(&homeserver, &accounts[0]).await;
    let marker = format!("/user/{}{path}/account_data/m.fully_read", urlencode(&me));
    let marker = raw.ask(Method::GET, &marker, json!({})).await;
    assert_eq!(marker["event_id"], *latest);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
