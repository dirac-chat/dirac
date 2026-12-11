//! Three sessions of one account: the user is at one, and the others stay
//! silent for what they read or write there, the one that syncs and the one
//! a push wakes; and lose no time where the user is at none.

use std::time::{Duration, Instant};

use super::*;
// The apps' runtime, as for every test here (not the crate of the same name).
use super::tokio;

/// Longer than a device waits for another's read, with room for the sync.
const SETTLED: Duration = Duration::from_secs(4);

/// What a device waits for another's read (`SYNC_WAIT`, `READ_WAIT`).
const WAIT: Duration = Duration::from_millis(1500);

/// The account reads `event` with one public receipt, as the window the
/// user is in does.
async fn read_at(ui: &mut Ui, account: &str, room: &str, event: &str) {
    ui.request::<p::RawRequest>(
        Some(account),
        RawRequestParams {
            method: "POST".to_owned(),
            path: format!(
                "/_matrix/client/v3/rooms/{}/receipt/m.read/{}",
                enc(room),
                enc(event)
            ),
            query: None,
            body: Some(json!({})),
        },
    )
    .await;
}

async fn types(ui: &mut Ui, account: &str, room: &str, typing: bool) {
    ui.request::<p::RoomSetTyping>(
        Some(account),
        TypingParams {
            room_id: room.to_owned(),
            typing,
        },
    )
    .await;
}

/// How long after the homeserver took each of three messages the device
/// alerted, the quickest: a loaded machine slows one, not all.
async fn quickest(
    sender: &mut Ui,
    from: &str,
    room: &str,
    ui: &mut Ui,
    told: u32,
    what: &str,
) -> Duration {
    let mut best = Duration::MAX;
    for i in 0..3 {
        let id = send(sender, from, room, text(&format!("{what} {i}"))).await;
        let sent = Instant::now();
        ui.wait(told, what, |r| {
            r.values
                .iter()
                .any(|v| v["eventId"] == id.as_str())
                .then_some(())
        })
        .await;
        best = best.min(sent.elapsed());
    }
    eprintln!("{what}: told {best:?} after it was sent");
    best
}

/// Takes in what comes for `time`.
async fn settle(ui: &mut Ui, time: Duration) {
    let until = Instant::now() + time;
    while let Some(left) = until.checked_duration_since(Instant::now()) {
        ui.pump(left).await;
    }
}

async fn room_with(sender: &mut Ui, from: &str, ui: &mut Ui, me: &str, name: &str) -> String {
    let room = sender
        .request::<p::RoomCreate>(
            Some(from),
            CreateRoomParams {
                request: json!({ "name": name, "invite": [me] }),
            },
        )
        .await
        .room_id;
    join(ui, me, &room).await;
    room
}

async fn knows(ui: &mut Ui, account: &str, room: &str) {
    let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
    ui.wait(rooms, "the room on the other device", |r| {
        r.keyed
            .get(room)
            .filter(|room| room["membership"] == "joined")
            .map(|_| ())
    })
    .await;
    ui.unsubscribe(rooms);
}

/// A device that syncs does not alert for what the user reads, or types
/// beside, on another; it does, a moment later, for what they leave unread
/// there, and at once in a room they are not in.
#[tokio::test(flavor = "multi_thread")]
async fn a_syncing_device_is_silent_for_a_room_the_user_is_in_on_another() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dirs = ["active", "idle", "sender"].map(|n| data_dir(&format!("elsewhere-{n}")));
    let active = start(&dirs[0]).await;
    let idle = start(&dirs[1]).await;
    let sender = start(&dirs[2]).await;
    let (mut active_ui, mut ui, mut sender_ui) = (
        Ui::connect(&active),
        Ui::connect(&idle),
        Ui::connect(&sender),
    );
    let me = login(&mut active_ui, &homeserver, &accounts[5]).await;
    assert_eq!(login(&mut ui, &homeserver, &accounts[5]).await, me);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
        .await;
    let mut rooms = Vec::new();
    for name in ["Kitchen", "Cellar"] {
        rooms.push(room_with(&mut sender_ui, &kim, &mut ui, &me, name).await);
    }
    let (kitchen, cellar) = (rooms[0].as_str(), rooms[1].as_str());
    knows(&mut active_ui, &me, kitchen).await;
    until_sync(&mut ui, &me, "running").await;
    let n = notifier(&mut ui, &me).await;

    // The user is nowhere: at once. What this device reads itself is no
    // sign of them elsewhere.
    let base = quickest(
        &mut sender_ui,
        &kim,
        kitchen,
        &mut ui,
        n.told,
        "nobody there",
    )
    .await;
    assert!(base < WAIT, "waited with the user nowhere: {base:?}");
    ui.request::<p::RoomMarkRead>(
        Some(&me),
        MarkRoomReadParams {
            room_id: kitchen.to_owned(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        },
    )
    .await;
    settle(&mut ui, Duration::from_secs(1)).await;
    let own = quickest(
        &mut sender_ui,
        &kim,
        kitchen,
        &mut ui,
        n.told,
        "read here only",
    )
    .await;
    assert!(own < WAIT, "waited for this device's own read: {own:?}");

    // The user reads along on the other device.
    let mut silent = Vec::new();
    let first = send(&mut sender_ui, &kim, kitchen, text("the first they read")).await;
    read_at(&mut active_ui, &me, kitchen, &first).await;
    settle(&mut ui, Duration::from_secs(2)).await;
    for i in 0..4 {
        let id = send(&mut sender_ui, &kim, kitchen, text(&format!("along {i}"))).await;
        // What a window takes to show it.
        tokio::time::sleep(Duration::from_millis(150)).await;
        read_at(&mut active_ui, &me, kitchen, &id).await;
        silent.push(id);
    }
    // One that names them is read there just the same.
    let named = send(&mut sender_ui, &kim, kitchen, mention("you there", &me)).await;
    read_at(&mut active_ui, &me, kitchen, &named).await;
    silent.push(named);
    settle(&mut ui, SETTLED).await;
    let heard = told(ui.replica(n.told), &[kitchen]);
    for id in &silent {
        assert!(!heard.contains(id), "alerted for {id}, read elsewhere");
    }

    // Another room does not wait for it.
    let other = quickest(
        &mut sender_ui,
        &kim,
        cellar,
        &mut ui,
        n.told,
        "another room",
    )
    .await;
    assert!(other < WAIT, "waited in a room they are not in: {other:?}");

    // They typed as it came, and read it only later.
    types(&mut active_ui, &me, kitchen, true).await;
    settle(&mut ui, Duration::from_secs(1)).await;
    let beside = send(&mut sender_ui, &kim, kitchen, text("while they type")).await;
    settle(&mut ui, SETTLED).await;
    assert!(
        !told(ui.replica(n.told), &[kitchen]).contains(&beside),
        "alerted for a message beside which the user types"
    );
    types(&mut active_ui, &me, kitchen, false).await;
    settle(&mut ui, Duration::from_secs(1)).await;

    // They looked away from that window: told after the wait, in order.
    let mut left = Vec::new();
    let sent = Instant::now();
    for i in 0..3 {
        left.push(send(&mut sender_ui, &kim, kitchen, text(&format!("left {i}"))).await);
    }
    let last = left.last().unwrap().clone();
    ui.wait(n.told, "what they left unread", |r| {
        r.values
            .iter()
            .any(|v| v["eventId"] == last.as_str())
            .then_some(())
    })
    .await;
    eprintln!(
        "left unread: the last of three told {:?} on",
        sent.elapsed()
    );
    let heard = told(ui.replica(n.told), &[kitchen]);
    assert_eq!(heard[heard.len() - 3..], left[..], "in order, each once");

    drop((active_ui, ui, sender_ui));
    for backend in [active, idle, sender] {
        backend.shutdown().await;
    }
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// A device a push wakes tells nothing of what the user reads on another as
/// it comes, not even for a moment; what it told before goes once they read
/// it, with the next push; and where they are at no other device the push
/// waits for nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_pushed_device_is_silent_for_a_room_the_user_is_in_on_another() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let dirs = ["phone", "there", "kim"].map(|n| data_dir(&format!("elsewhere-{n}")));
    let (backend, host) = start_with_host(&dirs[0]).await;
    let active = start(&dirs[1]).await;
    let sender = start(&dirs[2]).await;
    let (mut ui, mut active_ui, mut sender_ui) = (
        Ui::connect(&backend),
        Ui::connect(&active),
        Ui::connect(&sender),
    );
    let me = login(&mut ui, &homeserver, &accounts[5]).await;
    login(&mut active_ui, &homeserver, &accounts[5]).await;
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
        .await;
    let mut rooms = Vec::new();
    for name in ["Landing", "Attic"] {
        rooms.push(room_with(&mut sender_ui, &kim, &mut ui, &me, name).await);
    }
    let (landing, attic) = (rooms[0].as_str(), rooms[1].as_str());
    set_token(&mut ui, &me, &format!("{run}-key")).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let mut n = notifier(&mut ui, &me).await;
    until_sync(&mut ui, &me, "running").await;

    // This device read in the attic itself, in the same run.
    let seen = send(&mut sender_ui, &kim, attic, text("read on the phone")).await;
    ui.wait(n.told, "it on the phone", |r| {
        r.values
            .iter()
            .any(|v| v["eventId"] == seen.as_str())
            .then_some(())
    })
    .await;
    ui.request::<p::RoomMarkRead>(
        Some(&me),
        MarkRoomReadParams {
            room_id: attic.to_owned(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        },
    )
    .await;
    n.ack(&mut ui).await;
    backend.set_background(true);
    until_sync_state(&mut ui, &me, "idle").await;

    // The user is at no other device.
    let mut shown = String::new();
    for (room, what) in [
        (landing, "never read there"),
        (attic, "read on the phone only"),
    ] {
        let mut best = Duration::MAX;
        for i in 0..3 {
            let id = send(&mut sender_ui, &kim, room, text(&format!("{what} {i}"))).await;
            let came = Instant::now();
            let outcome =
                push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, room, &id)).await;
            best = best.min(came.elapsed());
            assert_eq!(outcome, PushOutcome::Notified, "{what}");
            if room == landing {
                shown = id;
            }
        }
        eprintln!("{what}: a push takes {best:?}");
        assert!(best < WAIT, "{what}: the push waited: {best:?}");
    }

    // They open the landing on the other device, and the next message there
    // comes before that device has shown it.
    read_at(&mut active_ui, &me, landing, &shown).await;
    for delay in [0, 300, 700] {
        let id = send(
            &mut sender_ui,
            &kim,
            landing,
            text(&format!("along {delay}")),
        )
        .await;
        let came = Instant::now();
        let mut notifiers = [&mut n];
        let (outcome, ()) = tokio::join!(
            push_through(
                &backend,
                &mut ui,
                &mut notifiers,
                pushed(&tag, landing, &id)
            ),
            async {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                read_at(&mut active_ui, &me, landing, &id).await;
            }
        );
        eprintln!("read {delay} ms on: the push takes {:?}", came.elapsed());
        assert_eq!(outcome, PushOutcome::Nothing, "read {delay} ms on");
        assert!(
            !told(ui.replica(n.told), &[landing]).contains(&id),
            "told, though read {delay} ms on"
        );
    }
    // What the phone showed there before is taken down with it.
    ui.wait(n.clears, "what they read there taken down", |r| {
        r.values
            .iter()
            .any(|v| v["eventId"] == shown.as_str() && v["roomId"] == landing)
            .then_some(())
    })
    .await;
    n.ack(&mut ui).await;

    // They left that window: told, after the wait and no more.
    let left = send(&mut sender_ui, &kim, landing, text("left unread")).await;
    let came = Instant::now();
    let outcome = push_through(
        &backend,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, landing, &left),
    )
    .await;
    eprintln!("left unread: the push takes {:?}", came.elapsed());
    assert_eq!(outcome, PushOutcome::Notified);

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop((ui, active_ui, sender_ui));
    for backend in [backend, active, sender] {
        backend.shutdown().await;
    }
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}
