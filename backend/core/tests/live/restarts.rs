//! A device that starts again and again, with more written while it was off
//! than a sync brings back: what it shows catches up every time, by itself or,
//! where the homeserver counts nothing for it, once the chat is opened.
//! `DIRAC_TEST_RESTARTS` says how often (a few times when not set), and
//! `DIRAC_TEST_READER_VIA` gives the device another way to the homeserver,
//! such as a proxy that holds its answers for a random while.

use std::time::{Duration, Instant};

use dirac_protocol::{
    rooms::{MarkRoomReadParams, SetAccountDataParams},
    timeline::SendParams,
};

use super::{
    CreateRoomParams, Direction, Empty, Focus, JoinParams, OtherClient, PaginateParams,
    TestAccount, Ui, Value, counts_unread, data_dir, json, live, live_timeline, login, p, start,
    tokio, unread_of,
};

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
