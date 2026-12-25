//! A device that starts again and again, with more written while it was off
//! than a sync brings back: what it shows catches up every time, by itself or,
//! where the homeserver counts nothing for it, once the chat is opened.
//! `DIRAC_TEST_RESTARTS` says how often (a few times when not set), and
//! `DIRAC_TEST_READER_VIA` gives the device another way to the homeserver,
//! such as a proxy that holds its answers for a random while.

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use dirac_protocol::{
    rooms::{MarkRoomReadParams, RoomParams, SetAccountDataParams},
    timeline::SendParams,
};
use matrix_sdk::reqwest::Method;

use super::{
    CreateRoomParams, Direction, Empty, Focus, JoinParams, OtherClient, PaginateParams,
    TestAccount, Ui, Value, Verdict, counts_unread, data_dir, json, live, live_timeline, login, p,
    start, tokio, unread_of, urlencode,
};
use crate::support::{Proxy, Seen, wait_closed};

/// More than a sync brings back, and more than a recent room is paged back.
const AWAY: u64 = 25;
/// More rooms than are readied at startup, all newer than the others.
const FILLERS: usize = 9;
/// How long catching up may take.
const CAUGHT_UP: Duration = Duration::from_secs(25);
/// The accounts of the test of a device started again and again, which no
/// other test uses (README): the reader's, then the sender's.
const RESTART_ACCOUNTS: std::ops::Range<usize> = 85..87;

/// A room's messages, notifications and mentions, and whether it is muted.
type Shown = Option<(u64, u64, u64, bool)>;

fn read(room_id: &str) -> MarkRoomReadParams {
    MarkRoomReadParams {
        room_id: room_id.to_owned(),
        private: false,
        main_only: false,
        keep_marked_unread: false,
    }
}

/// What the homeserver itself counts as notifying in a room, asked by a
/// session of its own.
///
/// Synapse can count too few for good: it adds new notifications up to the
/// newest one to a running total every half minute, and one written at that
/// very moment, with an earlier number, is never added. A room then shows
/// what the homeserver counts until its history is held.
pub(super) async fn server_count(
    homeserver: &str,
    account: &TestAccount,
    room_id: &str,
) -> Option<u64> {
    let session = OtherClient::login(homeserver, account).await;
    // Never asked before: Synapse answers the same request as before.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("a clock that runs");
    let unique = format!("dirac.test.{}", now.as_nanos());
    let filter = json!({
        "presence": { "types": [] },
        "account_data": { "types": [] },
        "room": {
            "rooms": [room_id],
            "timeline": { "limit": 1, "not_types": [unique] },
            "state": { "types": [] },
        },
    });
    let url = matrix_sdk::reqwest::Url::parse_with_params(
        &format!("{homeserver}/_matrix/client/v3/sync"),
        [("filter", filter.to_string()), ("timeout", "0".to_owned())],
    )
    .expect("an address");
    let answer: Value = session
        .http
        .get(url)
        .bearer_auth(&session.token)
        .send()
        .await
        .ok()?
        .text()
        .await
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())?;
    let _ = session
        .http
        .post(format!("{homeserver}/_matrix/client/v3/logout"))
        .bearer_auth(&session.token)
        .send()
        .await;
    answer["rooms"]["join"][room_id]["unread_notifications"]["notification_count"].as_u64()
}

/// Opens the chat and pages it back: its count climbs, and is whole.
async fn open_whole(ui: &mut Ui, me: &str, rooms: u32, room_id: &str) {
    let timeline = ui
        .subscribe::<p::Timeline>(Some(me), live_timeline(room_id))
        .await;
    let mut count = 0;
    for _ in 0..5 {
        let now = unread_of(ui.replica(rooms), room_id).expect("the chat").0;
        assert!(now >= count, "the count went back from {count} to {now}");
        count = now;
        if count >= AWAY {
            break;
        }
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
        ui.pump_for(Duration::from_millis(300)).await;
    }
    ui.wait(rooms, "every message written meanwhile unread", |r| {
        (unread_of(r, room_id) == Some((AWAY, AWAY, AWAY, false))).then_some(())
    })
    .await;
    ui.unsubscribe(timeline);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_started_again_and_again_catches_up_every_time() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let restarts = std::env::var("DIRAC_TEST_RESTARTS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(3);
    let via = std::env::var("DIRAC_TEST_READER_VIA").unwrap_or_else(|_| homeserver.clone());
    assert!(
        accounts.len() >= RESTART_ACCOUNTS.end,
        "this test needs accounts {RESTART_ACCOUNTS:?}"
    );
    let (reader, sender) = (
        &accounts[RESTART_ACCOUNTS.start],
        &accounts[RESTART_ACCOUNTS.start + 1],
    );
    let friend_backend = start(&data_dir("restarts-friend")).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, sender).await;
    let raw = OtherClient::login(&homeserver, sender).await;

    let dir = data_dir("restarts");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &via, reader).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    let mut ids = Vec::new();
    for index in 0..3 + FILLERS {
        let mut request = json!({
            "name": format!("Restart {index}"), "invite": [me], "preset": "private_chat",
        });
        if index == 1 {
            request["initial_state"] = json!([{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }]);
        }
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
        ids.push(room_id);
    }
    let (plain, secret, yard) = (&ids[0], &ids[1], &ids[2]);
    let fillers = &ids[3..];
    ui.request::<p::AccountSetData>(
        Some(&me),
        SetAccountDataParams {
            event_type: "m.direct".to_owned(),
            content: json!({ friend.clone(): [plain, secret] }),
            room_id: None,
        },
    )
    .await;
    ui.request::<p::NotificationsSetRules>(
        Some(&me),
        p::notifications::UnreadRules {
            rooms: vec![p::notifications::RoomUnreadRule {
                room_id: yard.clone(),
                level: None,
                special: None,
                suppress_at_room: false,
                muted: true,
            }],
            ..Default::default()
        },
    )
    .await;
    ui.wait(rooms, "the rooms joined, direct and muted", |r| {
        (ids.iter().all(|id| r.keyed[id]["membership"] == "joined")
            && [plain, secret]
                .iter()
                .all(|id| r.keyed[*id]["isDirect"] == true)
            && unread_of(r, yard)?.3)
            .then_some(())
    })
    .await;
    let friend_rooms = there.subscribe::<p::Rooms>(Some(&friend), Empty {}).await;
    there
        .wait(friend_rooms, "the account in the encrypted chat", |r| {
            (r.keyed.get(secret)?["joinedCount"].as_u64()? >= 2).then_some(())
        })
        .await;
    let secret_timeline = there
        .subscribe::<p::Timeline>(Some(&friend), live_timeline(secret))
        .await;

    let run = std::process::id();
    let say = async |room_id: &str, round: usize, index: u64| {
        let answer = raw
            .http
            .put(format!(
                "{homeserver}/_matrix/client/v3/rooms/{room_id}/send/m.room.message/again-{run}-{round}-{index}"
            ))
            .bearer_auth(&raw.token)
            .header("Content-Type", "application/json")
            .body(json!({ "msgtype": "m.text", "body": format!("away {round} {index}") }).to_string())
            .send()
            .await
            .expect("the homeserver answers");
        assert!(answer.status().is_success(), "{:?}", answer.status());
    };
    let clear = async |ui: &mut Ui, rooms: u32| {
        for room_id in [plain, secret, yard] {
            ui.request::<p::RoomMarkRead>(Some(&me), read(room_id))
                .await;
        }
        ui.wait(rooms, "the chats to be read", |r| {
            [plain, secret]
                .iter()
                .all(|id| unread_of(r, id) == Some((0, 0, 0, false)))
                .then_some(())
        })
        .await;
    };
    clear(&mut ui, rooms).await;

    let counts = counts_unread(&homeserver).await;
    let (mut ui, mut backend) = (ui, backend);
    for round in 0..restarts {
        drop(ui);
        backend.shutdown().await;
        drop(backend);
        let write = async |room_id: &str| {
            for index in 0..AWAY {
                say(room_id, round, index).await;
            }
        };
        tokio::join!(write(plain), write(yard), async {
            for index in 0..AWAY {
                there
                    .request::<p::TimelineSend>(
                        Some(&friend),
                        SendParams {
                            room_id: secret.clone(),
                            focus: Focus::Live,
                            show_hidden: false,
                            content: json!({
                                "msgtype": "m.text", "body": format!("away {round} {index}"),
                            }),
                            event_type: None,
                            reply_to: None,
                            txn_id: None,
                        },
                    )
                    .await;
            }
            let last = format!("away {round} {}", AWAY - 1);
            there
                .wait(secret_timeline, "the encrypted messages sent", |r| {
                    r.list
                        .iter()
                        .any(|item| {
                            item["eventId"].is_string()
                                && item.to_string().contains(&format!("\"{last}\""))
                        })
                        .then_some(())
                })
                .await;
        });
        for (index, room_id) in fillers.iter().enumerate() {
            say(room_id, round, index as u64).await;
        }

        backend = start(&dir).await;
        ui = Ui::connect(&backend);
        let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
        ui.wait(accounts_sub, "the account restored", |r| {
            r.keyed
                .values()
                .any(|s| s["phase"] == "ready" && s["account"] == me.as_str())
                .then_some(())
        })
        .await;
        let back = Instant::now();
        let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
        let state = |ui: &Ui, rooms: u32| {
            let r = ui.replica(rooms);
            [plain, secret, yard].map(|id| unread_of(r, id))
        };
        let full = Some((AWAY, AWAY, AWAY, false));
        let mut steps: Vec<(Duration, [Shown; 3])> = Vec::new();
        loop {
            let now = state(&ui, rooms);
            if steps.last().is_none_or(|(_, last)| *last != now) {
                steps.push((back.elapsed(), now));
            }
            // Nothing but the messages held counts where the homeserver counts
            // none, and of a chat with that many newer rooms only the newest
            // is until it is opened.
            let there = |chat: Shown| match chat {
                Some((n, notifications, mentions, false)) if !counts => {
                    (1..=AWAY).contains(&n) && (notifications, mentions) == (n, n)
                }
                chat => chat == full,
            };
            if there(now[0]) && there(now[1]) && now[2].is_some_and(|yard| yard.0 > 0 && yard.3) {
                break;
            }
            if back.elapsed() > CAUGHT_UP {
                // Short only where the homeserver itself counts that few?
                let mut its_own = true;
                for (room_id, now) in [plain, secret].into_iter().zip(now) {
                    if now != full {
                        let counted = server_count(&homeserver, reader, room_id).await;
                        eprintln!("[{round}] shown {now:?}, the homeserver counts {counted:?}");
                        its_own &= counted.is_some_and(|counted| {
                            counted < AWAY && now == Some((counted, counted, counted, false))
                        });
                    }
                }
                if its_own && now[2].is_some_and(|yard| yard.0 > 0 && yard.3) {
                    break;
                }
                // Whether the rooms are counted, and only this list was not
                // told.
                let again = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
                super::pump_for(&mut ui, Duration::from_secs(2)).await;
                let whole = |ui: &Ui, rooms: u32| -> Vec<Value> {
                    let r = ui.replica(rooms);
                    let unread = |id| r.keyed.get(id).map(|room| room["unread"].clone());
                    [plain, secret, yard]
                        .map(|id| unread(id).unwrap_or_default())
                        .to_vec()
                };
                panic!(
                    "round {round}: not caught up.\nsteps: {steps:#?}\nthis list: {:#?}\na new list: {:#?}",
                    whole(&ui, rooms),
                    whole(&ui, again)
                );
            }
            ui.pump(Duration::from_millis(20)).await;
        }
        eprintln!("[{round}] caught up after {:?}", back.elapsed());
        if !counts {
            for chat in [plain, secret] {
                open_whole(&mut ui, &me, rooms, chat).await;
            }
        }
        clear(&mut ui, rooms).await;
    }
    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Removes someone from a room with a client of its own.
async fn kick(homeserver: &str, by: &OtherClient, room_id: &str, user_id: &str) {
    let answer = by
        .http
        .post(format!(
            "{homeserver}/_matrix/client/v3/rooms/{room_id}/kick"
        ))
        .bearer_auth(&by.token)
        .header("Content-Type", "application/json")
        .body(json!({ "user_id": user_id }).to_string())
        .send()
        .await
        .expect("the homeserver answers");
    assert!(answer.status().is_success(), "{:?}", answer.status());
}

/// After a start a room's members are asked for without those who left, whom a
/// room may have thousands of. Who was there and is gone is asked about alone
/// and keeps their name; bans and invitations are in the answer. Someone who
/// came and left while the app was closed is loaded alone where a message of
/// theirs is shown, and with everyone who left where those are.
#[tokio::test(flavor = "multi_thread")]
async fn who_left_while_the_app_was_closed_is_loaded_where_they_are_shown() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |_: &Seen<'_>| Verdict::Forward).await;
    let raw = OtherClient::login(&homeserver, &accounts[0]).await;
    let mut others = Vec::new();
    for account in &accounts[1..7] {
        others.push(OtherClient::login(&homeserver, account).await);
    }
    let [bob, carl, dora, eve, fay, gil] = &others[..] else {
        unreachable!("six others");
    };
    let made = json!({
        "name": "Who left", "preset": "private_chat",
        "initial_state": [{
            "type": "m.room.encryption", "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }],
    });
    let made = raw.ask(Method::POST, "/createRoom", made).await;
    let room_id = made["room_id"].as_str().expect("a room").to_owned();
    let to = |act: &str| format!("/rooms/{}/{act}", urlencode(&room_id));
    let of = |user: &OtherClient| json!({ "user_id": user.user_id });
    let comes = async |user: &OtherClient| {
        raw.ask(Method::POST, &to("invite"), of(user)).await;
        user.ask(Method::POST, &to("join"), json!({})).await;
    };
    for user in [bob, carl, dora] {
        comes(user).await;
    }
    // What this device asked of the room's members since `from`: its lists,
    // each with whether it named those who left, and who was asked about alone.
    let asked = |from: Instant| {
        let (mut lists, mut alone) = (Vec::new(), Vec::new());
        for (at, line) in proxy.lines("m") {
            let line = line
                .replace("%21", "!")
                .replace("%40", "@")
                .replace("%3A", ":");
            if at < from || !line.contains(&room_id) {
                continue;
            }
            if line.contains("/members") {
                lists.push(!line.contains("not_membership=leave"));
            } else if let Some((_, user)) = line.split_once("/state/m.room.member/") {
                alone.push(user.split(['?', ' ']).next().unwrap().to_owned());
            }
        }
        (lists, alone)
    };
    let sends = async |ui: &mut Ui, me: &str, body: &str| {
        let before = proxy.count("/send/m.room.encrypted/");
        super::send_text_with_txn(ui, me, &room_id, body, body).await;
        ui.until("the message to be sent", |_| {
            (proxy.count("/send/m.room.encrypted/") > before).then_some(())
        })
        .await;
    };
    let room = || RoomParams {
        room_id: room_id.clone(),
    };

    let dir = data_dir("who-left");
    let first = Instant::now();
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    sends(&mut ui, &me, "first").await;
    let members = ui.subscribe::<p::Members>(Some(&me), room()).await;
    let name = ui
        .wait(members, "Carl in the list", |r| {
            let carl = r.keyed.get(&carl.user_id)?;
            (carl["membership"] == "joined").then(|| carl["displayName"].clone())
        })
        .await;
    assert_eq!(
        asked(first).0.first(),
        Some(&true),
        "the first has everyone"
    );
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    wait_closed(&dir).await;

    carl.ask(Method::POST, &to("leave"), json!({})).await;
    raw.ask(Method::POST, &to("ban"), of(dora)).await;
    raw.ask(Method::POST, &to("invite"), of(eve)).await;
    comes(fay).await;
    comes(gil).await;
    let written = super::kept::say(fay, &room_id, "from-fay").await;
    fay.ask(Method::POST, &to("leave"), json!({})).await;
    gil.ask(Method::POST, &to("leave"), json!({})).await;
    // More than a sync brings back.
    for count in 0..40 {
        super::kept::say(bob, &room_id, &format!("since-{count}")).await;
    }

    let second = Instant::now();
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    sends(&mut ui, &me, "second").await;
    let (lists, alone) = asked(second);
    assert!(!lists.is_empty() && !lists.contains(&true), "{lists:?}");
    assert!(alone.contains(&carl.user_id), "{alone:?}");
    assert!(!alone.contains(&dora.user_id), "her ban is in the list");
    let members = ui.subscribe::<p::Members>(Some(&me), room()).await;
    ui.wait(members, "who is there, and who is not", |r| {
        let is = |user: &OtherClient, membership: &str| {
            let member = r.keyed.get(&user.user_id)?;
            (member["membership"] == membership).then_some(member)
        };
        is(bob, "joined")?;
        is(dora, "banned")?;
        is(eve, "invited")?;
        (is(carl, "left")?["displayName"] == name).then_some(())
    })
    .await;
    let known = &ui.replica(members).keyed;
    assert!(!known.contains_key(&gil.user_id), "nothing told of Gil");

    // Fay is loaded with her message, and alone.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    for _ in 0..10 {
        ui.pump_for(Duration::from_millis(300)).await;
        let rows = json!(ui.replica(timeline).list);
        if rows.to_string().contains(&written) {
            break;
        }
        ui.request::<p::TimelinePaginate>(
            Some(&me),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 30,
            },
        )
        .await;
    }
    let shown = ui
        .wait(members, "Fay, who wrote", |r| {
            let fay = r.keyed.get(&fay.user_id)?;
            (fay["membership"] == "left").then(|| fay["displayName"].clone())
        })
        .await;
    eprintln!("the name beside the message of someone who came and left unseen: {shown}");
    let (lists, alone) = asked(second);
    assert!(!lists.contains(&true), "{lists:?}");
    eprintln!("asked about alone: {alone:?}");

    for _ in 0..2 {
        ui.request::<p::RoomLoadDeparted>(Some(&me), room()).await;
        ui.wait(members, "Gil, who only came and left", |r| {
            (r.keyed.get(&gil.user_id)?["membership"] == "left").then_some(())
        })
        .await;
        let whole = asked(second).0.into_iter().filter(|whole| *whole).count();
        assert_eq!(whole, 1, "everyone who left, once");
    }
    let known = &ui.replica(members).keyed;
    assert_eq!(known[&carl.user_id]["displayName"], name);
}

/// A room's first subscription may reach the homeserver only as the app comes
/// back from the background. Synapse then sends the room's latest events
/// again, those who joined among them, and does not say how many are there.
/// All of it is known: no member list is asked for, which the next message
/// would wait for. Prints how often the room came with such events, and
/// whether its members were counted.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_first_subscribed_to_on_the_way_back_keeps_its_members() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Until then no subscription reaches the homeserver.
    let heard = Arc::new(AtomicBool::new(false));
    // Each answer of a sync since then that shows someone's membership: the
    // room, and how many are said to be in it.
    let shown = Arc::new(Mutex::new(Vec::<(String, Option<u64>)>::new()));
    let proxy = Proxy::start(&homeserver, {
        let (heard, shown) = (heard.clone(), shown.clone());
        move |seen: &Seen<'_>| {
            if !seen.path.ends_with("/sync") {
                return Verdict::Forward;
            }
            if !heard.load(SeqCst) {
                let mut body = seen.body.clone();
                if let Some(body) = body.as_object_mut() {
                    body.remove("room_subscriptions");
                }
                return Verdict::Send(body);
            }
            let shown = shown.clone();
            Verdict::Edit(Box::new(move |status, answer| {
                for (room_id, room) in answer["rooms"].as_object().into_iter().flatten() {
                    let mut events = room["timeline"].as_array().into_iter().flatten();
                    if events.any(|event| event["type"] == "m.room.member") {
                        let count = room["joined_count"].as_u64();
                        shown.lock().unwrap().push((room_id.clone(), count));
                    }
                }
                (status, answer)
            }))
        }
    })
    .await;

    let raw = OtherClient::login(&homeserver, &accounts[0]).await;
    let carl = OtherClient::login(&homeserver, &accounts[1]).await;
    let dir = data_dir("first-subscribed");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    let made = json!({
        "name": "First subscribed", "preset": "private_chat", "invite": [carl.user_id],
        "initial_state": [{
            "type": "m.room.encryption", "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }],
    });
    let made = raw.ask(Method::POST, "/createRoom", made).await;
    let room_id = made["room_id"].as_str().expect("a room").to_owned();
    let join = format!("/rooms/{}/join", urlencode(&room_id));
    carl.ask(Method::POST, &join, json!({})).await;
    ui.wait(rooms, "Carl in the room", |r| {
        (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
    })
    .await;

    let lists = || {
        let mut asked = proxy.lines("/members");
        asked.retain(|(_, line)| line.replace("%21", "!").contains(&room_id));
        asked.len()
    };
    let send = async |ui: &mut Ui, body: &str| {
        let before = proxy.count("/send/m.room.encrypted/");
        super::send_text_with_txn(ui, &me, &room_id, body, body).await;
        ui.until("the message to be sent", |_| {
            (proxy.count("/send/m.room.encrypted/") > before).then_some(())
        })
        .await;
    };
    send(&mut ui, "before").await;
    assert!(lists() > 0, "the first message asks for the members");
    backend.set_background(true);
    ui.wait(session, "the sync to stop", |r| {
        (r.value["sync"] == "idle").then_some(())
    })
    .await;

    let before = lists();
    heard.store(true, SeqCst);
    backend.set_background(false);
    send(&mut ui, "back").await;
    let shown = shown.lock().unwrap().clone();
    let counts: Vec<_> = shown
        .iter()
        .filter(|(of, _)| *of == room_id)
        .map(|(_, count)| count)
        .collect();
    eprintln!("the room came with memberships, and this many in it: {counts:?}");
    assert_eq!(lists(), before, "a member list was asked for again");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A message in an encrypted room that waited for the next start, or is sent
/// as the app comes back from the background, goes by who is in the room then:
/// someone removed meanwhile does not get its key. After a start that takes
/// the room's member list, asked for once, and once more only where the first
/// sync's answer says after that request that it skipped events of the room;
/// after the background the first sync's answer and no request. Prints how long
/// each takes to be sent.
#[tokio::test(flavor = "multi_thread")]
async fn what_waited_for_the_start_goes_by_who_is_there_then() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let breaks = Arc::new(AtomicBool::new(false));
    let slow_sync = Arc::new(AtomicBool::new(false));
    // The room key each message went with, and whom keys were sent to.
    let sessions = Arc::new(Mutex::new(Vec::<String>::new()));
    let told = Arc::new(Mutex::new(String::new()));
    // When a sync's answer skipped events, and of which room.
    let skipped = Arc::new(Mutex::new(Vec::<(Instant, String)>::new()));
    let proxy = Proxy::start(&homeserver, {
        let (breaks, slow_sync) = (breaks.clone(), slow_sync.clone());
        let (sessions, told) = (sessions.clone(), told.clone());
        let skipped = skipped.clone();
        move |seen: &Seen<'_>| {
            if seen.path.contains("/send/m.room.encrypted/") {
                let session = seen.body["session_id"].as_str().unwrap_or_default();
                sessions.lock().unwrap().push(session.to_owned());
                if breaks.load(SeqCst) {
                    let error = json!({ "errcode": "M_UNKNOWN", "error": "broken" });
                    return Verdict::Answer(500, error);
                }
            }
            if seen.path.contains("/sendToDevice/m.room.encrypted/") {
                told.lock().unwrap().push_str(&seen.body.to_string());
            }
            if seen.path.ends_with("/sync") && slow_sync.load(SeqCst) {
                return Verdict::Hold(Duration::from_millis(1_000));
            }
            if seen.path.ends_with("/sync") {
                let skipped = skipped.clone();
                return Verdict::Edit(Box::new(move |status, answer| {
                    for (room_id, room) in answer["rooms"].as_object().into_iter().flatten() {
                        if room["limited"] == true {
                            let now = (Instant::now(), room_id.clone());
                            skipped.lock().unwrap().push(now);
                        }
                    }
                    (status, answer)
                }));
            }
            Verdict::Forward
        }
    })
    .await;

    let carl_backend = start(&data_dir("start-carl")).await;
    let mut there = Ui::connect(&carl_backend);
    let carl = login(&mut there, &homeserver, &accounts[1]).await;
    let raw = OtherClient::login(&homeserver, &accounts[0]).await;
    let dir = data_dir("start-sends");
    let mut backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let theirs = there.subscribe::<p::Rooms>(Some(&carl), Empty {}).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    // The one he leaves while the app is off, and while it is in the
    // background.
    let mut room_ids = Vec::new();
    for name in ["Off", "Behind"] {
        let request = json!({
            "name": name, "invite": [carl], "preset": "private_chat",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        });
        let room_id = ui
            .request::<p::RoomCreate>(Some(&me), CreateRoomParams { request })
            .await
            .room_id;
        there
            .wait(theirs, "the invitation", |r| {
                r.keyed.get(&room_id).map(|_| ())
            })
            .await;
        let join = JoinParams {
            id_or_alias: room_id.clone(),
            via: Vec::new(),
        };
        there.request::<p::RoomJoin>(Some(&carl), join).await;
        ui.wait(rooms, "Carl in the room", |r| {
            (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
        })
        .await;
        room_ids.push(room_id);
    }
    let (off, behind) = (&room_ids[0], &room_ids[1]);
    let mut wrong = Vec::new();

    const ROUNDS: usize = 5;
    let mut took = Vec::new();
    // The key each message goes with after a start.
    let mut keys = Vec::new();
    for round in 0..=ROUNDS {
        let last = round == ROUNDS;
        // Written while the homeserver fails at messages, and left over.
        breaks.store(true, SeqCst);
        let before = sessions.lock().unwrap().len();
        let body = format!("left over {round}");
        super::send_text_with_txn(&mut ui, &me, off, &body, &body).await;
        ui.until("the message to be tried", |_| {
            (sessions.lock().unwrap().len() > before).then_some(())
        })
        .await;
        drop(ui);
        backend.shutdown().await;
        drop(backend);
        // Until then it tries on by itself.
        wait_closed(&dir).await;
        breaks.store(false, SeqCst);
        if last {
            assert!(
                told.lock().unwrap().contains(&carl),
                "Carl had the key before"
            );
            kick(&homeserver, &raw, off, &carl).await;
            slow_sync.store(true, SeqCst);
            told.lock().unwrap().clear();
        }
        let (tried, asked) = (sessions.lock().unwrap().len(), proxy.count("/members"));
        let started = Instant::now();
        backend = start(&dir).await;
        ui = Ui::connect(&backend);
        ui.until("the message to be sent", |_| {
            (sessions.lock().unwrap().len() > tried).then_some(())
        })
        .await;
        let sent = *proxy.times("/send/m.room.encrypted/").last().unwrap();
        let sync = proxy.times("/sync").into_iter().find(|at| *at > started);
        let lists = proxy.times("/members").split_off(asked);
        let overtaken = |first: Instant, second: Instant| {
            let skipped = skipped.lock().unwrap();
            let mut of_it = skipped.iter().filter(|(_, room_id)| room_id == off);
            of_it.any(|(at, _)| (first..=second).contains(at))
        };
        eprintln!(
            "[{round}] sent {:?} after the start, the first sync asked after {:?}, \
             member lists after {:?}, answers that skipped events after {:?}",
            sent - started,
            sync.map(|at| at - started),
            proxy
                .lines("/members")
                .split_off(asked)
                .iter()
                .map(|(at, line)| (
                    *at - started,
                    line.contains(&*off.replace('!', "%21")) || line.contains(off.as_str())
                ))
                .collect::<Vec<_>>(),
            skipped
                .lock()
                .unwrap()
                .iter()
                .filter(|(at, _)| *at > started)
                .map(|(at, room_id)| (*at - started, room_id == off))
                .collect::<Vec<_>>(),
        );
        keys.push(sessions.lock().unwrap()[tried].clone());
        if last {
            if keys[round] == keys[round - 1] {
                wrong.push("after the start, the key Carl has is used");
            }
            if told.lock().unwrap().contains(&carl) {
                wrong.push("after the start, Carl got the key");
            }
        } else {
            took.push(sent - started);
            let needless = match lists[..] {
                [] | [_] => false,
                [first, second] => !overtaken(first, second),
                _ => true,
            };
            if needless {
                wrong.push("a start asks for a member list more than once");
            }
        }
    }
    took.sort();
    eprintln!("from the start to a sent message: {took:?}");

    slow_sync.store(false, SeqCst);
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the sync", |r| {
        (r.value["sync"] == "running" && r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let send = async |ui: &mut Ui, body: &str| {
        let before = sessions.lock().unwrap().len();
        let begun = Instant::now();
        super::send_text_with_txn(ui, &me, behind, body, body).await;
        ui.until("the message to be sent", |_| {
            (sessions.lock().unwrap().len() > before).then_some(())
        })
        .await;
        (sessions.lock().unwrap()[before].clone(), begun.elapsed())
    };
    let (known, _) = send(&mut ui, "with Carl").await;
    // Right after the app went away, the list is as good as before.
    backend.set_background(true);
    ui.wait(session, "the sync to stop", |r| {
        (r.value["sync"] == "idle").then_some(())
    })
    .await;
    let (_, away) = send(&mut ui, "on the way out").await;
    eprintln!("sent {away:?} after it was written, just in the background");
    if away > Duration::from_secs(2) {
        wrong.push("a message waits for a sync that was just stopped");
    }
    // Back with nothing changed.
    backend.set_background(false);
    let (lists, begun) = (proxy.count("/members"), Instant::now());
    let (_, back) = send(&mut ui, "nothing changed").await;
    let asked = proxy.lines("/members").split_off(lists);
    let lists = asked.len();
    eprintln!("sent {back:?} after it was written, back, member lists {lists}");
    for (at, line) in asked {
        let of = |id: &str| line.contains(&*id.replace('!', "%21")) || line.contains(id);
        let room = [("off", off), ("behind", behind)]
            .into_iter()
            .find(|(_, id)| of(id));
        let room = room.map_or("another", |(name, _)| name);
        eprintln!("a list of the room {room} asked for after {:?}", at - begun);
    }
    if lists > 0 {
        wrong.push("a member list is asked for though the sync answers");
    }
    ui.wait(session, "the sync again", |r| {
        (r.value["sync"] == "running").then_some(())
    })
    .await;
    backend.set_background(true);
    ui.wait(session, "the sync to stop", |r| {
        (r.value["sync"] == "idle").then_some(())
    })
    .await;
    kick(&homeserver, &raw, behind, &carl).await;
    told.lock().unwrap().clear();
    slow_sync.store(true, SeqCst);
    backend.set_background(false);
    // As a user does who comes back: not in the same instant.
    tokio::time::sleep(Duration::from_millis(100)).await;
    let (key, back) = send(&mut ui, "without Carl").await;
    eprintln!("sent {back:?} after it was written, back from the background");
    if key == known {
        wrong.push("back from the background, the key Carl has is used");
    }
    if told.lock().unwrap().contains(&carl) {
        wrong.push("back from the background, Carl got the key");
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    drop(ui);
    backend.shutdown().await;
    drop(there);
    carl_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
