//! A room this device has just joined, or made.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::Duration,
};

use matrix_sdk::reqwest::Method;

use super::{
    CreateRoomParams, Empty, ErrorCode, Focus, JoinParams, OtherClient, RoomParams, SendParams, Ui,
    Value, Verdict, attachment, data_dir, json, json_of, live, live_timeline, login, messages, p,
    r_str, send_text_with_txn, sent_event, some_bytes, start, start_with_host, tokio, urlencode,
};
use crate::support::Proxy;

/// The test accounts of this test: nobody else may put a room into the list
/// of the second. The first is the other one's of `send_encryption`'s.
const JOINING_ACCOUNTS: std::ops::Range<usize> = 96..98;

/// Makes a room, asked for again when it is refused: Continuwuity now and
/// then does so with rooms made at the same time.
async fn make_room(client: &OtherClient, request: Value) -> String {
    for _ in 0..5 {
        let answer = client
            .http
            .post(format!(
                "{}/_matrix/client/v3/createRoom",
                client.homeserver
            ))
            .bearer_auth(&client.token)
            .header("Content-Type", "application/json")
            .body(request.to_string())
            .send()
            .await
            .expect("an answer");
        if answer.status().is_success() {
            return r_str(&json_of(answer).await, "room_id").to_owned();
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    panic!("no room was made in five tries");
}

/// A chat one has just joined takes a text and a file at once, and stays
/// joined, while others keep the homeserver writing. Synapse answers a sync
/// asked for after the join was answered as if the join had not been, as long
/// as the events of another room made meanwhile are not all written: such an
/// answer brought the invitation back, and what was sent then was refused.
/// `DIRAC_TEST_ROUNDS` sets how many chats are joined (12).
#[tokio::test(flavor = "multi_thread")]
async fn a_chat_just_joined_takes_what_is_sent() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let rounds = std::env::var("DIRAC_TEST_ROUNDS")
        .ok()
        .and_then(|rounds| rounds.parse().ok())
        .unwrap_or(12);
    assert!(
        accounts.len() >= JOINING_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let [other, own] = &accounts[JOINING_ACCOUNTS] else {
        unreachable!()
    };
    let friend = OtherClient::login(&homeserver, other).await;
    let over = AtomicBool::new(false);
    let long: Vec<_> = (0..300)
        .map(|n| {
            json!({ "type": "org.example.part", "state_key": n.to_string(), "content": { "n": n } })
        })
        .collect();
    // Beside the chats in this one task: ended with it, should it fail. The
    // clients stay the test's: one signs out where it is dropped, which holds
    // up its task and loses what wakes the others in it.
    let write = async |writer: &OtherClient| {
        while !over.load(SeqCst) {
            let room_id = make_room(writer, json!({ "initial_state": long })).await;
            let leave = format!("/rooms/{}/leave", urlencode(&room_id));
            writer.ask(Method::POST, &leave, json!({})).await;
        }
    };
    let writers = (
        OtherClient::login(&homeserver, other).await,
        OtherClient::login(&homeserver, other).await,
    );

    let dir = data_dir("just-joined");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, own).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    // Told of at the end, once the writers and the client are over.
    let (mut refused, mut fell_back) = (Vec::new(), Vec::new());
    let chats = async {
        for round in 0..rounds {
            let request = json!({
                "preset": "trusted_private_chat", "is_direct": true, "invite": [me],
            });
            let room_id = make_room(&friend, request).await;
            // Joined as soon as the invitation shows: the homeserver's sync may be
            // held between the two.
            ui.wait(rooms, "the invitation", |r| {
                (r.keyed.get(&room_id)?["membership"] == "invited").then_some(())
            })
            .await;
            let params = JoinParams {
                id_or_alias: room_id.clone(),
                via: vec![],
            };
            ui.request::<p::RoomJoin>(Some(&me), params).await;
            let seen = ui.replica(rooms).upserts.len();

            // For a while after the join, as long as such answers came.
            let mut sent = Vec::new();
            for at in 0..4 {
                let txn = dirac_core::util::random_id();
                let taken = if at % 2 == 0 {
                    let text = SendParams {
                        room_id: room_id.clone(),
                        focus: Focus::Live,
                        show_hidden: false,
                        content: json!({ "msgtype": "m.text", "body": "Here I am" }),
                        event_type: None,
                        reply_to: None,
                        txn_id: Some(txn.clone()),
                    };
                    ui.try_request::<p::TimelineSend>(Some(&me), text)
                        .await
                        .map(drop)
                } else {
                    host.put_file("here.png", some_bytes(512, 3));
                    let mut file =
                        attachment(&room_id, Focus::Live, "here.png", "here.png", json!({}));
                    file.txn_id = Some(txn.clone());
                    ui.try_request::<p::TimelineSendAttachment>(Some(&me), file)
                        .await
                        .map(drop)
                };
                match taken {
                    Ok(()) => sent.push(txn),
                    Err(error) => refused.push(format!("{round}, {at}: {error}")),
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
            for txn in sent {
                let event = sent_event(&mut ui, &me, &room_id, &txn).await;
                assert_eq!(event["type"], "m.room.message");
            }
            // The list may still bring the invitation after the join's answer.
            let states: Vec<_> = ui.replica(rooms).upserts[seen..]
                .iter()
                .filter(|room| room["roomId"] == room_id.as_str())
                .map(|room| room["membership"].clone())
                .skip_while(|state| state != "joined")
                .collect();
            if states.iter().any(|state| state != "joined") {
                fell_back.push(format!("{round}: {states:?}"));
            }
            let leave = RoomParams { room_id };
            ui.request::<p::RoomLeave>(Some(&me), leave).await;
        }
        over.store(true, SeqCst);
    };
    tokio::join!(chats, write(&writers.0), write(&writers.1));
    ui.unsubscribe(rooms);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        refused.is_empty() && fell_back.is_empty(),
        "refused: {refused:#?}, no longer joined: {fell_back:#?}"
    );
}

/// A room just made is there once the account's sync brings it, and the tests
/// wait for that by themselves, in whatever they do in it first
/// (`Ui::request`, `Ui::subscribe`). Here the sync is late each time.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_just_made_is_waited_for() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let late = Arc::new(AtomicBool::new(false));
    let proxy = Proxy::start(&homeserver, {
        let late = late.clone();
        move |seen| {
            if !seen.path.ends_with("simplified_msc3575/sync") {
                return Verdict::Forward;
            }
            let late = late.clone();
            Verdict::Later(Box::new(move |status, body| {
                Box::pin(async move {
                    if late.load(SeqCst) {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                    }
                    (status, body)
                })
            }))
        }
    })
    .await;
    let dir = data_dir("just-made");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[JOINING_ACCOUNTS.start]).await;
    late.store(true, SeqCst);

    let mut made = Vec::new();
    for (name, opened_first) in [("Written in first", false), ("Opened first", true)] {
        let request = CreateRoomParams {
            request: json!({ "name": name, "preset": "private_chat" }),
        };
        let room_id = ui
            .request::<p::RoomCreate>(Some(&me), request)
            .await
            .room_id;
        let read = RoomParams {
            room_id: room_id.clone(),
        };
        let early = ui.try_request::<p::RoomDropTyping>(Some(&me), read).await;
        assert_eq!(
            early.map_err(|error| error.code),
            Err(ErrorCode::NotFound),
            "the room was there before the sync: this shows nothing"
        );
        if !opened_first {
            send_text_with_txn(&mut ui, &me, &room_id, name, name).await;
        }
        let timeline = ui
            .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
            .await;
        if opened_first {
            send_text_with_txn(&mut ui, &me, &room_id, name, name).await;
        }
        ui.wait(timeline, "the message", |r| {
            messages(&r.list)
                .iter()
                .any(|(_, body)| *body == name)
                .then_some(())
        })
        .await;
        ui.unsubscribe(timeline);
        made.push(room_id);
    }
    late.store(false, SeqCst);
    for room_id in made {
        ui.request::<p::RoomLeave>(Some(&me), RoomParams { room_id })
            .await;
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
