//! Every message is counted, one sent the moment the one before it was
//! counted too, for as many rooms as `COUNTED_ROOMS` (12) says in each of
//! `COUNTED_PAIRS` (3) accounts.

use std::time::{Duration, Instant};

use super::{
    Empty, OtherClient, Ui, data_dir, json, json_of, live, login_patiently, p, start, tokio,
};
use crate::support::TestAccount;

/// How many messages come in each room.
const MESSAGES: u64 = 4;
/// How long a message may take to be counted.
const PATIENCE: Duration = Duration::from_secs(60);

async fn call(
    who: &OtherClient,
    method: &str,
    path: &str,
    body: serde_json::Value,
) -> serde_json::Value {
    let method = method.parse().expect("a method");
    json_of(
        who.http
            .request(
                method,
                format!("{}/_matrix/client/v3{path}", who.homeserver),
            )
            .bearer_auth(&who.token)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .expect("an answer"),
    )
    .await
}

async fn pair(
    n: usize,
    homeserver: &str,
    reader: &TestAccount,
    [friend, elsewhere]: &[OtherClient; 2],
    rooms: usize,
) -> Vec<String> {
    let dir = data_dir(&format!("counted-{n}"));
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login_patiently(&mut ui, homeserver, reader).await;
    let list = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let _shown = ui.window_in_use(&me).await;
    let mut lost = Vec::new();
    for round in 0..rooms {
        let created = call(
            friend,
            "POST",
            "/createRoom",
            json!({ "name": format!("Ferry timetable {n}-{round}"), "preset": "public_chat" }),
        )
        .await;
        let room_id = created["room_id"].as_str().expect("a room").to_owned();
        elsewhere.join(&room_id).await;
        ui.wait(list, "the room", |r| {
            (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
        })
        .await;
        let encoded = room_id.replace('!', "%21").replace(':', "%3A");
        for message in 1..=MESSAGES {
            call(
                friend,
                "PUT",
                &format!("/rooms/{encoded}/send/m.room.message/counted-{round}-{message}"),
                json!({
                    "msgtype": "m.text",
                    "body": format!("Departure {message}"),
                    "m.mentions": { "user_ids": [me.clone()] },
                }),
            )
            .await;
            let sent = Instant::now();
            let counted = loop {
                let unread = &ui.replica(list).keyed[&room_id]["unread"];
                if unread["messages"] == message {
                    break true;
                }
                if sent.elapsed() > PATIENCE {
                    lost.push(format!(
                        "{n}-{round}: message {message} not counted: {unread}"
                    ));
                    break false;
                }
                ui.pump(Duration::from_millis(100)).await;
            };
            let took = sent.elapsed();
            if took > Duration::from_secs(5) {
                eprintln!("COUNTED {n}-{round}: message {message} after {took:?}: {counted}");
            }
            if !counted {
                break;
            }
        }
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    lost
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_as_the_one_before_it_is_counted_is_counted_too() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let number = |name: &str, otherwise: usize| {
        let set = std::env::var(name).ok().and_then(|n| n.parse().ok());
        set.unwrap_or(otherwise)
    };
    let (pairs, rooms) = (number("COUNTED_PAIRS", 3), number("COUNTED_ROOMS", 12));
    assert!(accounts.len() >= pairs * 2, "two accounts for each pair");
    // They sign out only once every pair is done: that blocks the thread the
    // pairs share, and an answer another pair waits for would go unnoticed.
    let mut others = Vec::new();
    for n in 0..pairs {
        let friend = OtherClient::login(&homeserver, &accounts[2 * n + 1]).await;
        let elsewhere = OtherClient::login(&homeserver, &accounts[2 * n]).await;
        others.push([friend, elsewhere]);
    }
    let lost: Vec<String> = futures_util::future::join_all(
        others
            .iter()
            .enumerate()
            .map(|(n, others)| pair(n, &homeserver, &accounts[2 * n], others, rooms)),
    )
    .await
    .into_iter()
    .flatten()
    .collect();
    let all = (pairs * rooms) as u64 * MESSAGES;
    eprintln!("COUNTED {} of {all} messages were not counted", lost.len());
    assert!(lost.is_empty(), "{lost:#?}");
}
