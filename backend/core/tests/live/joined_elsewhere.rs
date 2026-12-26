//! What another client of the account's, or of someone's it talks to, does
//! at a moment a homeserver's sliding sync says little or nothing of.

use super::{support::tokio, *};
use matrix_sdk::reqwest::Method;

/// The test accounts of this file's tests, which no other test uses: they
/// write the account's direct chats, as any two clients of it would.
const JOINED_ACCOUNTS: std::ops::Range<usize> = 61..67;

/// The test accounts of the test of a call ringing as its invitation is
/// accepted, for the same reason: a device accepting another direct chat of
/// the same account in the same instant can overwrite the mark of this one,
/// which Matrix gives clients no way to prevent.
pub(super) const INVITED_CALL_ACCOUNTS: std::ops::Range<usize> = 67..69;

/// Held for the whole of a test that signs those in: the one above, and the
/// one of a room muted in another app.
pub(super) static INVITED_CALLS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The test accounts of the test of messages right after a join, for the
/// same reason.
const FIRST_MESSAGES_ACCOUNTS: std::ops::Range<usize> = 69..71;

impl OtherClient {
    /// A request as another client makes it, which must succeed.
    pub(super) async fn ask(&self, method: Method, path: &str, body: Value) -> Value {
        let answer = self
            .http
            .request(
                method,
                format!("{}/_matrix/client/v3{path}", self.homeserver),
            )
            .bearer_auth(&self.token)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .expect("an answer");
        let status = answer.status();
        let body = json_of(answer).await;
        assert!(status.is_success(), "{path}: {status} {body}");
        body
    }

    /// Sends a message, which the homeserver took when this returns.
    pub(super) async fn say(&self, room_id: &str, text: &str) -> String {
        let path = format!(
            "/rooms/{}/send/m.room.message/{}",
            urlencode(room_id),
            dirac_core::util::random_id()
        );
        let content = json!({ "msgtype": "m.text", "body": text });
        let sent = self.ask(Method::PUT, &path, content).await;
        sent["event_id"].as_str().expect("an event").to_owned()
    }

    /// Makes a direct chat and invites `user` to it.
    async fn chat_with(&self, user: &str) -> String {
        let made = json!({
            "preset": "trusted_private_chat", "is_direct": true, "invite": [user],
        });
        let made = self.ask(Method::POST, "/createRoom", made).await;
        made["room_id"].as_str().expect("a room").to_owned()
    }
}

/// An invitation that another client of the account's accepts in the moment
/// it comes is a joined room here within seconds, also where the
/// homeserver's sync says nothing of the join after it sent the invitation
/// (Continuwuity).
#[tokio::test(flavor = "multi_thread")]
async fn an_invitation_accepted_elsewhere_as_it_comes_is_a_joined_room() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= JOINED_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let dir = data_dir("accepted-elsewhere");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[JOINED_ACCOUNTS.start]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let phone = OtherClient::login(&homeserver, &accounts[JOINED_ACCOUNTS.start]).await;
    let friend = OtherClient::login(&homeserver, &accounts[JOINED_ACCOUNTS.start + 1]).await;

    let mut slowest = std::time::Duration::ZERO;
    for round in 0..12 {
        let room_id = friend.chat_with(&me).await;
        // At once, and up to a third of a second later: before, while and
        // after the sync brings the invitation.
        tokio::time::sleep(std::time::Duration::from_millis(round * 30)).await;
        phone.join(&room_id).await;
        let joined = std::time::Instant::now();
        ui.until_within(
            std::time::Duration::from_secs(20),
            "the room joined on the phone",
            |ui| (ui.replica(rooms).keyed.get(&room_id)?["membership"] == "joined").then_some(()),
        )
        .await;
        eprintln!("round {round}: joined after {:?}", joined.elapsed());
        slowest = slowest.max(joined.elapsed());
    }
    eprintln!("the slowest: {slowest:?}");

    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(dir);
}

/// A call rings in a direct chat that was never opened on this device, whose
/// members it does not know: a homeserver that loads members lazily names
/// the caller only when asked (Continuwuity). One that rings before the
/// account data marks the chat as direct rings once it does.
#[tokio::test(flavor = "multi_thread")]
async fn a_call_rings_in_a_direct_chat_never_opened_here() {
    const MEMBER: &str = "org.matrix.msc3401.call.member";
    const RING: &str = "org.matrix.msc4075.rtc.notification";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= JOINED_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let dir = data_dir("ring-never-opened");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[JOINED_ACCOUNTS.start + 2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let incoming = ui.subscribe::<p::IncomingCalls>(Some(&me), Empty {}).await;
    let phone = OtherClient::login(&homeserver, &accounts[JOINED_ACCOUNTS.start + 2]).await;
    let friend = OtherClient::login(&homeserver, &accounts[JOINED_ACCOUNTS.start + 3]).await;
    let device = friend.ask(Method::GET, "/account/whoami", json!({})).await;
    let device = device["device_id"].as_str().expect("a device").to_owned();
    let caller = friend.user_id.clone();

    // Each side makes the chat once, once it rings before it is marked, and
    // once as soon as it is there, while the first syncs of it still come.
    for (made_here, marked_late, at_once) in [
        (true, false, false),
        (false, false, false),
        (false, true, false),
        (true, false, true),
        (false, false, true),
    ] {
        let room_id = if made_here {
            let room_id = phone.chat_with(&caller).await;
            friend.join(&room_id).await;
            room_id
        } else {
            let room_id = friend.chat_with(&me).await;
            phone.join(&room_id).await;
            room_id
        };
        let direct = format!("/user/{}/account_data/m.direct", urlencode(&me));
        let mark = || phone.ask(Method::PUT, &direct, json!({ caller.as_str(): [room_id] }));
        if !marked_late {
            mark().await;
        }
        if !at_once {
            ui.wait(rooms, "the chat with the caller", |r| {
                let room = r.keyed.get(&room_id)?;
                (room["membership"] == "joined"
                    && (marked_late
                        || room["directTargets"]
                            .as_array()?
                            .iter()
                            .any(|target| target == caller.as_str())))
                .then_some(())
            })
            .await;
        }
        let now = || {
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as u64
        };
        let room = format!("/rooms/{}", urlencode(&room_id));
        let key = urlencode(&format!("_{caller}_{device}_m.call"));
        let state = format!("{room}/state/{MEMBER}/{key}");
        let member = json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": device,
            "membershipID": format!("{caller}:{device}"),
            "created_ts": now(),
            "expires": 14_400_000,
            "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
            "foci_preferred": [],
        });
        let membership = friend.ask(Method::PUT, &state, member).await;
        let ring = json!({
            "m.mentions": { "user_ids": [], "room": true },
            "notification_type": "ring",
            "m.relates_to": { "rel_type": "m.reference", "event_id": membership["event_id"] },
            "sender_ts": now(),
            "lifetime": 60_000,
            "m.call.intent": "audio",
        });
        let sent = std::time::Instant::now();
        let send = format!("{room}/send/{RING}/never-opened-{}", now());
        friend.ask(Method::PUT, &send, ring).await;
        if marked_late {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            mark().await;
        }
        ui.until_within(
            std::time::Duration::from_secs(20),
            "the call to ring",
            |ui| {
                ui.replica(incoming)
                    .value
                    .as_array()?
                    .iter()
                    .any(|ring| ring["roomId"] == room_id.as_str())
                    .then_some(())
            },
        )
        .await;
        eprintln!(
            "made here: {made_here}, marked late: {marked_late}, at once: {at_once}; \
             rang after {:?}",
            sent.elapsed()
        );
        friend.ask(Method::PUT, &state, json!({})).await;
        ui.until_within(
            std::time::Duration::from_secs(20),
            "the ring to end",
            |ui| {
                ui.replica(incoming)
                    .value
                    .as_array()?
                    .is_empty()
                    .then_some(())
            },
        )
        .await;
    }

    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(dir);
}

/// Direct chats accepted at the same moment, and one another client marks
/// right before, all stay marked as direct: accepting one does not write
/// back the marks as the last sync told them. A chat that loses its mark
/// does not ring.
#[tokio::test(flavor = "multi_thread")]
async fn direct_chats_accepted_at_once_all_stay_direct() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= JOINED_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let dir = data_dir("accepted-at-once");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[JOINED_ACCOUNTS.start + 4]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let phone = OtherClient::login(&homeserver, &accounts[JOINED_ACCOUNTS.start + 4]).await;
    let friend = OtherClient::login(&homeserver, &accounts[JOINED_ACCOUNTS.start + 5]).await;
    let direct = format!("/user/{}/account_data/m.direct", urlencode(&me));

    for round in 0..4 {
        let chats = [
            friend.chat_with(&me).await,
            friend.chat_with(&me).await,
            friend.chat_with(&me).await,
        ];
        for chat in &chats {
            ui.wait(rooms, "the invitation", |r| {
                (r.keyed.get(chat)?["membership"] == "invited").then_some(())
            })
            .await;
        }
        // Another client marks a chat, which no sync has told of yet.
        let elsewhere = format!("!elsewhere-{round}:example.org");
        phone
            .ask(
                Method::PUT,
                &direct,
                json!({ friend.user_id.as_str(): [elsewhere] }),
            )
            .await;
        let joins = chats.clone().map(|chat| {
            ui.start::<p::RoomJoin>(
                Some(&me),
                JoinParams {
                    id_or_alias: chat,
                    via: vec![],
                },
            )
        });
        for join in joins {
            ui.answer::<p::RoomJoin>(join).await.expect("joined");
        }
        let marked = phone.ask(Method::GET, &direct, json!({})).await;
        let marked = marked[friend.user_id.as_str()].as_array().expect("marks");
        for chat in chats.iter().chain([&elsewhere]) {
            assert!(
                marked.iter().any(|room| room == chat.as_str()),
                "round {round}: {chat} lost its mark: {marked:?}"
            );
        }
    }

    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(dir);
}

/// What someone writes right after the account accepted their invitation on
/// another device is announced here once, as any message is: also what came
/// before this device knew of the join. What they wrote before it is not,
/// and neither is what came while Dirac was closed.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_right_after_an_invitation_accepted_elsewhere_is_announced() {
    use std::time::Duration;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= FIRST_MESSAGES_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let dir = data_dir("first-messages");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(
        &mut ui,
        &homeserver,
        &accounts[FIRST_MESSAGES_ACCOUNTS.start],
    )
    .await;
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.room = p::notifications::MessageLevel::NotifyLoud;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules.clone())
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let told = ui
        .subscribe::<p::Notifications>(
            Some(&me),
            p::notifications::NotificationsParams { acknowledges: None },
        )
        .await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the first sync", |r| {
        (r.value["roomListLoaded"] == true && r.value["sync"] == "running").then_some(())
    })
    .await;
    let phone = OtherClient::login(&homeserver, &accounts[FIRST_MESSAGES_ACCOUNTS.start]).await;
    let friend =
        OtherClient::login(&homeserver, &accounts[FIRST_MESSAGES_ACCOUNTS.start + 1]).await;
    let count = |r: &Replica, id: &str| r.values.iter().filter(|v| v["eventId"] == id).count();

    let mut quiet = Vec::new();
    let mut heard = Vec::new();
    let mut joined_before = String::new();
    for round in 0..8u64 {
        let room_id = friend.chat_with(&me).await;
        joined_before.clone_from(&room_id);
        quiet.push(friend.say(&room_id, "before you came").await);
        if round % 2 == 0 {
            ui.wait(rooms, "the invitation", |r| {
                (r.keyed.get(&room_id)?["membership"] == "invited").then_some(())
            })
            .await;
        }
        tokio::time::sleep(Duration::from_millis(round * 40)).await;
        phone.join(&room_id).await;
        let mut sent = Vec::new();
        for wait in [0, 150 + round * 20, 400, 900] {
            tokio::time::sleep(Duration::from_millis(wait)).await;
            let text = format!("round {round}, {wait} ms later");
            sent.push((friend.say(&room_id, &text).await, text));
        }
        let last = std::time::Instant::now();
        for (id, text) in &sent {
            ui.until_within(Duration::from_secs(20), text, |ui| {
                (count(ui.replica(told), id) > 0).then_some(())
            })
            .await;
        }
        eprintln!("round {round}: all four told after {:?}", last.elapsed());
        heard.extend(sent);
    }
    // Long enough for a second telling, or one of what is no news.
    let until = std::time::Instant::now() + Duration::from_secs(4);
    while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
        ui.pump(left).await;
    }
    for (id, text) in &heard {
        assert_eq!(count(ui.replica(told), id), 1, "{text}");
    }
    for id in &quiet {
        assert_eq!(count(ui.replica(told), id), 0, "told from before the join");
    }

    // While Dirac is closed: no news once it starts.
    let known = friend.chat_with(&me).await;
    ui.wait(rooms, "the invitation", |r| {
        (r.keyed.get(&known)?["membership"] == "invited").then_some(())
    })
    .await;
    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let unknown = friend.chat_with(&me).await;
    let mut closed = Vec::new();
    for room_id in [&known, &unknown] {
        phone.join(room_id).await;
    }
    for room_id in [&joined_before, &known, &unknown] {
        closed.push(friend.say(room_id, "while you were away").await);
    }
    // More rooms than the first response after a start brings, all newer:
    // those three come a while later, each with its join.
    for n in 0..30 {
        let made = json!({ "name": format!("Shelf {n}"), "preset": "private_chat" });
        phone.ask(Method::POST, "/createRoom", made).await;
    }
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;
    let told = ui
        .subscribe::<p::Notifications>(
            Some(&me),
            p::notifications::NotificationsParams { acknowledges: None },
        )
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    for room_id in [&known, &unknown] {
        ui.until_within(Duration::from_secs(20), "the room joined meanwhile", |ui| {
            (ui.replica(rooms).keyed.get(room_id)?["membership"] == "joined").then_some(())
        })
        .await;
    }
    let until = std::time::Instant::now() + Duration::from_secs(8);
    while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
        ui.pump(left).await;
    }
    for id in &closed {
        assert_eq!(
            count(ui.replica(told), id),
            0,
            "told from while it was closed"
        );
    }

    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(dir);
}

/// A room muted in another app is muted here as well, though this device's
/// own rules say nothing of it: it counts nothing and lets no call ring, and
/// a start says so from its first word on. Unmuted here, it counts and rings
/// again, and is unmuted for the other app.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_muted_in_another_app_is_muted_here() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _taken = INVITED_CALLS.lock().await;
    let ours = INVITED_CALL_ACCOUNTS;
    assert!(
        accounts.len() >= ours.end,
        "this test needs accounts of its own"
    );
    let dir = data_dir("muted-elsewhere");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[ours.start]).await;
    let bob = login(&mut ui, &homeserver, &accounts[ours.start + 1]).await;
    let whoami = "/_matrix/client/v3/account/whoami".to_owned();
    let whoami = raw_get(&mut ui, &alice, whoami).await;
    let device_id = whoami["device_id"].as_str().unwrap().to_owned();
    let room_id = join_after(
        &mut ui,
        &alice,
        &bob,
        "Not now",
        async |_: &mut Ui, _: &str| {},
    )
    .await;
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    send_now(&mut ui, &alice, &room_id, "m.room.message", text("Lunch?")).await;
    ui.wait(rooms, "the message to count", |r| {
        let (_, notifications, _, muted) = unread_of(r, &room_id)?;
        (notifications > 0 && !muted).then_some(())
    })
    .await;

    // The rule as Element writes it.
    let rule = format!("/_matrix/client/v3/pushrules/global/override/{room_id}");
    ui.request::<p::RawRequest>(
        Some(&bob),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: rule.clone(),
            query: None,
            body: Some(json!({
                "actions": [],
                "conditions": [{ "kind": "event_match", "key": "room_id", "pattern": room_id }],
            })),
        },
    )
    .await;
    let quiet = |r: &support::Replica| {
        let (_, notifications, mentions, muted) = unread_of(r, &room_id)?;
        (muted && notifications == 0 && mentions == 0).then_some(())
    };
    ui.wait(rooms, "the room to be muted", quiet).await;
    let incoming = ui.subscribe::<p::IncomingCalls>(Some(&bob), Empty {}).await;
    let ring = ring_bob(&mut ui, &alice, &device_id, &bob, &room_id).await;
    send_now(&mut ui, &alice, &room_id, "m.room.message", text("Hello?")).await;
    ui.wait(rooms, "what came after the call", |r| {
        (unread_of(r, &room_id)?.0 >= 2).then_some(())
    })
    .await;
    pump_for(&mut ui, std::time::Duration::from_secs(5)).await;
    assert!(
        !ui.replica(incoming)
            .values
            .iter()
            .any(|calls| rings(calls, &room_id, &ring).is_some()),
        "a call in a muted room does not ring"
    );
    assert!(quiet(ui.replica(rooms)).is_some(), "nothing counts");
    hang_up(&mut ui, &alice, &device_id, &room_id).await;

    drop(ui);
    backend.shutdown().await;
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    let first = ui
        .wait(rooms, "the room after a start", |r| unread_of(r, &room_id))
        .await;
    assert!(
        first.3 && first.1 == 0,
        "muted from the start on: {first:?}"
    );

    let unmute = p::notifications::MuteRoomParams {
        room_id: room_id.clone(),
        muted: false,
    };
    ui.request::<p::NotificationsMuteRoom>(Some(&bob), unmute)
        .await;
    ui.wait(rooms, "the messages to count again", |r| {
        let (_, notifications, _, muted) = unread_of(r, &room_id)?;
        (notifications > 0 && !muted).then_some(())
    })
    .await;
    let gone = ui
        .try_request::<p::RawRequest>(
            Some(&bob),
            RawRequestParams {
                method: "GET".to_owned(),
                path: rule,
                query: None,
                body: None,
            },
        )
        .await
        .expect_err("the rule is gone");
    assert_eq!(gone.matrix.unwrap().errcode, "M_NOT_FOUND");
    let incoming = ui.subscribe::<p::IncomingCalls>(Some(&bob), Empty {}).await;
    let ring = ring_bob(&mut ui, &alice, &device_id, &bob, &room_id).await;
    ui.wait(incoming, "the call to ring", |r| {
        rings(&r.value, &room_id, &ring)
    })
    .await;
    hang_up(&mut ui, &alice, &device_id, &room_id).await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
