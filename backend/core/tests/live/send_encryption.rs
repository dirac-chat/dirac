use std::time::{Duration, Instant};

use matrix_sdk::reqwest::Method;

use super::{
    CreateRoomParams, Empty, JoinParams, OtherClient, Proxy, ReactParams, RoomParams, Ui, Verdict,
    answer_to, attachment, data_dir, joined_in_list, json, json_of, live, live_timeline, login,
    messages, p, r_str, send_text_with_txn, sent_event, some_bytes, start, start_with_host,
    to_widget, tokio, urlencode,
};
use matrix_sdk::ruma::MilliSecondsSinceUnixEpoch;
use p::timeline::Focus;

/// Rings the room as Element Call does: through the driver of a widget that
/// joins the room's call. Returns the driver's answer.
async fn ring_through_a_widget(ui: &mut Ui, account: &str, room_id: &str) -> serde_json::Value {
    const WIDGET: &str = "live-ring";
    const RING: &str = "org.matrix.msc4075.rtc.notification";
    let call = ui
        .subscribe::<p::Call>(
            Some(account),
            p::calls::CallParams {
                room_id: room_id.to_owned(),
                widget_id: WIDGET.to_owned(),
                url: "https://call.example.org/".to_owned(),
                answering: None,
                launch: None,
            },
        )
        .await;
    let call_id = r_str(&ui.replica(call).values[0], "callId").to_owned();
    let say = |message: serde_json::Value| p::calls::FromWidgetParams {
        call_id: call_id.clone(),
        message: message.to_string(),
    };
    let request = |id: &str, action: &str, data: serde_json::Value| {
        json!({
            "api": "fromWidget", "widgetId": WIDGET, "requestId": id,
            "action": action, "data": data,
        })
    };
    ui.request::<p::CallFromWidget>(
        Some(account),
        say(request("loaded", "content_loaded", json!({}))),
    )
    .await;
    for (action, response) in [
        (
            "capabilities",
            json!({ "capabilities": [format!("org.matrix.msc2762.send.event:{RING}")] }),
        ),
        ("notify_capabilities", json!({})),
    ] {
        let mut reply = ui
            .wait(call, action, |r| {
                to_widget(r)
                    .into_iter()
                    .find(|m| m["api"] == "toWidget" && m["action"] == action)
            })
            .await;
        reply["response"] = response;
        ui.request::<p::CallFromWidget>(Some(account), say(reply))
            .await;
    }
    let now: u64 = MilliSecondsSinceUnixEpoch::now().get().into();
    let ring = json!({
        "type": RING,
        "content": {
            "sender_ts": now, "lifetime": 30_000, "notification_type": "ring",
            "m.mentions": { "user_ids": [], "room": true },
        },
    });
    ui.request::<p::CallFromWidget>(Some(account), say(request("ring", "send_event", ring)))
        .await;
    let answer = answer_to(ui, call, "ring").await;
    ui.unsubscribe(call);
    answer
}

/// What is sent into a room without encryption the moment it is there goes
/// out at once: a call's ring, which its widget gives up after nine seconds,
/// a text, a file and a reaction. In a room made here, one another device of
/// the account's made, and one joined from an invitation.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_plain_room_takes_what_is_sent_at_once() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let elsewhere = OtherClient::login(&homeserver, &accounts[0]).await;
    let friend = OtherClient::login(&homeserver, &accounts[1]).await;
    let dir = data_dir("plain-at-once");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let direct = |with: &str| json!({ "preset": "trusted_private_chat", "is_direct": true, "invite": [with] });
    let group = json!({ "preset": "private_chat", "name": "Open" });
    // Without an invitation nothing shows here that another device's creation
    // is over, and what is sent waits out the settle time.
    let mut shared = group.clone();
    shared["invite"] = json!([friend.user_id]);

    let mut late = Vec::new();
    let mut made = Vec::new();
    for (case, request) in [
        ("a direct chat made here", direct(&friend.user_id)),
        ("a direct chat made elsewhere", direct(&friend.user_id)),
        ("a direct chat one was invited to", direct(&me)),
        ("a room made here", group),
        ("a room made elsewhere", shared),
    ] {
        let begun = Instant::now();
        let room_id = if case.ends_with("here") {
            let request = CreateRoomParams { request };
            ui.request::<p::RoomCreate>(Some(&me), request)
                .await
                .room_id
        } else {
            let maker = if case.ends_with("to") {
                &friend
            } else {
                &elsewhere
            };
            let answer = maker.ask(Method::POST, "/createRoom", request).await;
            r_str(&answer, "room_id").to_owned()
        };
        made.push(room_id.clone());
        let mut hello = None;
        if case.contains("direct") {
            if case.ends_with("to") {
                let params = JoinParams {
                    id_or_alias: room_id.clone(),
                    via: vec![],
                };
                ui.request::<p::RoomJoin>(Some(&me), params).await;
            } else {
                let join = format!("/rooms/{}/join", urlencode(&room_id));
                friend.ask(Method::POST, &join, json!({})).await;
            }
            hello = Some(friend.say(&room_id, "Hello").await);
        }
        joined_in_list(&mut ui, &me, &room_id).await;
        let there = begun.elapsed();
        let questions = |part: &str| proxy.count_all(&["GET", part]);
        let asked = questions("/state");

        let mut took = Vec::new();
        let started = Instant::now();
        let ring = ring_through_a_widget(&mut ui, &me, &room_id).await;
        took.push(("ring", started.elapsed(), ring["event_id"].is_string()));

        let txn = dirac_core::util::random_id();
        let started = Instant::now();
        send_text_with_txn(&mut ui, &me, &room_id, "At once", &txn).await;
        let text = sent_event(&mut ui, &me, &room_id, &txn).await;
        took.push(("text", started.elapsed(), text["type"] == "m.room.message"));

        host.put_file("at-once.png", some_bytes(1024, 7));
        let mut file = attachment(
            &room_id,
            Focus::Live,
            "at-once.png",
            "at-once.png",
            json!({}),
        );
        let txn = dirac_core::util::random_id();
        file.txn_id = Some(txn.clone());
        let started = Instant::now();
        ui.request::<p::TimelineSendAttachment>(Some(&me), file)
            .await;
        let file = sent_event(&mut ui, &me, &room_id, &txn).await;
        took.push(("file", started.elapsed(), file["type"] == "m.room.message"));

        if let Some(hello) = hello {
            let timeline = ui
                .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
                .await;
            let item_id = ui
                .wait(timeline, "the friend's message", |r| {
                    messages(&r.list)
                        .iter()
                        .find(|(item, _)| item["eventId"] == hello.as_str())
                        .map(|(item, _)| r_str(item, "id").to_owned())
                })
                .await;
            let started = Instant::now();
            let react = ReactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                key: "👍".to_owned(),
                shortcode: None,
                join: None,
            };
            ui.request::<p::TimelineReact>(Some(&me), react).await;
            ui.wait(timeline, "the reaction to be sent", |r| {
                messages(&r.list)
                    .iter()
                    .any(|(item, _)| item["reactions"][0]["senders"][0]["pending"] == false)
                    .then_some(())
            })
            .await;
            took.push(("reaction", started.elapsed(), true));
            ui.unsubscribe(timeline);
        }
        eprintln!(
            "{case}: there after {there:?}; {took:?}; {} questions about its state",
            questions("/state") - asked
        );
        for (what, time, went) in took {
            if !went || time > Duration::from_secs(8) {
                late.push(format!("{what} in {case}: {time:?}, sent: {went}"));
            }
        }
    }
    assert!(late.is_empty(), "late or lost: {late:#?}");

    for room_id in made {
        ui.request::<p::RoomLeave>(Some(&me), RoomParams { room_id })
            .await;
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Homeservers name a new room and invite to it after its initial state, as
/// the specification has it: who sees either knows whether the room was made
/// encrypted.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_rooms_initial_state_comes_before_its_name_and_invitations() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let maker = OtherClient::login(&homeserver, &accounts[0]).await;
    let friend = OtherClient::login(&homeserver, &accounts[1]).await;
    for preset in ["trusted_private_chat", "private_chat", "public_chat"] {
        let request = json!({
            "preset": preset, "name": "In order", "topic": "Order",
            "invite": [friend.user_id],
            "initial_state": [
                { "type": "org.example.first", "state_key": "", "content": {} },
                {
                    "type": "m.room.encryption", "state_key": "",
                    "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                },
            ],
        });
        let answer = maker.ask(Method::POST, "/createRoom", request).await;
        let room = urlencode(r_str(&answer, "room_id"));
        let page = maker
            .ask(
                Method::GET,
                &format!("/rooms/{room}/messages?dir=f&limit=50"),
                json!({}),
            )
            .await;
        let order: Vec<String> = page["chunk"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|event| {
                let other = r_str(event, "type") == "m.room.member"
                    && event["state_key"] == friend.user_id.as_str();
                if other {
                    "invite".to_owned()
                } else {
                    r_str(event, "type").to_owned()
                }
            })
            .collect();
        eprintln!("{preset}: {order:?}");
        let at = |kind: &str| order.iter().position(|one| one == kind).expect(kind);
        for later in ["m.room.name", "m.room.topic", "invite"] {
            assert!(at("m.room.encryption") < at(later), "{later}: {order:?}");
        }
        maker
            .ask(Method::POST, &format!("/rooms/{room}/leave"), json!({}))
            .await;
    }
}

/// The test accounts of the next test: the next new room in the first one's list
/// is the one made there, which no other test's may be.
const SEALED_ACCOUNTS: std::ops::Range<usize> = 95..97;

/// What is written at once in a room that nobody asked to be encrypted never
/// stands in clear in one that is: a homeserver may turn encryption on in
/// every new room by itself. Rooms are made here, and by another device of the
/// account while this one watches its list and writes the moment they show,
/// which is before their creation is over: they have a long initial state.
/// Every sync leaves encryption events out, so that this device learns of them
/// only by asking. On a homeserver without such a setting everything goes in
/// clear, as it should. `DIRAC_TEST_ROUNDS` sets
/// how many rooms (4), `DIRAC_TEST_ENCRYPTS_BY_ITSELF` that every one of them
/// has to end encrypted.
#[tokio::test(flavor = "multi_thread")]
async fn nothing_is_in_clear_in_a_room_the_homeserver_encrypted_by_itself() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= SEALED_ACCOUNTS.end,
        "this test needs accounts of its own"
    );
    let [own, other] = &accounts[SEALED_ACCOUNTS] else {
        unreachable!()
    };
    let rounds = std::env::var("DIRAC_TEST_ROUNDS")
        .ok()
        .and_then(|rounds| rounds.parse().ok())
        .unwrap_or(4);
    let by_itself = std::env::var_os("DIRAC_TEST_ENCRYPTS_BY_ITSELF").is_some();
    let proxy = Proxy::start(&homeserver, |seen| {
        if !seen.path.ends_with("/sync") {
            return Verdict::Forward;
        }
        Verdict::Edit(Box::new(|status, mut body| {
            let rooms = body
                .get_mut("rooms")
                .and_then(|rooms| rooms.as_object_mut());
            for room in rooms.into_iter().flat_map(|rooms| rooms.values_mut()) {
                for field in ["required_state", "timeline"] {
                    if let Some(events) = room.get_mut(field).and_then(|it| it.as_array_mut()) {
                        events.retain(|event| event["type"] != "m.room.encryption");
                    }
                }
            }
            (status, body)
        }))
    })
    .await;
    let long: Vec<_> = (0..300)
        .map(|n| json!({ "type": "org.example.part", "state_key": n.to_string(), "content": { "n": n } }))
        .collect();
    let elsewhere = OtherClient::login(&homeserver, own).await;
    let friend = OtherClient::login(&homeserver, other).await;
    let dir = data_dir("encrypted-by-itself");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, own).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    let mut encrypted = 0;
    // Rooms written in before their creation was answered.
    let mut early = 0;
    let mut wrong = Vec::new();
    // How many rooms were asked about how often, by who made them.
    let mut asked = std::collections::BTreeMap::<(&str, usize), usize>::new();
    let mut slowest = Duration::ZERO;
    for round in 0..rounds {
        let mut request = json!({
            "preset": "trusted_private_chat", "is_direct": true, "invite": [friend.user_id],
        });
        let here = round % 2 == 0;
        if !here {
            request["initial_state"] = json!(long);
        }
        let txn = dirac_core::util::random_id();
        let words = "Nobody else reads this";
        let started;
        let room_id = if here {
            let request = CreateRoomParams { request };
            let made = ui.request::<p::RoomCreate>(Some(&me), request).await;
            joined_in_list(&mut ui, &me, &made.room_id).await;
            started = Instant::now();
            send_text_with_txn(&mut ui, &me, &made.room_id, words, &txn).await;
            made.room_id
        } else {
            let known: std::collections::HashSet<String> = ui
                .wait(rooms, "the rooms there are", |r| {
                    Some(r.keyed.keys().cloned().collect())
                })
                .await;
            // Written in as soon as it shows, the creation answered or not.
            let write = async {
                let room_id = ui
                    .wait(rooms, "the other device's room", |r| {
                        r.keyed
                            .iter()
                            .find(|(id, room)| {
                                !known.contains(*id) && room["membership"] == "joined"
                            })
                            .map(|(id, _)| id.clone())
                    })
                    .await;
                let shown = Instant::now();
                send_text_with_txn(&mut ui, &me, &room_id, words, &txn).await;
                (room_id, shown)
            };
            let make = async {
                let answer = elsewhere.ask(Method::POST, "/createRoom", request).await;
                (r_str(&answer, "room_id").to_owned(), Instant::now())
            };
            let ((room_id, shown), (made, answered)) = tokio::join!(write, make);
            assert_eq!(made, room_id);
            early += usize::from(shown < answered);
            started = shown;
            room_id
        };
        let sent = sent_event(&mut ui, &me, &room_id, &txn).await;
        slowest = slowest.max(started.elapsed());

        let room = urlencode(&room_id);
        let state = elsewhere
            .ask(Method::GET, &format!("/rooms/{room}/state"), json!({}))
            .await;
        let sealed = state
            .as_array()
            .into_iter()
            .flatten()
            .any(|event| event["type"] == "m.room.encryption");
        encrypted += usize::from(sealed);
        let page = format!("/rooms/{room}/messages?dir=b&limit=50");
        let page = elsewhere.ask(Method::GET, &page, json!({})).await;
        let in_clear = page["chunk"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|event| event["type"] == "m.room.message");
        let expected = if sealed {
            "m.room.encrypted"
        } else {
            "m.room.message"
        };
        if in_clear == sealed || sent["type"] != expected || (by_itself && !sealed) {
            wrong.push(format!(
                "{round}: encrypted {sealed}, sent as {}",
                sent["type"]
            ));
        }
        // The room's ID as it stands in a path, whichever way it is escaped.
        let id = room_id
            .trim_start_matches('!')
            .split(':')
            .next()
            .unwrap_or_default();
        let questions = proxy
            .lines(id)
            .iter()
            .filter(|(_, line)| {
                line.starts_with("GET ")
                    && (line.ends_with("/state")
                        || line.contains("/state/m.room.encryption")
                        || line.contains("/event/"))
            })
            .count();
        let maker = if here { "here" } else { "elsewhere" };
        *asked.entry((maker, questions)).or_default() += 1;

        let leave = format!("/rooms/{room}/leave");
        elsewhere.ask(Method::POST, &leave, json!({})).await;
    }
    eprintln!(
        "{rounds} rooms, {encrypted} encrypted by the homeserver, {early} written in \
         before their creation was answered, {} wrong; the slowest message \
         took {slowest:?}; rooms by (who made them, questions about their state): {asked:?}",
        wrong.len()
    );
    assert!(wrong.is_empty(), "{wrong:#?}");
    ui.unsubscribe(rooms);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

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
