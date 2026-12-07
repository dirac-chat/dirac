use std::time::{Duration, Instant};

use super::{
    Empty, OtherClient, RoomParams, Ui, data_dir, json, json_of, live, login, p, r_str,
    send_text_with_txn, sent_event, start, tokio,
};

/// Three accounts sync against the same homeserver. A fresh device learns
/// the rooms of one account and sends each message with the right encryption.
#[tokio::test(flavor = "multi_thread")]
async fn sends_to_rooms_created_on_another_device() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let other = OtherClient::login(&homeserver, &accounts[0]).await;
    let mut created = Vec::new();
    for (name, initial_state) in [
        ("Open hall", json!([])),
        (
            "Encrypted hall",
            json!([{
                "type": "m.room.encryption",
                "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }]),
        ),
    ] {
        let response = json_of(
            other
                .http
                .post(format!("{homeserver}/_matrix/client/v3/createRoom"))
                .bearer_auth(&other.token)
                .header("Content-Type", "application/json")
                .body(json!({ "name": name, "preset": "public_chat", "initial_state": initial_state }).to_string())
                .send()
                .await
                .expect("the other device can create a room"),
        )
        .await;
        created.push(r_str(&response, "room_id").to_owned());
    }

    let dir = data_dir("other-device-send");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = login(&mut ui, &homeserver, &accounts[0]).await;
    for other in &accounts[1..3] {
        login(&mut ui, &homeserver, other).await;
    }
    let rooms = ui.subscribe::<p::Rooms>(Some(&account), Empty {}).await;
    for room_id in &created {
        ui.wait(rooms, "the room created on the other device", |rooms| {
            (rooms.keyed.get(room_id)?["membership"] == "joined").then_some(())
        })
        .await;
    }

    for (room_id, txn, event_type) in [
        (&created[0], "open-hall-message", "m.room.message"),
        (&created[1], "encrypted-hall-message", "m.room.encrypted"),
    ] {
        let started = Instant::now();
        send_text_with_txn(&mut ui, &account, room_id, "A fresh message", txn).await;
        let event = tokio::time::timeout(
            Duration::from_secs(30),
            sent_event(&mut ui, &account, room_id, txn),
        )
        .await
        .expect("the message reaches the homeserver");
        eprintln!("{event_type}: confirmed in {:?}", started.elapsed());
        assert_eq!(r_str(&event, "type"), event_type);
        if event_type == "m.room.encrypted" {
            assert!(event["content"]["ciphertext"].is_string());
            assert!(event["content"]["body"].is_null());
        }
    }

    for room_id in created {
        ui.request::<p::RoomLeave>(Some(&account), RoomParams { room_id })
            .await;
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
