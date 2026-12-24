//! Three sessions of one account: the user is at one, and the others stay
//! silent for what they read or write there, the one that syncs and the one
//! a push wakes; and lose no time where the user is at none.

use std::time::{Duration, Instant};

use super::*;
use crate::support::{Proxy, Verdict};
// The apps' runtime, as for every test here (not the crate of the same name).
use super::tokio;

/// One of these tests at a time: they share the account the user reads with.
static TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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

/// Longer than a room is in front of the user before the other devices are
/// told (`STAYED`), with room for them to hear it.
const STAYED: Duration = Duration::from_secs(4);

/// A window there says what the user has in front of them in it.
async fn in_front(ui: &mut Ui, account: &str, room: Option<&str>) {
    ui.request::<p::NotificationsInFront>(
        Some(account),
        p::notifications::InFrontParams {
            window: "the one window".to_owned(),
            room_id: room.map(ToOwned::to_owned),
        },
    )
    .await;
}

/// Replies to `root`, the user's own message, in its thread: it names them, and
/// the window that shows the room does not read it.
async fn answer(ui: &mut Ui, from: &str, room: &str, root: &str, content: Value) -> String {
    let focus = Focus::Thread {
        root_id: root.to_owned(),
    };
    send_replying(ui, from, room, focus, Some(root.to_owned()), content).await
}

/// The caller rings the room, as a call that starts there does.
async fn ring(caller: &OtherClient, room: &str) {
    let put = matrix_sdk::reqwest::Method::PUT;
    let device = caller
        .ask(
            matrix_sdk::reqwest::Method::GET,
            "/account/whoami",
            json!({}),
        )
        .await;
    let device = device["device_id"].as_str().expect("a device");
    let user = &caller.user_id;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let room = format!("/rooms/{}", enc(room));
    let key = enc(&format!("_{user}_{device}_m.call"));
    let state = format!("{room}/state/org.matrix.msc3401.call.member/{key}");
    let member = json!({
        "application": "m.call", "call_id": "", "scope": "m.room", "device_id": device,
        "membershipID": format!("{user}:{device}"), "created_ts": now, "expires": 14_400_000,
        "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
        "foci_preferred": [],
    });
    let member = caller.ask(put.clone(), &state, member).await;
    let send = format!("{room}/send/org.matrix.msc4075.rtc.notification/ring-{now}");
    let ring = json!({
        "m.mentions": { "user_ids": [], "room": true }, "notification_type": "ring",
        "m.relates_to": { "rel_type": "m.reference", "event_id": member["event_id"] },
        "sender_ts": now, "lifetime": 60_000, "m.call.intent": "audio",
    });
    caller.ask(put, &send, ring).await;
}

/// A room of two, at the account's own notification rules.
async fn talk(
    sender: &mut Ui,
    from: &str,
    ui: &mut Ui,
    me: &str,
    direct: bool,
    encrypted: bool,
) -> String {
    let mut request = json!({ "invite": [me], "is_direct": direct });
    request["preset"] = json!("trusted_private_chat");
    if encrypted {
        request["initial_state"] = json!([{
            "type": "m.room.encryption", "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }]);
    }
    let room = sender
        .request::<p::RoomCreate>(Some(from), CreateRoomParams { request })
        .await
        .room_id;
    join(ui, me, &room).await;
    room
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
    let _turn = TURN.lock().await;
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
    let _turn = TURN.lock().await;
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
            .any(|v| v["roomId"] == landing && v["eventId"].is_null())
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

/// What comes in the room the user has in front of them on one device does
/// not alert the device that syncs beside it, though nothing there reads it
/// (a reply in a thread, a view scrolled up): at the default rules, in a
/// room and a direct chat, encrypted and not. A call rings all the same, and
/// once nobody is at that window, messages are told again.
#[tokio::test(flavor = "multi_thread")]
async fn a_syncing_device_is_silent_for_what_is_in_front_of_the_user_on_another() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _turn = TURN.lock().await;
    let dirs = ["front", "beside", "kim"].map(|n| data_dir(&format!("elsewhere-{n}")));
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
    until_sync(&mut ui, &me, "running").await;
    let n = notifier(&mut ui, &me).await;

    for (direct, encrypted) in [(false, false), (true, false), (false, true), (true, true)] {
        let what = format!("direct {direct}, encrypted {encrypted}");
        let room = talk(&mut sender_ui, &kim, &mut ui, &me, direct, encrypted).await;
        knows(&mut active_ui, &me, &room).await;
        knows(&mut ui, &me, &room).await;
        settle(&mut ui, Duration::from_secs(1)).await;
        let root = send(&mut active_ui, &me, &room, text("what the user said")).await;
        settle(&mut ui, Duration::from_secs(1)).await;

        // Opened, and nothing of it read.
        in_front(&mut active_ui, &me, Some(&room)).await;
        settle(&mut ui, STAYED).await;
        let mut silent = Vec::new();
        for (threaded, content) in [
            (true, mention("in a thread", &me)),
            (false, mention("by name", &me)),
            (true, mention("there again", &me)),
            (false, text("plain")),
        ] {
            silent.push(if threaded {
                answer(&mut sender_ui, &kim, &room, &root, content).await
            } else {
                send(&mut sender_ui, &kim, &room, content).await
            });
            settle(&mut ui, Duration::from_millis(700)).await;
        }
        settle(&mut ui, SETTLED).await;
        let heard = told(ui.replica(n.told), &[&room]);
        let loud = silent.iter().filter(|id| heard.contains(id)).count();
        assert_eq!(loud, 0, "{what}: alerted for some of {}", silent.len());

        // A call rings here too, in front of them there or not.
        if direct && !encrypted {
            let incoming = ui.subscribe::<p::IncomingCalls>(Some(&me), Empty {}).await;
            let caller = OtherClient::login(&homeserver, &accounts[4]).await;
            ring(&caller, &room).await;
            ui.wait(incoming, "the call to ring", |r| {
                r.value
                    .as_array()?
                    .iter()
                    .any(|ring| ring["roomId"] == room.as_str())
                    .then_some(())
            })
            .await;
            ui.unsubscribe(incoming);
        }

        // The user left that window.
        in_front(&mut active_ui, &me, None).await;
        settle(&mut ui, Duration::from_secs(1)).await;
        let left = send(&mut sender_ui, &kim, &room, mention("gone?", &me)).await;
        let sent = Instant::now();
        ui.wait(n.told, "what came once they had left", |r| {
            r.values
                .iter()
                .any(|v| v["eventId"] == left.as_str())
                .then_some(())
        })
        .await;
        eprintln!(
            "{what}: {} silent, left unread told {:?} on",
            silent.len(),
            sent.elapsed()
        );
    }

    drop((active_ui, ui, sender_ui));
    for backend in [active, idle, sender] {
        backend.shutdown().await;
    }
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// The same of a device a push wakes, which has nothing but what it asks the
/// homeserver for: in a room the user read or wrote nothing in lately.
#[tokio::test(flavor = "multi_thread")]
async fn a_pushed_device_is_silent_for_what_is_in_front_of_the_user_on_another() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _turn = TURN.lock().await;
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let dirs = ["front-phone", "front-there", "front-kim"].map(data_dir);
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
    set_token(&mut ui, &me, &format!("{run}-key")).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let mut n = notifier(&mut ui, &me).await;
    let mut rooms = Vec::new();
    for (direct, encrypted) in [(false, false), (true, false), (false, true), (true, true)] {
        let room = talk(&mut sender_ui, &kim, &mut ui, &me, direct, encrypted).await;
        knows(&mut active_ui, &me, &room).await;
        knows(&mut ui, &me, &room).await;
        rooms.push((room, format!("direct {direct}, encrypted {encrypted}")));
    }
    until_sync(&mut ui, &me, "running").await;
    settle(&mut ui, Duration::from_secs(1)).await;
    backend.set_background(true);
    until_sync_state(&mut ui, &me, "idle").await;

    for (room, what) in &rooms {
        let root = send(&mut sender_ui, &kim, room, text("the start of it")).await;
        push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, room, &root)).await;
        in_front(&mut active_ui, &me, Some(room)).await;
        tokio::time::sleep(STAYED).await;
        for threaded in [true, false] {
            let content = mention(&format!("threaded {threaded}"), &me);
            let id = if threaded {
                answer(&mut sender_ui, &kim, room, &root, content).await
            } else {
                send(&mut sender_ui, &kim, room, content).await
            };
            let came = Instant::now();
            let outcome =
                push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, room, &id)).await;
            eprintln!("{what}: the push takes {:?}", came.elapsed());
            assert_eq!(outcome, PushOutcome::Nothing, "{what}");
            assert!(!told(ui.replica(n.told), &[room]).contains(&id), "{what}");
        }
        in_front(&mut active_ui, &me, None).await;
        let left = send(&mut sender_ui, &kim, room, mention("gone?", &me)).await;
        let outcome =
            push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, room, &left)).await;
        assert_eq!(outcome, PushOutcome::Notified, "{what}: left");
        n.ack(&mut ui).await;
    }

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

/// The same while the device in front waits for the sender's devices, which
/// it asks the homeserver for before it shows the first message of theirs
/// that notifies, when it does not know them yet: it says at once all the
/// same that this message came in front of the user, and the next, which
/// comes while it waits.
#[tokio::test(flavor = "multi_thread")]
async fn a_pushed_device_is_silent_for_what_is_in_front_while_the_senders_devices_are_asked_for() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _turn = TURN.lock().await;
    // The sender's devices, asked for by the device in front, come much
    // later than it waits for them.
    let slow: Arc<std::sync::Mutex<Option<String>>> = Default::default();
    let held = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let proxy = Proxy::start(&homeserver, {
        let (slow, held) = (slow.clone(), held.clone());
        move |request| {
            let asks = slow.lock().unwrap().as_ref().is_some_and(|user| {
                request.path.ends_with("/keys/query")
                    && request.body["device_keys"].get(user).is_some()
            });
            if asks {
                held.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Verdict::Hold(Duration::from_secs(30))
            } else {
                Verdict::Forward
            }
        }
    })
    .await;
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let dirs = ["asked-phone", "asked-there", "asked-kim"].map(data_dir);
    let (backend, host) = start_with_host(&dirs[0]).await;
    let active = start(&dirs[1]).await;
    let sender = start(&dirs[2]).await;
    let (mut ui, mut active_ui, mut sender_ui) = (
        Ui::connect(&backend),
        Ui::connect(&active),
        Ui::connect(&sender),
    );
    let me = login(&mut ui, &homeserver, &accounts[5]).await;
    assert_eq!(login(&mut active_ui, &proxy.url, &accounts[5]).await, me);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    *slow.lock().unwrap() = Some(kim.clone());
    set_token(&mut ui, &me, &format!("{run}-key")).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let mut n = notifier(&mut ui, &me).await;
    // A room, not a direct chat: its first message notifies nobody.
    let room = talk(&mut sender_ui, &kim, &mut ui, &me, false, true).await;
    knows(&mut active_ui, &me, &room).await;
    knows(&mut ui, &me, &room).await;
    until_sync(&mut ui, &me, "running").await;
    settle(&mut ui, Duration::from_secs(1)).await;
    backend.set_background(true);
    until_sync_state(&mut ui, &me, "idle").await;

    let root = send(&mut sender_ui, &kim, &room, text("the start of it")).await;
    push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, &room, &root)).await;
    in_front(&mut active_ui, &me, Some(&room)).await;
    tokio::time::sleep(STAYED).await;
    for threaded in [false, true] {
        let content = mention(&format!("threaded {threaded}"), &me);
        let id = if threaded {
            answer(&mut sender_ui, &kim, &room, &root, content).await
        } else {
            send(&mut sender_ui, &kim, &room, content).await
        };
        let came = Instant::now();
        let outcome =
            push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, &room, &id)).await;
        eprintln!("threaded {threaded}: the push takes {:?}", came.elapsed());
        assert_eq!(outcome, PushOutcome::Nothing, "threaded {threaded}");
        assert!(!told(ui.replica(n.told), &[&room]).contains(&id));
    }
    assert!(
        held.load(std::sync::atomic::Ordering::SeqCst) > 0,
        "the device in front asked for the sender's devices"
    );
    *slow.lock().unwrap() = None;
    in_front(&mut active_ui, &me, None).await;
    let left = send(&mut sender_ui, &kim, &room, mention("gone?", &me)).await;
    let outcome = push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, &room, &left)).await;
    assert_eq!(outcome, PushOutcome::Notified, "left");
    n.ack(&mut ui).await;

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

/// A push of the count alone, which a homeserver sends after a read on
/// another device and which names no room, takes down the notification of
/// the room read there, with every message in it, and no other: not one of
/// a room still unread, nor an invitation nobody answered, which a count of
/// zero leaves too.
#[tokio::test(flavor = "multi_thread")]
async fn a_changed_count_takes_down_the_room_read_on_another_device_alone() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _turn = TURN.lock().await;
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let dirs = ["count-phone", "count-there", "count-kim"].map(data_dir);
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
    for name in ["Pantry", "Loft"] {
        rooms.push(room_with(&mut sender_ui, &kim, &mut ui, &me, name).await);
    }
    let (pantry, loft) = (rooms[0].as_str(), rooms[1].as_str());
    set_token(&mut ui, &me, &format!("{run}-key")).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let mut n = notifier(&mut ui, &me).await;
    until_sync(&mut ui, &me, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &me, "idle").await;
    let porch = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Porch", "invite": [me.as_str()] }),
            },
        )
        .await
        .room_id;
    let count = |unread: u64| Push {
        tag: tag.clone(),
        room_id: None,
        event_id: None,
        unread: Some(unread),
        high_priority: false,
    };
    let taken_down = |ui: &Ui, n: &Notifier, from: usize| -> Vec<Value> {
        ui.replica(n.clears).values[from..]
            .iter()
            .filter(|v| !v.is_null())
            .cloned()
            .collect()
    };

    // More in one room than the backend lists of it.
    let mut pantry_last = String::new();
    for i in 0..10 {
        pantry_last = send(&mut sender_ui, &kim, pantry, text(&format!("shelf {i}"))).await;
        let outcome = push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, pantry, &pantry_last),
        )
        .await;
        assert_eq!(outcome, PushOutcome::Notified);
    }
    let in_loft = send(&mut sender_ui, &kim, loft, text("a box")).await;
    let invitation = invite_event(&mut sender_ui, &kim, &porch, &me).await;
    for (room, id) in [(loft, &in_loft), (porch.as_str(), &invitation)] {
        let outcome = push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, room, id)).await;
        assert_eq!(outcome, PushOutcome::Notified);
    }

    // It changed, and nothing of what is shown was read.
    let from = ui.replica(n.clears).values.len();
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], count(3)).await,
        PushOutcome::Nothing
    );
    assert_eq!(taken_down(&ui, &n, from), Vec::<Value>::new());

    // The pantry read on the other device.
    read_at(&mut active_ui, &me, pantry, &pantry_last).await;
    // Nothing on the device takes it down yet: it is not forgotten.
    assert!(matches!(
        push_through(&backend, &mut ui, &mut [], count(2)).await,
        PushOutcome::Failed(_)
    ));
    let from = ui.replica(n.clears).values.len();
    let came = Instant::now();
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], count(2)).await,
        PushOutcome::Cleared
    );
    eprintln!("a changed count takes {:?}", came.elapsed());
    let gone = taken_down(&ui, &n, from);
    assert_eq!(gone.len(), 1, "one notification went, at once: {gone:?}");
    assert_eq!(gone[0]["roomId"], pantry);
    assert!(gone[0]["eventId"].is_null(), "the whole of it: {gone:?}");

    // Once.
    let from = ui.replica(n.clears).values.len();
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], count(2)).await,
        PushOutcome::Nothing
    );
    assert_eq!(taken_down(&ui, &n, from), Vec::<Value>::new());

    // Everything read; the invitation still waits for an answer.
    read_at(&mut active_ui, &me, loft, &in_loft).await;
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], count(0)).await,
        PushOutcome::Cleared
    );
    let gone = taken_down(&ui, &n, from);
    assert_eq!(gone.len(), 1, "{gone:?}");
    // Other tests use the account too: their rooms may be unread.
    let stay = gone[0]["unreadRooms"]
        .as_array()
        .expect("the rooms that stay");
    assert!(stay.contains(&json!(porch)), "{gone:?}");
    for read in [pantry, loft] {
        assert!(!stay.contains(&json!(read)), "{read} was read: {gone:?}");
    }

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    // Other tests share the account.
    active_ui
        .request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: "POST".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{}/leave", enc(&porch)),
                query: None,
                body: Some(json!({})),
            },
        )
        .await;
    drop((ui, active_ui, sender_ui));
    for backend in [backend, active, sender] {
        backend.shutdown().await;
    }
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// End to end on the rig: what the homeserver itself pushes once a room is
/// read on another device takes that room's notification down while another
/// room stays unread. Continuwuity pushes nothing then.
#[tokio::test(flavor = "multi_thread")]
async fn what_the_homeserver_pushes_after_a_read_takes_the_room_down() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _turn = TURN.lock().await;
    let (Some(gateway), Ok(capture)) = (fake_gateway(), std::env::var("DIRAC_TEST_PUSH_CAPTURE"))
    else {
        eprintln!("skipped: no fake push gateway on this rig");
        return;
    };
    let key = format!("dirac-test-{}-key", dirac_core::util::random_id());
    let dirs = ["badge-phone", "badge-there", "badge-kim"].map(data_dir);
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
    for name in ["Cabin", "Harbor"] {
        rooms.push(room_with(&mut sender_ui, &kim, &mut ui, &me, name).await);
    }
    ui.request::<p::PushSetToken>(None, token_to(Some(&key), &gateway))
        .await;
    until_push_state(&mut ui, &me, "set").await;
    kept_tag(&mut ui, &host, &me).await;
    let mut n = notifier(&mut ui, &me).await;
    until_sync(&mut ui, &me, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &me, "idle").await;
    let mut last = Vec::new();
    for room in &rooms {
        let id = send(&mut sender_ui, &kim, room, text("to be read")).await;
        let push = push_of(&captured(&capture, room, &id, &key).await, &key);
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], push).await,
            PushOutcome::Notified
        );
        last.push(id);
    }

    let before = counts_alone(&capture, &key).await.len();
    let read = Instant::now();
    read_at(&mut active_ui, &me, &rooms[0], &last[0]).await;
    let posted = loop {
        let all = counts_alone(&capture, &key).await;
        if all.len() > before {
            break all.last().cloned();
        }
        if read.elapsed() > Duration::from_secs(15) {
            break None;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    if let Some(posted) = posted {
        eprintln!(
            "the homeserver pushed {posted} {:?} after the read",
            read.elapsed()
        );
        assert!(posted["notification"].get("room_id").is_none(), "{posted}");
        let from = ui.replica(n.clears).values.len();
        let outcome = push_through(&backend, &mut ui, &mut [&mut n], push_of(&posted, &key)).await;
        eprintln!("taken down {:?} after the read", read.elapsed());
        assert_eq!(outcome, PushOutcome::Cleared);
        let gone = &ui.replica(n.clears).values[from..];
        assert_eq!(gone.len(), 1, "{gone:?}");
        assert_eq!(gone[0]["roomId"], rooms[0].as_str(), "{gone:?}");
    } else {
        let continuwuity = reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .expect("the homeserver answers")
            .status()
            .is_success();
        assert!(continuwuity, "the homeserver pushed no count after a read");
    }

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway))
        .await;
    drop((ui, active_ui, sender_ui));
    for backend in [backend, active, sender] {
        backend.shutdown().await;
    }
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// The pushes of the count alone the fake gateway got for `key`, with
/// something still unread.
async fn counts_alone(capture: &str, key: &str) -> Vec<Value> {
    let captures = reqwest::get(capture)
        .await
        .expect("the fake gateway answers")
        .text()
        .await
        .expect("the captures");
    let captures: Vec<Value> = serde_json::from_str(&captures).expect("captures as JSON");
    captures
        .into_iter()
        .filter(|body| {
            let notification = &body["notification"];
            notification.get("event_id").is_none()
                && notification["counts"]["unread"].as_u64() > Some(0)
                && notification["devices"]
                    .as_array()
                    .is_some_and(|d| d.iter().any(|d| d["pushkey"] == key))
        })
        .collect()
}
