//! Two people in an encrypted direct chat: what one reads goes out at once,
//! clears the room, and shows to the other, whatever the newest event is.

use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use super::{
    CreateRoomParams, Empty, Focus, JoinParams, MarkReadParams, OtherClient, Proxy, SendParams, Ui,
    Value, Verdict, data_dir, json, json_of, live, live_timeline, login, p, send_now, tokio,
};
use crate::support;
use dirac_protocol::{
    rooms::{MarkRoomReadParams, SetAccountDataParams},
    timeline::{EditParams, ReactParams, RedactParams},
};

/// Every read request a device made, when it went to the homeserver, with
/// the homeserver's answer.
type Wire = Arc<Mutex<Vec<(Instant, String, Value, u16, Value)>>>;

/// How long a read took the device itself: until its first write went to the
/// homeserver, or until it answered if it wrote nothing. What the homeserver
/// takes after that is its own, and slow under load.
fn own_part(wire: &Wire, asked: Instant, took: Duration) -> Duration {
    let wire = wire.lock().unwrap();
    wire.iter()
        .filter(|(at, ..)| *at >= asked)
        .map(|(at, ..)| *at - asked)
        .min()
        .unwrap_or(took)
}

async fn recording(homeserver: &str, wire: Wire) -> Proxy {
    Proxy::start(homeserver, move |request| {
        if request.path.ends_with("/read_markers") || request.path.contains("/receipt/") {
            let (wire, path, body) = (wire.clone(), request.path.to_owned(), request.body.clone());
            let sent = Instant::now();
            return Verdict::Edit(Box::new(move |status, answer| {
                wire.lock()
                    .unwrap()
                    .push((sent, path, body, status, answer.clone()));
                (status, answer)
            }));
        }
        Verdict::Forward
    })
    .await
}

struct Chat {
    ui: Ui,
    me: String,
    other: String,
    room_id: String,
    rooms: u32,
    others_rooms: u32,
    mine: u32,
    theirs: u32,
    wire: Wire,
    faults: Vec<String>,
}

impl Chat {
    async fn say(&mut self, from: &str, content: Value) {
        self.ui
            .request::<p::TimelineSend>(
                Some(from),
                SendParams {
                    room_id: self.room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    content,
                    event_type: None,
                    txn_id: None,
                    reply_to: None,
                },
            )
            .await;
    }

    async fn text(&mut self, from: &str, body: &str) -> String {
        self.say(from, json!({ "msgtype": "m.text", "body": body }))
            .await;
        // On both screens.
        let mut id = String::new();
        for stream in [self.mine, self.theirs] {
            id = self
                .ui
                .wait(stream, &format!("{body:?} on screen"), |r| {
                    super::messages(&r.list)
                        .into_iter()
                        .find(|(_, text)| *text == body)
                        .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
                })
                .await;
        }
        id
    }

    fn newest(&self, stream: u32) -> Option<Value> {
        self.ui
            .replica(stream)
            .list
            .iter()
            .rev()
            .find(|item| item["kind"] == "event" && item["eventId"].is_string())
            .cloned()
    }

    /// Reads the room as the page does once the newest row is seen, and
    /// checks all that has to come of it.
    async fn on_screen(&mut self, what: &str, event_id: &str) {
        let asked = Instant::now();
        for stream in [self.mine, self.theirs] {
            self.ui
                .wait(stream, what, |r| {
                    r.list
                        .iter()
                        .any(|item| item["eventId"] == event_id)
                        .then_some(())
                })
                .await;
        }
        eprintln!("[{what}] on screen after {:?}", asked.elapsed());
    }

    async fn read(&mut self, what: &str, reader_is_me: bool) {
        let (reader, stream, rooms, partner) = if reader_is_me {
            (self.me.clone(), self.mine, self.rooms, self.theirs)
        } else {
            (
                self.other.clone(),
                self.theirs,
                self.others_rooms,
                self.mine,
            )
        };
        super::pump_for(&mut self.ui, Duration::from_millis(700)).await;
        let Some(newest) = self.newest(stream) else {
            self.faults.push(format!("{what}: nothing on screen"));
            return;
        };
        let up_to = newest["eventId"].as_str().unwrap().to_owned();
        self.wire.lock().unwrap().clear();
        let asked = Instant::now();
        let answer = self
            .ui
            .try_request::<p::TimelineMarkRead>(
                Some(&reader),
                MarkReadParams {
                    room_id: self.room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    private: false,
                    up_to: Some(up_to.clone()),
                    seen_ago: None,
                },
            )
            .await;
        let took = asked.elapsed();
        let own = own_part(&self.wire, asked, took);
        let wire: Vec<String> = self
            .wire
            .lock()
            .unwrap()
            .iter()
            .map(|(at, path, body, status, answer)| {
                format!(
                    "    +{:?} {} {body} -> {status} {answer}",
                    at.saturating_duration_since(asked),
                    path.rsplit_once("/rooms/")
                        .map_or(&**path, |(_, rest)| rest)
                )
            })
            .collect();
        eprintln!("[{what}] read in {took:?}: {answer:?}\n{}", wire.join("\n"));
        if let Err(error) = &answer {
            self.faults.push(format!("{what}: refused: {error:?}"));
        }
        if own > Duration::from_secs(1) {
            self.faults
                .push(format!("{what}: the read took {own:?} before its write"));
        }
        let room_id = self.room_id.clone();
        self.cleared(what, rooms, &room_id).await;
        // The partner sees it on the newest row.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let row = self.newest(partner);
            let seen = row.as_ref().is_some_and(|row| {
                row["sender"]["userId"] == reader.as_str()
                    || row["receipts"]
                        .as_array()
                        .is_some_and(|all| all.iter().any(|r| r["userId"] == reader.as_str()))
            });
            if seen {
                break;
            }
            if Instant::now() > deadline {
                let rows: Vec<String> = self
                    .ui
                    .replica(partner)
                    .list
                    .iter()
                    .rev()
                    .filter(|item| item["kind"] == "event")
                    .take(5)
                    .map(|item| {
                        format!(
                            "{} {} {}",
                            item["eventId"], item["body"]["t"], item["receipts"]
                        )
                    })
                    .collect();
                self.faults.push(format!(
                    "{what}: the other side sees no read marker at the newest row: {rows:#?}"
                ));
                break;
            }
            super::pump_for(&mut self.ui, Duration::from_millis(100)).await;
        }
    }

    async fn cleared(&mut self, what: &str, rooms: u32, room_id: &str) {
        let asked = Instant::now();
        loop {
            let unread = &self.ui.replica(rooms).keyed[room_id]["unread"];
            if unread["messages"] == 0 && unread["notifications"] == 0 && unread["dot"] == false {
                eprintln!("[{what}] cleared after {:?}", asked.elapsed());
                break;
            }
            if asked.elapsed() > Duration::from_secs(8) {
                let unread = unread.clone();
                self.faults.push(format!("{what}: still unread: {unread}"));
                break;
            }
            super::pump_for(&mut self.ui, Duration::from_millis(100)).await;
        }
    }

    /// Mark as Read in the room's menu.
    async fn mark(&mut self, what: &str) {
        let me = self.me.clone();
        self.wire.lock().unwrap().clear();
        let asked = Instant::now();
        let answer = self
            .ui
            .try_request::<p::RoomMarkRead>(
                Some(&me),
                MarkRoomReadParams {
                    room_id: self.room_id.clone(),
                    private: false,
                    main_only: false,
                    keep_marked_unread: false,
                },
            )
            .await;
        eprintln!(
            "[{what}] marked in {:?}: {answer:?} {:?}",
            asked.elapsed(),
            self.wire
                .lock()
                .unwrap()
                .iter()
                .map(|w| (&w.1, &w.2, w.3))
                .collect::<Vec<_>>()
        );
        if let Err(error) = &answer {
            self.faults.push(format!("{what}: refused: {error:?}"));
        }
        let room_id = self.room_id.clone();
        self.cleared(what, self.rooms, &room_id).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_direct_chat_is_read_at_once_whatever_is_newest() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let wire = Wire::default();
    let proxy = recording(&homeserver, wire.clone()).await;
    let backend = support::start_alone(&data_dir("reads")).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let other = login(&mut ui, &proxy.url, &accounts[3]).await;
    let elsewhere = OtherClient::login(&homeserver, &accounts[3]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let others_rooms = ui.subscribe::<p::Rooms>(Some(&other), Empty {}).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&other),
            CreateRoomParams {
                request: json!({
                    "invite": [me], "is_direct": true, "preset": "trusted_private_chat",
                    "initial_state": [{
                        "type": "m.room.encryption", "state_key": "",
                        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                    }],
                }),
            },
        )
        .await
        .room_id;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: Vec::new(),
        },
    )
    .await;
    for stream in [rooms, others_rooms] {
        ui.wait(stream, "both in the room", |r| {
            let room = r.keyed.get(&room_id)?;
            (room["membership"] == "joined" && room["joinedCount"] == 2).then_some(())
        })
        .await;
    }
    let mine = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let theirs = ui
        .subscribe::<p::Timeline>(Some(&other), live_timeline(&room_id))
        .await;
    let mut chat = Chat {
        ui,
        me: me.clone(),
        other: other.clone(),
        room_id: room_id.clone(),
        rooms,
        others_rooms,
        mine,
        theirs,
        wire,
        faults: Vec::new(),
    };

    let first = chat.text(&other, "hello").await;
    chat.read("a message", true).await;
    chat.text(&me, "hello to you").await;
    chat.read("the partner reads", false).await;
    chat.read("the own message last", true).await;
    for index in 0..4 {
        chat.text(&other, &format!("more {index}")).await;
        chat.read("a running chat, me", true).await;
        chat.text(&me, &format!("answer {index}")).await;
        chat.read("a running chat, the other", false).await;
    }

    // A reaction, an edit and a deletion of theirs come last.
    chat.text(&other, "to be changed").await;
    let their_row = chat.newest(theirs).unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    chat.ui
        .request::<p::TimelineReact>(
            Some(&other),
            ReactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: their_row.clone(),
                key: "👍".to_owned(),
                shortcode: None,
                join: None,
            },
        )
        .await;
    chat.read("a reaction last", true).await;
    chat.ui
        .request::<p::TimelineEdit>(
            Some(&other),
            EditParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: their_row.clone(),
                content: json!({ "msgtype": "m.text", "body": "changed" }),
                mentions: None,
                edit_id: None,
            },
        )
        .await;
    chat.read("an edit last", true).await;
    chat.ui
        .request::<p::TimelineRedact>(
            Some(&other),
            RedactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: their_row,
                reason: None,
            },
        )
        .await;
    chat.read("a deletion last", true).await;

    // Nothing can open this one.
    let sealed = json!({
        "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "AwgAEnACgAkLmt6qF84IK",
        "device_id": "ELSEWHERE", "sender_key": "c2VuZGVy",
        "session_id": "a-session-nobody-has",
    });
    let id = send_now(
        &mut chat.ui,
        &other,
        &room_id,
        "m.room.encrypted",
        sealed.clone(),
    )
    .await;
    chat.on_screen("an undecryptable message", &id).await;
    chat.read("an undecryptable message last", true).await;
    let id = send_now(
        &mut chat.ui,
        &other,
        &room_id,
        "m.room.encrypted",
        sealed.clone(),
    )
    .await;
    chat.on_screen("a second undecryptable message", &id).await;
    chat.mark("mark: an undecryptable message").await;

    // A change of state, and an event no client shows.
    let topic = json_of(
        elsewhere
            .http
            .put(format!(
                "{homeserver}/_matrix/client/v3/rooms/{room_id}/state/m.room.topic"
            ))
            .bearer_auth(&elsewhere.token)
            .header("Content-Type", "application/json")
            .body(json!({ "topic": "about" }).to_string())
            .send()
            .await
            .unwrap(),
    )
    .await;
    chat.on_screen("a topic", topic["event_id"].as_str().unwrap())
        .await;
    chat.read("a change of state last", true).await;
    send_now(
        &mut chat.ui,
        &other,
        &room_id,
        "chat.dirac.test.hidden",
        json!({ "a": 1 }),
    )
    .await;
    chat.read("a hidden event last", true).await;

    // The partner reads with another client: a receipt for no thread, and
    // one for the main thread.
    partner_elsewhere(&mut chat, &homeserver, &elsewhere).await;

    // Replies in a thread, newest of all, on either side.
    let reply = |body: &str| {
        json!({
            "msgtype": "m.text", "body": body,
            "m.relates_to": {
                "rel_type": "m.thread", "event_id": first,
                "is_falling_back": true, "m.in_reply_to": { "event_id": first },
            },
        })
    };
    let before = chat.text(&other, "before the thread").await;
    chat.read("before the thread", true).await;
    chat.say(&other, reply("in the thread")).await;
    // Here, or the mark is made before it and rightly leaves it unread.
    let rooms = chat.rooms;
    chat.ui
        .wait(rooms, "the reply in the thread to count", |r| {
            (r.keyed[&room_id]["unread"]["messages"] == 1).then_some(())
        })
        .await;
    super::pump_for(&mut chat.ui, Duration::from_secs(1)).await;
    chat.mark("mark: a thread reply last").await;
    let row = chat.newest(theirs).unwrap();
    if row["eventId"] != before.as_str()
        || !row["receipts"]
            .as_array()
            .is_some_and(|all| all.iter().any(|r| r["userId"] == me.as_str()))
    {
        chat.faults.push(format!(
            "a read of a thread reply takes the read marker away: {} {}",
            row["eventId"], row["receipts"]
        ));
    }
    chat.text(&other, "after the thread").await;
    chat.read("after the thread", true).await;
    chat.say(&me, reply("my reply in the thread")).await;
    super::pump_for(&mut chat.ui, Duration::from_secs(1)).await;
    chat.read("my own thread reply last", true).await;
    chat.mark("mark: my own thread reply last").await;

    // Away while much is written: a gap above the newest messages.
    chat.read("before the gap", true).await;
    backend.set_background(true);
    super::pump_for(&mut chat.ui, Duration::from_secs(2)).await;
    let mut id = String::new();
    for index in 0..60 {
        id = put_event_as(&elsewhere, &room_id, &sealed, index).await;
    }
    backend.set_background(false);
    chat.on_screen("the newest after the gap", &id).await;
    let gaps = chat
        .ui
        .replica(mine)
        .list
        .iter()
        .filter(|item| item["gapBefore"] == true)
        .count();
    eprintln!("gaps on my screen: {gaps}");
    chat.read("after a gap", true).await;
    chat.text(&other, "after the gap").await;
    chat.read("a message after the gap", true).await;

    let faults = std::mem::take(&mut chat.faults);
    assert!(
        faults.is_empty(),
        "{} faults:\n{}",
        faults.len(),
        faults.join("\n")
    );
}

/// The partner reads with another client the moment a message is there: a
/// receipt for no thread, and one for the main thread.
async fn partner_elsewhere(chat: &mut Chat, homeserver: &str, elsewhere: &OtherClient) {
    let (me, mine, room_id) = (chat.me.clone(), chat.mine, chat.room_id.clone());
    for body in [json!({}), json!({ "thread_id": "main" })] {
        let id = chat.text(&me, &format!("seen elsewhere {body}")).await;
        let answer = json_of(
            elsewhere
                .http
                .post(format!(
                    "{homeserver}/_matrix/client/v3/rooms/{room_id}/receipt/m.read/{id}"
                ))
                .bearer_auth(&elsewhere.token)
                .header("Content-Type", "application/json")
                .body(body.to_string())
                .send()
                .await
                .unwrap(),
        )
        .await;
        eprintln!("[{body}] {id}: {answer}");
        super::pump_for(&mut chat.ui, Duration::from_secs(6)).await;
        let row = chat.newest(mine).unwrap();
        eprintln!("[{body}] {} {}", row["eventId"], row["receipts"]);
        if !row["receipts"]
            .as_array()
            .is_some_and(|all| !all.is_empty())
        {
            chat.faults
                .push(format!("a receipt {body} by another client does not show"));
        }
    }
}

async fn put_event_as(
    writer: &OtherClient,
    room_id: &str,
    content: &Value,
    index: usize,
) -> String {
    let txn = format!("reads-away-{}-{index}", std::process::id());
    json_of(
        writer
            .http
            .put(format!(
                "{}/_matrix/client/v3/rooms/{room_id}/send/m.room.encrypted/{txn}",
                writer.homeserver
            ))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(content.to_string())
            .send()
            .await
            .expect("the writer can send"),
    )
    .await["event_id"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// A fresh sign-in to an account that read a long direct chat with other
/// clients, which left receipts of every kind behind: a message that comes
/// while the room is open is counted at once and read at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_long_direct_chat_read_by_other_clients_is_read_here() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 8, "this test needs eight accounts");
    let my_old = OtherClient::login(&homeserver, &accounts[6]).await;
    let other = OtherClient::login(&homeserver, &accounts[7]).await;
    let post = async |who: &OtherClient, path: &str, body: Value| {
        json_of(
            who.http
                .post(format!("{homeserver}/_matrix/client/v3/{path}"))
                .bearer_auth(&who.token)
                .header("Content-Type", "application/json")
                .body(body.to_string())
                .send()
                .await
                .unwrap(),
        )
        .await
    };
    let created = post(
        &other,
        "createRoom",
        json!({ "invite": [my_old.user_id], "is_direct": true, "preset": "trusted_private_chat",
            "initial_state": [{ "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" } }] }),
    )
    .await;
    let room_id = created["room_id"].as_str().unwrap().to_owned();
    my_old.join(&room_id).await;
    let run = std::process::id();
    let send = async |who: &OtherClient, n: usize, thread: Option<&str>| -> String {
        // Nothing here can open these, so the homeserver is asked for its
        // counts all along.
        let mut content = json!({
            "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "AwgAEnACgAkLmt6qF84IK",
            "device_id": "ELSEWHERE", "sender_key": "c2VuZGVy", "session_id": "nobody-has",
        });
        if let Some(root) = thread {
            content["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": root });
        }
        json_of(
            who.http
                .put(format!(
                    "{homeserver}/_matrix/client/v3/rooms/{room_id}/send/m.room.encrypted/long-{run}-{n}"
                ))
                .bearer_auth(&who.token)
                .header("Content-Type", "application/json")
                .body(content.to_string())
                .send()
                .await
                .unwrap(),
        )
        .await["event_id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let receipt = async |kind: &str, event: &str, body: Value| {
        post(
            &my_old,
            &format!("rooms/{room_id}/receipt/{kind}/{event}"),
            body,
        )
        .await;
    };
    let mut faults = Vec::new();
    let mut n = 0;
    let mut last = String::new();
    let mut next = async |who: &OtherClient, thread: Option<&str>| {
        n += 1;
        send(who, n, thread).await
    };
    for index in 0..60 {
        last = next(if index % 3 == 0 { &my_old } else { &other }, None).await;
    }
    let root = last.clone();
    let reply = next(&other, Some(&root)).await;
    next(&other, Some(&root)).await;
    receipt("m.read", &reply, json!({ "thread_id": root })).await;
    for _ in 0..60 {
        last = next(&other, None).await;
    }
    receipt("m.read.private", &last, json!({})).await;
    receipt("m.read", &last, json!({ "thread_id": "main" })).await;
    receipt("m.read", &last, json!({})).await;

    let wire = Wire::default();
    let proxy = recording(&homeserver, wire.clone()).await;
    let backend = support::start_alone(&data_dir("reads-long")).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[6]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    super::pump_for(&mut ui, Duration::from_secs(5)).await;
    for round in 0..6 {
        let event = next(&other, None).await;
        let at = Instant::now();
        ui.wait(timeline, "the message", |r| {
            r.list
                .iter()
                .any(|item| item["eventId"] == event.as_str())
                .then_some(())
        })
        .await;
        let shown = at.elapsed();
        // Every second message is read once its count is settled, which
        // must come; the others at once, as the page does.
        if round % 2 == 0 {
            let mut settled = None;
            while at.elapsed() < Duration::from_secs(20) {
                if ui.replica(rooms).keyed[&room_id]["unread"]["provisional"] != true {
                    settled = Some(at.elapsed());
                    break;
                }
                super::pump_for(&mut ui, Duration::from_millis(50)).await;
            }
            eprintln!("[{round}] shown after {shown:?}, settled after {settled:?}");
            if settled.is_none() {
                faults.push(format!("{round}: the count stays provisional"));
            }
        }
        let asked = Instant::now();
        let answer = ui
            .try_request::<p::TimelineMarkRead>(
                Some(&me),
                MarkReadParams {
                    room_id: room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    private: false,
                    up_to: Some(event.clone()),
                    seen_ago: None,
                },
            )
            .await;
        let own = own_part(&wire, asked, asked.elapsed());
        let written: Vec<_> = wire
            .lock()
            .unwrap()
            .drain(..)
            .map(|w| (w.1, w.2, w.3, w.4))
            .collect();
        eprintln!(
            "[{round}] read in {:?}: {answer:?} {written:?}",
            asked.elapsed()
        );
        if own > Duration::from_secs(1) {
            faults.push(format!("{round}: the read took {own:?} before its write"));
        }
        if let Err(error) = answer {
            faults.push(format!("{round}: refused {error:?}"));
        }
        let asked = Instant::now();
        loop {
            let unread = ui.replica(rooms).keyed[&room_id]["unread"].clone();
            if unread["messages"] == 0 && unread["notifications"] == 0 && unread["dot"] == false {
                eprintln!("[{round}] cleared after {:?}: {unread}", asked.elapsed());
                break;
            }
            if asked.elapsed() > Duration::from_secs(7) {
                faults.push(format!("{round}: still unread {unread}"));
                break;
            }
            super::pump_for(&mut ui, Duration::from_millis(50)).await;
        }
        super::pump_for(&mut ui, Duration::from_millis(500)).await;
    }
    assert!(
        faults.is_empty(),
        "{} faults:\n{}",
        faults.len(),
        faults.join("\n")
    );
}

/// What the user reads goes from the screen as they read it, with the
/// homeserver still to answer, also where another client read further than
/// this device holds. Where the homeserver refuses the read, Mark as Read is
/// taken back; the messages seen stay read, and only the unread mark, which
/// the homeserver still has, comes back.
#[tokio::test(flavor = "multi_thread")]
async fn a_read_clears_the_count_before_the_homeserver_answers() {
    /// How long the homeserver takes over a read.
    const ANSWER: Duration = Duration::from_secs(4);
    const AT_ONCE: Duration = Duration::from_millis(500);
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let refuse = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let refusing = refuse.clone();
    let proxy = Proxy::start(&homeserver, move |request| {
        let left_out = |event: &Value| event["content"]["body"] == "left out";
        if request.path.ends_with("/read_markers")
            || request.path.contains("/receipt/")
            || request.path.ends_with("/account_data/m.marked_unread")
        {
            if refusing.load(std::sync::atomic::Ordering::SeqCst) {
                return Verdict::Wait(Box::pin(async {
                    tokio::time::sleep(Duration::from_secs(2)).await;
                    Verdict::Answer(403, json!({ "errcode": "M_FORBIDDEN", "error": "no" }))
                }));
            }
            return Verdict::Hold(ANSWER);
        }
        if request.path.ends_with("/sync") {
            return Verdict::Edit(Box::new(move |status, mut body| {
                let rooms = body.get_mut("rooms").and_then(Value::as_object_mut);
                for room in rooms.into_iter().flat_map(|rooms| rooms.values_mut()) {
                    if let Some(timeline) = room.get_mut("timeline").and_then(Value::as_array_mut) {
                        timeline.retain(|event| !left_out(event));
                    }
                }
                (status, body)
            }));
        }
        Verdict::Forward
    })
    .await;
    let backend = support::start_alone(&data_dir("reads-at-once")).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let friend = OtherClient::login(&homeserver, &accounts[3]).await;
    let elsewhere = OtherClient::login(&homeserver, &accounts[2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let post = async |client: &OtherClient, path: String, body: Value| {
        json_of(
            client
                .http
                .post(format!("{homeserver}/_matrix/client/v3/{path}"))
                .bearer_auth(&client.token)
                .header("Content-Type", "application/json")
                .body(body.to_string())
                .send()
                .await
                .expect("the homeserver answers"),
        )
        .await
    };
    let run = std::process::id();
    let say = async |room_id: &str, body: &str, txn: String| {
        json_of(
            friend
                .http
                .put(format!(
                    "{homeserver}/_matrix/client/v3/rooms/{room_id}/send/m.room.message/at-once-{run}-{txn}"
                ))
                .bearer_auth(&friend.token)
                .header("Content-Type", "application/json")
                .body(json!({ "msgtype": "m.text", "body": body }).to_string())
                .send()
                .await
                .expect("the homeserver answers"),
        )
        .await["event_id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    for (index, read) in ["at its end", "Mark as Read"].into_iter().enumerate() {
        for ahead in [false, true] {
            let what = format!("{read}, read further elsewhere: {ahead}");
            let room_id = post(
                &friend,
                "createRoom".to_owned(),
                json!({ "invite": [me], "is_direct": true, "preset": "trusted_private_chat" }),
            )
            .await["room_id"]
                .as_str()
                .unwrap()
                .to_owned();
            ui.wait(rooms, "the invitation", |r| {
                r.keyed.get(&room_id).map(|_| ())
            })
            .await;
            ui.request::<p::RoomJoin>(
                Some(&me),
                JoinParams {
                    id_or_alias: room_id.clone(),
                    via: Vec::new(),
                },
            )
            .await;
            let timeline = ui
                .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
                .await;
            let mut newest = String::new();
            for message in 0..3 {
                let txn = format!("{index}-{ahead}-{message}");
                newest = say(&room_id, &format!("hello {message}"), txn).await;
            }
            ui.wait(timeline, "the last message", |r| {
                r.list
                    .iter()
                    .any(|item| item["eventId"] == newest)
                    .then_some(())
            })
            .await;
            if ahead {
                let beyond = say(&room_id, "left out", format!("{index}-out")).await;
                post(
                    &elsewhere,
                    format!("rooms/{room_id}/read_markers"),
                    json!({ "m.fully_read": beyond, "m.read": beyond }),
                )
                .await;
                super::pump_for(&mut ui, Duration::from_secs(3)).await;
            }
            let shown = |ui: &Ui| ui.replica(rooms).keyed[&room_id]["unread"].clone();
            ui.wait(rooms, "the chat to show as unread", |r| {
                (r.keyed.get(&room_id)?["unread"]["messages"].as_u64()? >= 3).then_some(())
            })
            .await;

            // Marked unread by the user too: at once, and taken back where it
            // is refused.
            for refused in [true, false] {
                refuse.store(refused, std::sync::atomic::Ordering::SeqCst);
                let asked = Instant::now();
                tracing::debug!(target: "dirac_core::reads_trace", "test: {what}, refused: {refused}: marking unread");
                ui.start::<p::AccountSetData>(
                    Some(&me),
                    SetAccountDataParams {
                        event_type: "m.marked_unread".to_owned(),
                        content: json!({ "unread": true }),
                        room_id: Some(room_id.clone()),
                    },
                );
                while shown(&ui)["markedUnread"] != true {
                    assert!(asked.elapsed() < AT_ONCE, "{what}: not marked unread");
                    super::pump_for(&mut ui, Duration::from_millis(10)).await;
                }
                eprintln!(
                    "[{what}, refused: {refused}] marked {:?} after",
                    asked.elapsed()
                );
                if refused {
                    ui.wait(rooms, "the refused mark taken back", |r| {
                        (r.keyed.get(&room_id)?["unread"]["markedUnread"] == false).then_some(())
                    })
                    .await;
                    continue;
                }
                while asked.elapsed() < ANSWER + Duration::from_secs(3) {
                    super::pump_for(&mut ui, Duration::from_millis(50)).await;
                    assert_eq!(shown(&ui)["markedUnread"], true, "{what}: mark lost");
                }
            }

            for refused in [true, false] {
                if refused && ahead {
                    // Nothing is written there that could be refused.
                    continue;
                }
                refuse.store(refused, std::sync::atomic::Ordering::SeqCst);
                let before = shown(&ui);
                let asked = Instant::now();
                tracing::debug!(target: "dirac_core::reads_trace", "test: {what}, refused: {refused}: reading");
                match read {
                    "at its end" => {
                        ui.start::<p::TimelineMarkRead>(
                            Some(&me),
                            MarkReadParams {
                                room_id: room_id.clone(),
                                focus: Focus::Live,
                                show_hidden: false,
                                private: false,
                                up_to: Some(newest.clone()),
                                seen_ago: None,
                            },
                        );
                    }
                    _ => {
                        ui.start::<p::RoomMarkRead>(
                            Some(&me),
                            MarkRoomReadParams {
                                room_id: room_id.clone(),
                                private: false,
                                main_only: false,
                                keep_marked_unread: false,
                            },
                        );
                    }
                }
                while shown(&ui)["messages"] != 0
                    || shown(&ui)["dot"] != false
                    || shown(&ui)["markedUnread"] != false
                {
                    assert!(
                        asked.elapsed() < AT_ONCE,
                        "{what}: still unread: {}",
                        shown(&ui)
                    );
                    super::pump_for(&mut ui, Duration::from_millis(10)).await;
                }
                eprintln!(
                    "[{what}, refused: {refused}] clear {:?} after the read",
                    asked.elapsed()
                );
                if refused && read == "at its end" {
                    ui.wait(rooms, "the refused mark to come back", |r| {
                        (r.keyed.get(&room_id)?["unread"]["markedUnread"] == true).then_some(())
                    })
                    .await;
                    let answered = Instant::now();
                    while answered.elapsed() < Duration::from_secs(2) {
                        assert_eq!(shown(&ui)["messages"], 0, "{what}: unread again");
                        super::pump_for(&mut ui, Duration::from_millis(50)).await;
                    }
                    // Another one, for the read that is not refused.
                    newest = say(&room_id, "hello again", format!("{index}-again")).await;
                    ui.wait(timeline, "the message after the refusal", |r| {
                        r.list
                            .iter()
                            .any(|item| item["eventId"] == newest)
                            .then_some(())
                    })
                    .await;
                    ui.wait(rooms, "only the new message to be unread", |r| {
                        (r.keyed.get(&room_id)?["unread"]["messages"] == 1).then_some(())
                    })
                    .await;
                    continue;
                }
                if refused {
                    ui.wait(rooms, "the refused read taken back", |r| {
                        let now = &r.keyed.get(&room_id)?["unread"];
                        (now["messages"] == before["messages"] && now["markedUnread"] == true)
                            .then_some(())
                    })
                    .await;
                    continue;
                }
                // It stays so, through the homeserver's answer, its receipt
                // and its next counts.
                while asked.elapsed() < ANSWER + Duration::from_secs(8) {
                    super::pump_for(&mut ui, Duration::from_millis(50)).await;
                    assert_eq!(shown(&ui)["messages"], 0, "{what}: unread again");
                    assert_eq!(shown(&ui)["markedUnread"], false, "{what}: marked again");
                }
            }
        }
    }
    drop(ui);
    backend.shutdown().await;
}
