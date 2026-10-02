//! End-to-end tests of the backend against a real homeserver.
//!
//! They run only when `DIRAC_TEST_HOMESERVER` and `DIRAC_TEST_ACCOUNTS` are
//! set (see `backend/README.md`), with accounts made for the purpose: the
//! tests create rooms and devices and never clean them up.

mod support;

use dirac_core::protocol::{
    self as p, Empty, HelloParams, PROTOCOL_VERSION,
    accounts::AccountParams,
    auth::{DiscoverParams, LoginPasswordParams},
    rooms::{CreateRoomParams, JoinParams, MemberActionParams, RoomParams},
    timeline::{
        Direction, EditParams, Focus, MarkReadParams, PaginateParams, ReactParams, RedactParams,
        SendParams, TimelineParams,
    },
};
use serde_json::{Value, json};
use support::{TestAccount, Ui, data_dir, live, start};

/// Logs an account in on a fresh slot and returns its MXID.
async fn login(ui: &mut Ui, homeserver: &str, account: &TestAccount) -> String {
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    let info = ui
        .request::<p::AuthDiscover>(
            Some(&pending),
            DiscoverParams {
                server: homeserver.to_owned(),
            },
        )
        .await;
    assert!(
        info.sliding_sync,
        "the test homeserver must offer simplified sliding sync"
    );
    assert!(info.password_login);
    // A wrong password is refused with the homeserver's error, and the same
    // pending account can try again.
    let refused = ui
        .try_request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: homeserver.to_owned(),
                user: account.user.clone(),
                password: "not the password".to_owned(),
                device_name: None,
            },
        )
        .await
        .expect_err("a wrong password is refused");
    assert_eq!(refused.matrix.as_ref().map(|m| m.status), Some(403));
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

fn live_timeline(room_id: &str) -> TimelineParams {
    TimelineParams {
        room_id: room_id.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
    }
}

/// The event items of a timeline replica that are messages, as (item, body text).
fn messages(list: &[Value]) -> Vec<(&Value, &str)> {
    list.iter()
        .filter(|item| item["kind"] == "event" && item["body"]["t"] == "message")
        .map(|item| {
            (
                item,
                item["body"]["content"]["body"].as_str().unwrap_or_default(),
            )
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn two_accounts_talk_and_survive_a_restart() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let dir = data_dir("talk");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);

    let hello = ui
        .request::<p::AppHello>(
            None,
            HelloParams {
                protocol_version: PROTOCOL_VERSION,
            },
        )
        .await;
    assert_eq!(hello.protocol_version, PROTOCOL_VERSION);
    let refused = ui
        .try_request::<p::AppHello>(
            None,
            HelloParams {
                protocol_version: PROTOCOL_VERSION + 1,
            },
        )
        .await;
    assert!(refused.is_err(), "another protocol version is refused");

    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    assert!(ui.replica(accounts_sub).keyed.is_empty());

    // Both accounts log in to the same backend.
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;
    assert_ne!(alice, bob);
    ui.wait(accounts_sub, "both accounts ready", |r| {
        (r.keyed.len() == 2
            && [&alice, &bob].iter().all(|a| {
                r.keyed
                    .get(*a)
                    .is_some_and(|s| s["phase"] == "ready" && s["sync"] == "running")
            }))
        .then_some(())
    })
    .await;

    for account in [&alice, &bob] {
        let session = ui
            .subscribe::<p::SessionStream>(Some(account), Empty {})
            .await;
        ui.wait(session, "the first sync", |r| {
            (r.value["roomListLoaded"] == true).then_some(())
        })
        .await;
        assert_eq!(
            r_str(&ui.replica(session).value, "userId"),
            account.as_str()
        );
        ui.unsubscribe(session);
    }

    // Alice creates a room and it shows up in her room list.
    let alice_rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    let bob_rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "Launch plans", "topic": "What ships when" }),
            },
        )
        .await
        .room_id;
    ui.wait(alice_rooms, "the new room in Alice's list", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["name"] == "Launch plans" && room["topic"] == "What ships when")
            .map(|_| ())
    })
    .await;
    let summary = ui.replica(alice_rooms).keyed[&room_id].clone();
    assert_eq!(summary["membership"], "joined");
    assert_eq!(summary["isSpace"], false);
    assert_eq!(summary["encrypted"], false);

    // Alice writes before Bob is there; the event keeps a field the SDK's
    // typed content does not know.
    let alice_timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    let sent = ui
        .request::<p::TimelineSend>(
            Some(&alice),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                content: json!({ "msgtype": "m.text", "body": "first", "chat.dirac.test": { "kept": true } }),
                event_type: None,
                reply_to: None,
            },
        )
        .await;
    let first_id = ui
        .wait(
            alice_timeline,
            "the first message to reach the server",
            |r| {
                messages(&r.list)
                    .iter()
                    .find(|(_, body)| *body == "first")
                    .and_then(|(item, _)| {
                        item["eventId"].as_str().map(|event_id| {
                            (
                                item["id"].as_str().unwrap().to_owned(),
                                event_id.to_owned(),
                                (*item).clone(),
                            )
                        })
                    })
            },
        )
        .await;
    let (first_item_id, first_event_id, first_item) = first_id;
    assert_eq!(
        first_item["body"]["content"]["chat.dirac.test"]["kept"], true,
        "unknown fields survive"
    );
    assert_eq!(first_item["isOwn"], true);
    assert_eq!(first_item["sender"], alice.as_str());
    assert!(!sent.txn_id.is_empty());

    // Bob is invited, sees who invited him, and joins.
    ui.request::<p::RoomInvite>(
        Some(&alice),
        MemberActionParams {
            room_id: room_id.clone(),
            user_id: bob.clone(),
            reason: None,
        },
    )
    .await;
    ui.wait(bob_rooms, "Bob's invite", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| {
                room["membership"] == "invited" && room["inviter"]["userId"] == alice.as_str()
            })
            .map(|_| ())
    })
    .await;
    let joined = ui
        .request::<p::RoomJoin>(
            Some(&bob),
            JoinParams {
                id_or_alias: room_id.clone(),
                via: vec![],
            },
        )
        .await;
    assert_eq!(joined.room_id, room_id);
    ui.wait(bob_rooms, "Bob's room list to show him joined", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["membership"] == "joined")
            .map(|_| ())
    })
    .await;

    // Bob reads the history and replies.
    let bob_timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    if messages(&ui.replica(bob_timeline).list).is_empty() {
        ui.request::<p::TimelinePaginate>(
            Some(&bob),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
    }
    ui.wait(bob_timeline, "Bob to see Alice's message", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "first")
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineSend>(
        Some(&bob),
        SendParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            content: json!({ "msgtype": "m.text", "body": "a reply" }),
            event_type: None,
            reply_to: Some(first_event_id.clone()),
        },
    )
    .await;
    let reply = ui
        .wait(alice_timeline, "Bob's reply in Alice's timeline", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "a reply")
                .map(|(item, _)| (*item).clone())
        })
        .await;
    assert_eq!(reply["sender"], bob.as_str());
    assert_eq!(reply["isOwn"], false);
    assert_eq!(reply["inReplyTo"]["eventId"], first_event_id.as_str());
    let reply_item_id = reply["id"].as_str().unwrap().to_owned();

    // The unread count rises for Alice, and reading clears it.
    ui.wait(alice_rooms, "an unread message for Alice", |r| {
        (r.keyed[&room_id]["unread"]["messages"].as_u64() > Some(0)).then_some(())
    })
    .await;
    ui.request::<p::TimelineMarkRead>(
        Some(&alice),
        MarkReadParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            private: false,
        },
    )
    .await;
    ui.wait(alice_rooms, "the unread count to clear", |r| {
        (r.keyed[&room_id]["unread"]["messages"] == 0).then_some(())
    })
    .await;
    ui.wait(bob_timeline, "Alice's read receipt on Bob's reply", |r| {
        r.list
            .iter()
            .any(|item| {
                item["body"]["content"]["body"] == "a reply"
                    && item["receipts"]
                        .as_array()
                        .is_some_and(|rs| rs.iter().any(|x| x["userId"] == alice.as_str()))
            })
            .then_some(())
    })
    .await;

    // Alice reacts to the reply, edits her message, and Bob sees both.
    ui.request::<p::TimelineReact>(
        Some(&alice),
        ReactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            item_id: reply_item_id.clone(),
            key: "mxc://example.org/party".to_owned(),
            shortcode: Some("party".to_owned()),
        },
    )
    .await;
    ui.request::<p::TimelineEdit>(
        Some(&alice),
        EditParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            item_id: first_item_id.clone(),
            content: json!({ "msgtype": "m.text", "body": "first, edited", "chat.dirac.test": { "kept": true } }),
        },
    )
    .await;
    ui.wait(bob_timeline, "the reaction and the edit at Bob's", |r| {
        let reacted = r.list.iter().any(|item| {
            item["body"]["content"]["body"] == "a reply"
                && item["reactions"][0]["key"] == "mxc://example.org/party"
                && item["reactions"][0]["senders"][0]["userId"] == alice.as_str()
        });
        let edited = r.list.iter().any(|item| {
            item["body"]["content"]["body"] == "first, edited"
                && item["edited"] == true
                && item["body"]["content"]["chat.dirac.test"]["kept"] == true
        });
        (reacted && edited).then_some(())
    })
    .await;

    // The same reaction again removes it.
    ui.request::<p::TimelineReact>(
        Some(&alice),
        ReactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            item_id: reply_item_id.clone(),
            key: "mxc://example.org/party".to_owned(),
            shortcode: Some("party".to_owned()),
        },
    )
    .await;
    ui.wait(bob_timeline, "the reaction to go away", |r| {
        r.list
            .iter()
            .any(|item| {
                item["body"]["content"]["body"] == "a reply"
                    && item["reactions"].as_array().is_some_and(Vec::is_empty)
            })
            .then_some(())
    })
    .await;

    // Bob removes his reply.
    let bob_reply_item = ui
        .wait(bob_timeline, "Bob's own item", |r| {
            r.list
                .iter()
                .find(|item| item["body"]["content"]["body"] == "a reply")
                .map(|item| item["id"].as_str().unwrap().to_owned())
        })
        .await;
    ui.request::<p::TimelineRedact>(
        Some(&bob),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            item_id: bob_reply_item,
            reason: Some("typo".to_owned()),
        },
    )
    .await;
    ui.wait(alice_timeline, "the reply to be removed at Alice's", |r| {
        (r.list.iter().any(|item| item["body"]["t"] == "redacted")
            && !r
                .list
                .iter()
                .any(|item| item["body"]["content"]["body"] == "a reply"))
        .then_some(())
    })
    .await;

    // The room's details and members.
    let details = ui
        .subscribe::<p::RoomStream>(
            Some(&alice),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    assert_eq!(ui.replica(details).value["summary"]["name"], "Launch plans");
    assert_eq!(ui.replica(details).value["creators"][0], alice.as_str());
    let members = ui
        .subscribe::<p::Members>(
            Some(&alice),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    ui.wait(members, "both members", |r| {
        (r.keyed
            .get(&alice)
            .is_some_and(|m| m["membership"] == "joined")
            && r.keyed
                .get(&bob)
                .is_some_and(|m| m["membership"] == "joined"))
        .then_some(())
    })
    .await;

    // A restart restores both accounts without a login, with their rooms.
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "both accounts restored", |r| {
        (r.keyed.len() == 2 && r.keyed.values().all(|s| s["phase"] == "ready")).then_some(())
    })
    .await;
    let order: Vec<String> = {
        let mut accounts: Vec<&Value> = ui.replica(accounts_sub).keyed.values().collect();
        accounts.sort_by_key(|a| a["order"].as_u64());
        accounts
            .iter()
            .map(|a| a["account"].as_str().unwrap().to_owned())
            .collect()
    };
    assert_eq!(
        order,
        vec![alice.clone(), bob.clone()],
        "accounts keep their order"
    );
    let alice_rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    assert_eq!(
        ui.replica(alice_rooms).keyed[&room_id]["name"],
        "Launch plans",
        "the room list is there before any sync"
    );
    let alice_timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    ui.wait(alice_timeline, "the edited message from the store", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "first, edited")
            .then_some(())
    })
    .await;

    // Removing an account logs it out and deletes what it stored.
    let bob_slot = ui.replica(accounts_sub).keyed[&bob]["slot"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(dir.join("stores").join(&bob_slot).exists());
    ui.request::<p::AccountsRemove>(
        None,
        AccountParams {
            account: bob.clone(),
        },
    )
    .await;
    ui.wait(accounts_sub, "Bob to be gone", |r| {
        (r.keyed.len() == 1 && r.keyed.contains_key(&alice)).then_some(())
    })
    .await;
    assert!(
        !dir.join("stores").join(&bob_slot).exists(),
        "the removed account's stores are deleted"
    );
    let gone = ui
        .try_request::<p::RoomLeave>(
            Some(&bob),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    assert!(gone.is_err());

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

fn r_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}
