//! A room this device has just joined.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::Duration,
};

use matrix_sdk::reqwest::Method;

use super::{
    Empty, Focus, JoinParams, OtherClient, RoomParams, SendParams, Ui, attachment, data_dir, json,
    live, login, p, r_str, sent_event, some_bytes, start_with_host, tokio, urlencode,
};

/// The test accounts of this test: nobody else may put a room into the list
/// of the second. The first is the other one's of `send_encryption`'s.
const JOINING_ACCOUNTS: std::ops::Range<usize> = 96..98;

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
    let over = Arc::new(AtomicBool::new(false));
    let long: Vec<_> = (0..300)
        .map(|n| {
            json!({ "type": "org.example.part", "state_key": n.to_string(), "content": { "n": n } })
        })
        .collect();
    let mut writers = Vec::new();
    for _ in 0..2 {
        let writer = OtherClient::login(&homeserver, other).await;
        let (over, request) = (over.clone(), json!({ "initial_state": long }));
        writers.push(tokio::spawn(async move {
            while !over.load(SeqCst) {
                let made = writer
                    .ask(Method::POST, "/createRoom", request.clone())
                    .await;
                let leave = format!("/rooms/{}/leave", urlencode(r_str(&made, "room_id")));
                writer.ask(Method::POST, &leave, json!({})).await;
            }
        }));
    }

    let dir = data_dir("just-joined");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, own).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    // Told of at the end, once the writers and the client are over.
    let (mut refused, mut fell_back) = (Vec::new(), Vec::new());
    for round in 0..rounds {
        let request = json!({
            "preset": "trusted_private_chat", "is_direct": true, "invite": [me],
        });
        let made = friend.ask(Method::POST, "/createRoom", request).await;
        let room_id = r_str(&made, "room_id").to_owned();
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
                let mut file = attachment(&room_id, Focus::Live, "here.png", "here.png", json!({}));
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
    for writer in writers {
        writer.await.expect("the writer ends");
    }
    ui.unsubscribe(rooms);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    assert!(
        refused.is_empty() && fell_back.is_empty(),
        "refused: {refused:#?}, no longer joined: {fell_back:#?}"
    );
}
