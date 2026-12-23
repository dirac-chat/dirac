//! A message whose formatted body has more elements than are read goes by
//! its plain body everywhere: in the counts, the timeline, the search index
//! and what quotes or edits it, also when it is read from the stores again.

use std::path::PathBuf;

use super::{
    Direction, Empty, Focus, JoinParams, OtherClient, PaginateParams, Ui, Value, data_dir,
    index_bursts::index_has_all, json, json_of, live, live_timeline, login, messages, p,
    pick_for_search, start, stored_index_choice, tokio, unread_of,
};

/// About what a homeserver takes in one message.
const SIZE: usize = 60_000;

/// Formatted bodies of that size: one element in the next, and many beside
/// each other. `DIRAC_TEST_HTML` names a file with another.
fn large() -> Vec<(&'static str, String)> {
    let mut bodies = vec![
        ("nested", "<div>".repeat(SIZE / 5)),
        ("beside", "<p>a <b>word</b></p>".repeat(SIZE / 20)),
    ];
    if let Ok(path) = std::env::var("DIRAC_TEST_HTML") {
        bodies.push((
            "given",
            std::fs::read_to_string(path).expect("the given HTML"),
        ));
    }
    bodies
}

/// Every message counts, and as a mention.
async fn are_counted(ui: &mut Ui, me: &str, room_id: &str, want: &[String]) {
    let rooms = ui.subscribe::<p::Rooms>(Some(me), Empty {}).await;
    let count = want.len() as u64;
    ui.wait(rooms, "every message counted, each a mention", |r| {
        (unread_of(r, room_id) == Some((count, count, count, false))).then_some(())
    })
    .await;
    ui.unsubscribe(rooms);
}

/// The timeline and the search have every message.
async fn are_shown(ui: &mut Ui, me: &str, room_id: &str, want: &[String]) {
    let timeline = ui
        .subscribe::<p::Timeline>(Some(me), live_timeline(room_id))
        .await;
    ui.request::<p::TimelinePaginate>(
        Some(me),
        PaginateParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            dir: Direction::Back,
            count: 50,
        },
    )
    .await;
    ui.wait(timeline, "every message in the timeline", |r| {
        let shown: Vec<&str> = messages(&r.list)
            .into_iter()
            .map(|(_, body)| body)
            .collect();
        want.iter()
            .all(|body| shown.contains(&body.as_str()))
            .then_some(())
    })
    .await;
    ui.unsubscribe(timeline);
    index_has_all(ui, me, room_id, want, "the search").await;
}

/// Closes the app and starts it again with what it keeps.
async fn started_again(
    ui: Ui,
    backend: dirac_core::Backend,
    dir: &PathBuf,
) -> (Ui, dirac_core::Backend) {
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let backend = start(dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts, "the account restored", |r| {
        r.keyed
            .values()
            .any(|account| account["phase"] == "ready")
            .then_some(())
    })
    .await;
    (ui, backend)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_of_too_many_elements_is_read_by_its_plain_body() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("large-html");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[0]).await;
    let writer = OtherClient::login(&homeserver, &accounts[1]).await;
    let post = |method: matrix_sdk::reqwest::Method, path: String, body: Value| {
        let request = writer
            .http
            .request(method, format!("{homeserver}/_matrix/client/v3/{path}"))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(body.to_string());
        async move {
            let answer = request.send().await.expect("the homeserver answers");
            assert!(answer.status().is_success(), "{answer:?}");
            json_of(answer).await
        }
    };
    let room_id = post(
        matrix_sdk::reqwest::Method::POST,
        "createRoom".to_owned(),
        json!({ "name": "Large messages", "invite": [me] }),
    )
    .await["room_id"]
        .as_str()
        .expect("a room")
        .to_owned();
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    super::joined_in_list(&mut ui, &me, &room_id).await;
    stored_index_choice(&mut ui, &me, true).await;
    pick_for_search(&mut ui, &me, &room_id).await;
    let index = ui
        .subscribe::<p::SearchIndexStream>(Some(&me), Empty {})
        .await;
    ui.wait(index, "the index to take messages", |r| {
        (r.value["settled"] == true && r.value["enabled"] == true).then_some(())
    })
    .await;

    let path = room_id.replace('!', "%21").replace(':', "%3A");
    let send = |txn: String, content: Value| {
        post(
            matrix_sdk::reqwest::Method::PUT,
            format!("rooms/{path}/send/m.room.message/{txn}"),
            content,
        )
    };
    let content = |body: &str, html: &str| {
        json!({
            "msgtype": "m.text",
            "body": body,
            "format": "org.matrix.custom.html",
            "formatted_body": html,
            "m.mentions": { "user_ids": [me] },
        })
    };
    // An ordinary message first: the index works before a large one comes.
    let ordinary = vec!["ordinary".to_owned()];
    send("ordinary".to_owned(), content("ordinary", "ordinary")).await;
    index_has_all(&mut ui, &me, &room_id, &ordinary, "an ordinary message").await;

    let mut want = ordinary;
    for (name, html) in large() {
        let sent = send(name.to_owned(), content(&format!("{name} plain"), &html)).await;
        let event_id = sent["event_id"].as_str().expect("an event").to_owned();
        want.push(format!("{name} plain"));
        let mut answer = content(&format!("{name} answered"), "answered");
        answer["m.relates_to"] = json!({ "m.in_reply_to": { "event_id": event_id } });
        send(format!("{name}-answer"), answer).await;
        want.push(format!("{name} answered"));
    }
    are_counted(&mut ui, &me, &room_id, &want).await;
    are_shown(&mut ui, &me, &room_id, &want).await;
    let (mut ui, backend) = started_again(ui, backend, &dir).await;
    are_counted(&mut ui, &me, &room_id, &want).await;
    are_shown(&mut ui, &me, &room_id, &want).await;

    // One whose edit is large.
    let sent = send("edited".to_owned(), content("before", "before")).await;
    let (name, html) = large().swap_remove(0);
    let mut edit = content("* edited", "* edited");
    edit["m.new_content"] = content(&format!("{name} edited"), &html);
    edit["m.relates_to"] = json!({ "rel_type": "m.replace", "event_id": sent["event_id"] });
    send("edit".to_owned(), edit).await;
    want.push(format!("{name} edited"));
    are_shown(&mut ui, &me, &room_id, &want).await;
    let (mut ui, backend) = started_again(ui, backend, &dir).await;
    are_shown(&mut ui, &me, &room_id, &want).await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
