//! A name somebody took in a room is theirs after a restart too, before
//! anything is asked of the homeserver, whichever way the homeserver told it.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering::SeqCst},
};

use super::{
    CreateRoomParams, Empty, JoinParams, RawRequestParams, Ui, Value, Verdict, data_dir, json,
    live, login, p, send_text_with_txn, start, tokio,
};
use crate::support::Proxy;

/// Gives the member event of `user` in the room this content.
async fn member(ui: &mut Ui, user: &str, room_id: &str, content: Value) {
    ui.request::<p::RawRequest>(
        Some(user),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{room_id}/state/m.room.member/{user}"),
            query: None,
            body: Some(content),
        },
    )
    .await;
}

/// The name the homeserver has for `user` in the room.
async fn name_there(ui: &mut Ui, user: &str, room_id: &str) -> Value {
    let content = ui
        .request::<p::RawRequest>(
            Some(user),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/state/m.room.member/{user}"),
                query: None,
                body: None,
            },
        )
        .await;
    content["displayname"].clone()
}

/// The name the start page has with the room's latest message, if that says
/// `body`.
fn named(rooms: &Value, body: &str) -> Option<Value> {
    let latest = &rooms["latest"];
    latest
        .to_string()
        .contains(body)
        .then(|| latest["senderProfile"]["displayName"].clone())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_name_is_there_after_a_restart_before_anything_is_asked() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let friend_dir = data_dir("kept-names-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[4]).await;

    let away = Arc::new(AtomicBool::new(false));
    let proxy = Proxy::start(&homeserver, {
        let away = away.clone();
        move |_| {
            if away.load(SeqCst) {
                return Verdict::Drop;
            }
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("kept-names");
    let mut backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let mut rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    let request = json!({ "name": "Kept names", "invite": [me], "preset": "private_chat" });
    let room_id = there
        .request::<p::RoomCreate>(Some(&friend), CreateRoomParams { request })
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    // Another name, none, and one more that they leave with. The room is
    // never opened: nothing asks for its members.
    let run = std::process::id();
    let second = format!("Second {run}");
    let last = format!("Last {run}");
    for (round, (name, leaves)) in [(Some(&second), false), (None, false), (Some(&last), true)]
        .into_iter()
        .enumerate()
    {
        let mut content = json!({ "membership": "join" });
        if let Some(name) = name {
            content["displayname"] = json!(name);
        }
        member(&mut there, &friend, &room_id, content).await;
        // Some homeservers fill in the account's own name where none is given.
        let name = name_there(&mut there, &friend, &room_id).await;
        let body = format!("round {round} of {run}");
        send_text_with_txn(&mut there, &friend, &room_id, &body, &body).await;
        ui.wait(rooms, "the message under the name they have", |r| {
            (named(r.keyed.get(&room_id)?, &body)? == name).then_some(())
        })
        .await;
        if leaves {
            let content = json!({ "membership": "leave" });
            member(&mut there, &friend, &room_id, content).await;
            ui.wait(rooms, "one member less", |r| {
                (r.keyed.get(&room_id)?["joinedCount"] == 1).then_some(())
            })
            .await;
        }

        away.store(true, SeqCst);
        drop(ui);
        backend.shutdown().await;
        backend = start(&dir).await;
        ui = Ui::connect(&backend);
        rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
        let shown = ui
            .wait(rooms, "the message from the store", |r| {
                named(r.keyed.get(&room_id)?, &body)
            })
            .await;
        assert_eq!(shown, name, "round {round}");
        away.store(false, SeqCst);
    }

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}
