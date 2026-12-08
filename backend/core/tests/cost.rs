//! What the unread counts cost in a large account, against a real homeserver:
//! an account in a few hundred rooms (typing in read and unread ones), a
//! message edited two hundred times and an inbox with a thousand unread
//! messages. Edits delivered before their messages, which a homeserver does
//! not send, are measured against a mocked one in `account/ledger/tests.rs`.
//! It prints what it measured and fails only past bounds far above what the
//! counts need.
//!
//! Not run by default (it makes thousands of requests):
//! `cargo test -p dirac-core --test cost -- --ignored --nocapture`, with the
//! live tests' environment (see `backend/README.md`).

#![recursion_limit = "256"]

mod support;
// The runtime of every `#[tokio::test]` here: the apps' (see the module).
use support::tokio;

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use dirac_core::protocol::{
    self as p, Empty, RawRequestParams,
    auth::LoginPasswordParams,
    rooms::{CreateRoomParams, JoinParams, MarkRoomReadParams},
};
use serde_json::{Value, json};
use support::{TestAccount, Ui, data_dir, live, start};
use tracing_subscriber::{Layer, layer::SubscriberExt};

const ROOMS: usize = 300;
const EDITS: usize = 200;
const UNREAD: usize = 1000;
const UNREAD_ROOMS: usize = 50;

/// Counts the backend's `dirac::cost` events by message.
#[derive(Clone, Default)]
struct Tally(Arc<Mutex<HashMap<String, u64>>>);

impl Tally {
    fn take(&self, what: &str) -> u64 {
        self.0.lock().unwrap().remove(what).unwrap_or(0)
    }
}

impl<S: tracing::Subscriber> Layer<S> for Tally {
    fn on_event(&self, event: &tracing::Event<'_>, _: tracing_subscriber::layer::Context<'_, S>) {
        struct Message(String);
        impl tracing::field::Visit for Message {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                if field.name() == "message" {
                    self.0 = format!("{value:?}");
                }
            }
        }
        let mut message = Message(String::new());
        event.record(&mut message);
        *self.0.lock().unwrap().entry(message.0).or_default() += 1;
    }
}

async fn login(ui: &mut Ui, homeserver: &str, account: &TestAccount) -> String {
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Default::default())
        .await
        .account;
    ui.discover(&pending, homeserver).await;
    ui.request::<p::AuthLoginPassword>(
        Some(&pending),
        LoginPasswordParams {
            server: homeserver.to_owned(),
            user: account.user.clone(),
            password: account.password.clone(),
            device_name: None,
        },
    )
    .await
    .account
}

async fn raw(ui: &mut Ui, account: &str, method: &str, path: String, body: Value) -> Value {
    ui.request::<p::RawRequest>(
        Some(account),
        RawRequestParams {
            method: method.to_owned(),
            path,
            query: None,
            body: Some(body),
        },
    )
    .await
}

async fn send(ui: &mut Ui, account: &str, room_id: &str, content: Value) -> String {
    let txn = dirac_core::util::random_id();
    let path = format!("/_matrix/client/v3/rooms/{room_id}/send/m.room.message/{txn}");
    raw(ui, account, "PUT", path, content).await["event_id"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn unread(r: &support::Replica, room_id: &str) -> Option<(u64, u64, u64)> {
    let unread = &r.keyed.get(room_id)?["unread"];
    Some((
        unread["messages"].as_u64()?,
        unread["notifications"].as_u64()?,
        unread["mentions"].as_u64()?,
    ))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "thousands of requests; run by hand"]
async fn the_counts_stay_cheap_in_a_large_account() {
    let tally = Tally::default();
    let filter = tracing_subscriber::filter::Targets::new()
        .with_target("dirac::cost", tracing::Level::TRACE);
    tracing::subscriber::set_global_default(
        tracing_subscriber::registry().with(tally.clone().with_filter(filter)),
    )
    .unwrap();
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let writer_backend = start(&data_dir("cost-writer")).await;
    let mut there = Ui::connect(&writer_backend);
    let writer = login(&mut there, &homeserver, &accounts[0]).await;
    let reader_dir = data_dir("cost-reader");
    let backend = start(&reader_dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[1]).await;
    let mut rules = p::notifications::UnreadRules {
        keywords: vec!["lantern".to_owned()],
        ..Default::default()
    };
    rules.specials.display_name = p::notifications::SpecialLevel::Disable;
    rules.specials.username = p::notifications::SpecialLevel::Disable;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    // A few hundred rooms, each with a message, all read.
    let started = Instant::now();
    let mut room_ids = Vec::new();
    for index in 0..ROOMS {
        let room_id = there
            .request::<p::RoomCreate>(
                Some(&writer),
                CreateRoomParams {
                    request: json!({ "name": format!("Room {index}"), "invite": [me] }),
                },
            )
            .await
            .room_id;
        room_ids.push(room_id);
    }
    for room_id in &room_ids {
        ui.request::<p::RoomJoin>(
            Some(&me),
            JoinParams {
                id_or_alias: room_id.clone(),
                via: vec![],
            },
        )
        .await;
    }
    for room_id in &room_ids {
        send(
            &mut there,
            &writer,
            room_id,
            json!({ "msgtype": "m.text", "body": "hello" }),
        )
        .await;
    }
    ui.wait(rooms, "every room unread", |r| {
        room_ids
            .iter()
            .all(|id| unread(r, id).is_some_and(|u| u.0 > 0))
            .then_some(())
    })
    .await;
    for room_id in &room_ids {
        ui.request::<p::RoomMarkRead>(
            Some(&me),
            MarkRoomReadParams {
                room_id: room_id.clone(),
                private: false,
                main_only: false,
                keep_marked_unread: false,
            },
        )
        .await;
    }
    ui.wait(rooms, "every room read", |r| {
        room_ids
            .iter()
            .all(|id| unread(r, id) == Some((0, 0, 0)))
            .then_some(())
    })
    .await;
    println!("set up {ROOMS} rooms in {:?}", started.elapsed());

    // Typing in every room: syncs that bring the rooms without anything to
    // count.
    tokio::time::sleep(Duration::from_secs(3)).await;
    tally.take("room counted");
    for room_id in &room_ids {
        let path = format!("/_matrix/client/v3/rooms/{room_id}/typing/{writer}");
        raw(
            &mut there,
            &writer,
            "PUT",
            path,
            json!({ "typing": true, "timeout": 30000 }),
        )
        .await;
    }
    tokio::time::sleep(Duration::from_secs(5)).await;
    let counted = tally.take("room counted");
    println!("typing in {ROOMS} read rooms: rooms counted {counted} times");

    // Typing in unread rooms: the homeserver's counts of them stay as they
    // were (a sync that brings only typing carries none).
    let unread_rooms = &room_ids[2..2 + UNREAD_ROOMS];
    for room_id in unread_rooms {
        send(
            &mut there,
            &writer,
            room_id,
            json!({ "msgtype": "m.text", "body": "again" }),
        )
        .await;
    }
    ui.wait(rooms, "the rooms unread", |r| {
        unread_rooms
            .iter()
            .all(|id| unread(r, id).is_some_and(|u| u.0 > 0))
            .then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    tally.take("room counted");
    for room_id in unread_rooms {
        let path = format!("/_matrix/client/v3/rooms/{room_id}/typing/{writer}");
        raw(
            &mut there,
            &writer,
            "PUT",
            path,
            json!({ "typing": true, "timeout": 30000 }),
        )
        .await;
    }
    tokio::time::sleep(Duration::from_secs(5)).await;
    let counted_unread = tally.take("room counted");
    println!("typing in {UNREAD_ROOMS} unread rooms: rooms counted {counted_unread} times");

    // A message read, then edited two hundred times.
    let room_id = room_ids[0].clone();
    let original = send(
        &mut there,
        &writer,
        &room_id,
        json!({ "msgtype": "m.text", "body": "take 0" }),
    )
    .await;
    ui.wait(rooms, "the message", |r| {
        (unread(r, &room_id)?.0 == 1).then_some(())
    })
    .await;
    ui.request::<p::RoomMarkRead>(
        Some(&me),
        MarkRoomReadParams {
            room_id: room_id.clone(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        },
    )
    .await;
    ui.wait(rooms, "the message read", |r| {
        (unread(r, &room_id)? == (0, 0, 0)).then_some(())
    })
    .await;
    tally.take("revision read");
    let started = Instant::now();
    for take in 1..=EDITS {
        let body = format!("take {take}");
        let edit = json!({
            "msgtype": "m.text",
            "body": format!("* {body}"),
            "m.new_content": { "msgtype": "m.text", "body": body },
            "m.relates_to": { "rel_type": "m.replace", "event_id": original },
        });
        send(&mut there, &writer, &room_id, edit).await;
    }
    tokio::time::sleep(Duration::from_secs(5)).await;
    let while_edited = tally.take("revision read");
    // One more, which names the keyword: the room counts it.
    let edit = json!({
        "msgtype": "m.text",
        "body": "* the lantern",
        "m.new_content": { "msgtype": "m.text", "body": "the lantern" },
        "m.relates_to": { "rel_type": "m.replace", "event_id": original },
    });
    send(&mut there, &writer, &room_id, edit).await;
    ui.wait(rooms, "the last edit to count", |r| {
        (unread(r, &room_id)?.2 == 1).then_some(())
    })
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let last = tally.take("revision read");
    println!(
        "{EDITS} edits of a read message: revisions read {while_edited} times while they came \
         ({:?}), {last} times for the one after",
        started.elapsed()
    );

    // A thousand unread messages that name the keyword, sent while the
    // reader is away: it comes back to one gap, and counts the messages it
    // holds, with no history fetched (what the homeserver counted beyond
    // them shows as the room's level says).
    let room_id = room_ids[1].clone();
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    for index in 0..UNREAD {
        let body = format!("lantern {index}");
        send(
            &mut there,
            &writer,
            &room_id,
            json!({ "msgtype": "m.text", "body": body }),
        )
        .await;
    }
    let backend = start(&reader_dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts, "the account restored", |r| {
        (r.keyed.get(&me)?["phase"] == "ready").then_some(())
    })
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the messages to count", |r| {
        (unread(r, &room_id)?.0 > 0).then_some(())
    })
    .await;
    let mut times = Vec::new();
    let mut rows = 0;
    for _ in 0..3 {
        let started = Instant::now();
        rows = ui
            .request::<p::NotificationsLocal>(Some(&me), Empty {})
            .await
            .len();
        times.push(started.elapsed());
    }
    let size = serde_json::to_vec(
        &ui.request::<p::NotificationsLocal>(Some(&me), Empty {})
            .await,
    )
    .unwrap()
    .len();
    println!("inbox with {UNREAD} unread: {rows} rows, {size} bytes, in {times:?}");

    assert!(counted < ROOMS as u64 / 10, "rooms counted {counted} times");
    assert!(
        counted_unread < UNREAD_ROOMS as u64 / 10,
        "unread rooms counted {counted_unread} times"
    );
    // Each count of the room reads each revision a couple of times; reading
    // the chain again for each edit would take tens of thousands.
    assert!(last < 50 * EDITS as u64, "revisions read {last} times");
    assert!(rows <= 500, "{rows} rows");
}
