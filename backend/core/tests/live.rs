//! End-to-end tests of the backend against a real homeserver.
//!
//! They run only when `DIRAC_TEST_HOMESERVER` and `DIRAC_TEST_ACCOUNTS` are
//! set (see `backend/README.md`), with accounts made for the purpose: the
//! tests create rooms and devices and never clean them up.

mod support;

use std::sync::Arc;

use dirac_core::protocol::{
    self as p, Capability, Empty, ErrorCode, HelloParams, PROTOCOL_VERSION, RawRequestParams,
    accounts::AccountParams,
    auth::{DiscoverParams, LoginPasswordParams, LoginSsoParams},
    crypto::{EnableRecoveryParams, RecoverParams},
    devices::{DeleteDevicesParams, RenameDeviceParams},
    events::HistoryParams,
    media::{FileRef, UploadParams},
    notifications::ListNotificationsParams,
    profile::{SetAvatarParams, SetDisplayNameParams},
    rooms::{
        AccountDataParams, CreateRoomParams, GetStateParams, JoinParams, MarkRoomReadParams,
        MemberActionParams, RoomParams, RoomStateParams, SetAccountDataParams, SetStateParams,
        WarmParams,
    },
    timeline::{
        Direction, EditParams, Focus, MarkReadParams, PaginateParams, ReactParams, RedactParams,
        SendParams, TimelineParams,
    },
    verification::{CancelVerificationParams, VerificationParams},
};
use dirac_core::{Backend, host::native::DirHost};
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters},
    ruma::events::room::MediaSource,
};
use serde_json::{Value, json};
use support::{TestAccount, Ui, data_dir, live, start, start_with_host};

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
            reason: Some("please come".to_owned()),
        },
    )
    .await;
    // The invitation carries its reason. The homeserver is asked, because not
    // every homeserver sends the inviter the member's event with the sync.
    let invitation = ui
        .request::<p::RawRequest>(
            Some(&alice),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/state/m.room.member/{bob}"),
                query: None,
                body: None,
            },
        )
        .await;
    assert_eq!(invitation["membership"], "invite", "{invitation}");
    assert_eq!(invitation["reason"], "please come", "{invitation}");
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
            mentions: None,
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

#[tokio::test(flavor = "multi_thread")]
async fn spaces_list_their_children() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 3, "this test needs a third account");
    let dir = data_dir("spaces");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let carol = login(&mut ui, &homeserver, &accounts[2]).await;

    let rooms = ui.subscribe::<p::Rooms>(Some(&carol), Empty {}).await;
    let spaces = ui.subscribe::<p::Spaces>(Some(&carol), Empty {}).await;
    assert!(ui.replica(spaces).keyed.is_empty());

    let space_id = ui
        .request::<p::RoomCreate>(
            Some(&carol),
            CreateRoomParams {
                request: json!({ "name": "Projects", "creation_content": { "type": "m.space" } }),
            },
        )
        .await
        .room_id;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&carol),
            CreateRoomParams {
                request: json!({ "name": "Roadmap" }),
            },
        )
        .await
        .room_id;
    ui.wait(rooms, "the space and the room", |r| {
        (r.keyed.get(&space_id).is_some_and(|s| s["isSpace"] == true)
            && r.keyed.get(&room_id).is_some_and(|s| s["isSpace"] == false))
        .then_some(())
    })
    .await;
    ui.wait(spaces, "the space without children", |r| {
        r.keyed
            .get(&space_id)
            .filter(|s| s["children"].as_array().is_some_and(Vec::is_empty))
            .map(|_| ())
    })
    .await;

    // The state of a room, one type at a time. Nothing lists a child yet.
    let children = ui
        .subscribe::<p::RoomState>(
            Some(&carol),
            RoomStateParams {
                room_id: space_id.clone(),
                event_type: "m.space.child".to_owned(),
            },
        )
        .await;
    assert!(ui.replica(children).keyed.is_empty());

    // The room is added to the space, with an order.
    let server = carol.split_once(':').unwrap().1.to_owned();
    ui.request::<p::RoomSetState>(
        Some(&carol),
        SetStateParams {
            room_id: space_id.clone(),
            event_type: "m.space.child".to_owned(),
            state_key: room_id.clone(),
            content: json!({ "via": [server], "order": "a", "suggested": true }),
        },
    )
    .await;
    let child = ui
        .wait(spaces, "the child in the space", |r| {
            r.keyed
                .get(&space_id)
                .and_then(|s| s["children"].as_array()?.first().cloned())
        })
        .await;
    assert_eq!(child["roomId"], room_id.as_str());
    assert_eq!(child["order"], "a");
    assert_eq!(child["suggested"], true);
    assert_eq!(child["via"][0], server.as_str());
    let event = ui
        .wait(children, "the child event in the space's state", |r| {
            r.keyed.get(&room_id).cloned()
        })
        .await;
    assert_eq!(event["content"]["order"], "a");
    assert_eq!(event["sender"], carol.as_str());
    assert!(event["eventId"].is_string());

    // An empty child event removes it again.
    ui.request::<p::RoomSetState>(
        Some(&carol),
        SetStateParams {
            room_id: space_id.clone(),
            event_type: "m.space.child".to_owned(),
            state_key: room_id.clone(),
            content: json!({}),
        },
    )
    .await;
    ui.wait(spaces, "the child to be gone", |r| {
        r.keyed
            .get(&space_id)
            .filter(|s| s["children"].as_array().is_some_and(Vec::is_empty))
            .map(|_| ())
    })
    .await;
    // The state event itself stays, with nothing in it.
    ui.wait(children, "the emptied child event", |r| {
        r.keyed
            .get(&room_id)
            .filter(|e| e["content"].as_object().is_some_and(|c| c.is_empty()))
            .map(|_| ())
    })
    .await;

    // Leaving the space takes it out of the stream.
    ui.request::<p::RoomLeave>(
        Some(&carol),
        RoomParams {
            room_id: space_id.clone(),
        },
    )
    .await;
    ui.wait(spaces, "the space to be gone", |r| {
        r.keyed.is_empty().then_some(())
    })
    .await;
    ui.wait(rooms, "the space to leave the room list", |r| {
        (!r.keyed.contains_key(&space_id)).then_some(())
    })
    .await;

    // A file handed to the host is uploaded once, and gone from the host.
    host.put_file("picture", b"not really a picture".to_vec());
    let upload = UploadParams {
        file: FileRef {
            id: "picture".to_owned(),
        },
        mime_type: "image/png".to_owned(),
    };
    let uploaded = ui
        .request::<p::MediaUpload>(Some(&carol), upload.clone())
        .await;
    assert!(uploaded.url.starts_with("mxc://"), "{}", uploaded.url);
    let again = ui.try_request::<p::MediaUpload>(Some(&carol), upload).await;
    assert!(again.is_err(), "a file is used once");

    // A file on disk is read when the upload takes it, and what was uploaded
    // comes back through the media route of a native host.
    let on_disk = dir.join("field-notes.txt");
    std::fs::write(&on_disk, b"first draft").unwrap();
    host.put_path("notes", &on_disk);
    std::fs::write(&on_disk, b"notes as they were sent").unwrap();
    let notes = ui
        .request::<p::MediaUpload>(
            Some(&carol),
            UploadParams {
                file: FileRef {
                    id: "notes".to_owned(),
                },
                mime_type: "text/plain".to_owned(),
            },
        )
        .await;
    let download = MediaRequestParameters {
        source: MediaSource::Plain(notes.url.as_str().into()),
        format: MediaFormat::File,
    };
    let served = backend
        .media_content(&carol, &download)
        .await
        .expect("the media route serves the upload");
    assert_eq!(served, b"notes as they were sent");
    // An empty file goes up too: the native HTTP client sends an empty body
    // without a length unless told, and Synapse refuses that.
    host.put_file("empty", Vec::new());
    let empty = ui
        .request::<p::MediaUpload>(
            Some(&carol),
            UploadParams {
                file: FileRef {
                    id: "empty".to_owned(),
                },
                mime_type: "text/plain".to_owned(),
            },
        )
        .await;
    assert!(empty.url.starts_with("mxc://"), "{}", empty.url);
    let served = backend
        .media_content(
            &carol,
            &MediaRequestParameters {
                source: MediaSource::Plain(empty.url.as_str().into()),
                format: MediaFormat::File,
            },
        )
        .await
        .expect("the empty file comes back");
    assert!(served.is_empty());
    let missing = MediaRequestParameters {
        source: MediaSource::Plain(format!("{}-gone", notes.url).as_str().into()),
        format: MediaFormat::File,
    };
    // An encrypted file comes back decrypted.
    let secret = b"the plan, in full".to_vec();
    let mut reader = std::io::Cursor::new(secret.clone());
    let mut encryptor = matrix_sdk_base::crypto::AttachmentEncryptor::new(&mut reader);
    let mut ciphertext = Vec::new();
    std::io::Read::read_to_end(&mut encryptor, &mut ciphertext).unwrap();
    let info = encryptor.finish();
    host.put_file("secret", ciphertext);
    let sealed = ui
        .request::<p::MediaUpload>(
            Some(&carol),
            UploadParams {
                file: FileRef {
                    id: "secret".to_owned(),
                },
                mime_type: "application/octet-stream".to_owned(),
            },
        )
        .await;
    let mut file = serde_json::to_value(&info).unwrap();
    file["url"] = sealed.url.clone().into();
    let encrypted = MediaRequestParameters {
        source: MediaSource::Encrypted(Box::new(serde_json::from_value(file).unwrap())),
        format: MediaFormat::File,
    };
    let opened = backend
        .media_content(&carol, &encrypted)
        .await
        .expect("the media route decrypts");
    assert_eq!(opened, secret);

    // Media that does not exist is refused by the homeserver itself: 404 on
    // Synapse and Tuwunel, 400 M_UNKNOWN on Continuwuity. The media route
    // answers 404 for any such refusal.
    let gone = backend
        .media_content(&carol, &missing)
        .await
        .expect_err("media that was never uploaded");
    assert!(
        gone.code == ErrorCode::NotFound
            || gone
                .matrix
                .as_ref()
                .is_some_and(|m| (400..500).contains(&m.status)),
        "{gone:?}"
    );
    assert!(
        backend
            .media_content("@nobody:example.org", &download)
            .await
            .is_err(),
        "media of an account that is not here"
    );

    // The account's own name and picture change, and the list of accounts
    // says so.
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.request::<p::ProfileSetDisplayName>(
        Some(&carol),
        SetDisplayNameParams {
            display_name: " Carol of the Projects ".to_owned(),
        },
    )
    .await;
    ui.request::<p::ProfileSetAvatar>(
        Some(&carol),
        SetAvatarParams {
            url: Some(uploaded.url.clone()),
        },
    )
    .await;
    ui.wait(accounts_sub, "the new profile", |r| {
        let summary = r.keyed.get(&carol)?;
        (summary["displayName"] == "Carol of the Projects"
            && summary["avatarUrl"] == uploaded.url.as_str())
        .then_some(())
    })
    .await;
    ui.request::<p::ProfileSetAvatar>(Some(&carol), SetAvatarParams::default())
        .await;
    ui.wait(accounts_sub, "the avatar to be gone", |r| {
        r.keyed.get(&carol)?["avatarUrl"].is_null().then_some(())
    })
    .await;
    ui.unsubscribe(accounts_sub);

    // A room that is not open can be marked as read.
    ui.request::<p::RoomMarkRead>(
        Some(&carol),
        MarkRoomReadParams {
            room_id: room_id.clone(),
            private: false,
        },
    )
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn rooms_made_elsewhere_arrive_with_their_names() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs a fourth account");
    // Two devices of one account, each with a backend of its own.
    let watching_dir = data_dir("names-watching");
    let acting_dir = data_dir("names-acting");
    let watching = start(&watching_dir).await;
    let acting = start(&acting_dir).await;
    let mut ui = Ui::connect(&watching);
    let mut other = Ui::connect(&acting);
    let dave = login(&mut ui, &homeserver, &accounts[3]).await;
    assert_eq!(login(&mut other, &homeserver, &accounts[3]).await, dave);

    let rooms = ui.subscribe::<p::Rooms>(Some(&dave), Empty {}).await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&dave), Empty {})
        .await;
    ui.wait(session, "the first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;

    // Rooms created in quick succession on the other device.
    let names = [
        "General",
        "Release planning",
        "Design review",
        "Android builds",
        "Random",
        "Lobby",
    ];
    let mut created = Vec::new();
    for name in names {
        let room_id = other
            .request::<p::RoomCreate>(
                Some(&dave),
                CreateRoomParams {
                    request: json!({ "name": name, "preset": "public_chat" }),
                },
            )
            .await
            .room_id;
        created.push((room_id, name));
    }
    ui.wait(rooms, "every room with its name", |r| {
        created
            .iter()
            .all(|(room_id, name)| {
                r.keyed
                    .get(room_id)
                    .is_some_and(|room| room["name"] == *name)
            })
            .then_some(())
    })
    .await;
    for (room_id, _) in &created {
        let room = &ui.replica(rooms).keyed[room_id];
        assert_eq!(room["joinRule"], "public");
        assert_eq!(room["membership"], "joined");
    }

    drop(ui);
    drop(other);
    watching.shutdown().await;
    acting.shutdown().await;
    let _ = std::fs::remove_dir_all(&watching_dir);
    let _ = std::fs::remove_dir_all(&acting_dir);
}

fn r_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or_default()
}

/// Makes an encrypted room, writes "dear diary" in it and waits until the
/// key of the message is in the backup. Returns the room's ID.
async fn diary(ui: &mut Ui, account: &str) -> String {
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(account),
            CreateRoomParams {
                request: json!({
                    "name": "Diary",
                    "initial_state": [{
                        "type": "m.room.encryption",
                        "state_key": "",
                        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                    }],
                }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
    ui.wait(rooms, "the encrypted room", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(account), live_timeline(&room_id))
        .await;
    ui.request::<p::TimelineSend>(
        Some(account),
        SendParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            content: json!({ "msgtype": "m.text", "body": "dear diary" }),
            event_type: None,
            reply_to: None,
        },
    )
    .await;
    ui.wait(timeline, "the message to be sent", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, body)| *body == "dear diary" && item["eventId"].is_string())
            .map(|_| ())
    })
    .await;
    // The key of the message reaches the backup with a sync or two.
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    room_id
}

/// Pages back until the diary's message can be read.
async fn read_diary(ui: &mut Ui, account: &str, room_id: &str) {
    let timeline = ui
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    if messages(&ui.replica(timeline).list).is_empty() {
        ui.request::<p::TimelinePaginate>(
            Some(account),
            PaginateParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
    }
    ui.wait(timeline, "the old message to be readable", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "dear diary")
            .then_some(())
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_device_recovers_the_encrypted_history() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 5, "this test needs a fifth account");
    let account = &accounts[4];
    let ready = |r: &support::Replica, recovery: &str, verified: bool| {
        (r.value["recovery"] == recovery && r.value["verified"] == verified).then_some(())
    };

    // The first device of the account: logging in with the password gives the
    // account its identity, so the device is verified.
    let first_dir = data_dir("recovery-first");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let erin = login(&mut first, &homeserver, account).await;
    let session = first
        .subscribe::<p::SessionStream>(Some(&erin), Empty {})
        .await;
    first
        .wait(session, "the first device to be verified", |r| {
            (r.value["verified"] == true && r.value["roomListLoaded"] == true).then_some(())
        })
        .await;

    // It sets recovery up and writes in an encrypted room.
    let recovery_key = first
        .request::<p::CryptoEnableRecovery>(Some(&erin), EnableRecoveryParams::default())
        .await
        .recovery_key;
    first
        .wait(session, "recovery to be on", |r| ready(r, "enabled", true))
        .await;
    let room_id = diary(&mut first, &erin).await;

    // A second device knows that the account has recovery, and lacks the
    // secrets: it is not verified and cannot read the message.
    let second_dir = data_dir("recovery-second");
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    let erin_again = login(&mut second, &homeserver, account).await;
    assert_eq!(erin_again, erin);
    let session = second
        .subscribe::<p::SessionStream>(Some(&erin), Empty {})
        .await;
    second
        .wait(session, "recovery to be incomplete", |r| {
            ready(r, "incomplete", false)
        })
        .await;

    // A wrong key is refused as the user's mistake; the right one makes the
    // device verified and opens the history.
    let refused = second
        .try_request::<p::CryptoRecover>(
            Some(&erin),
            RecoverParams {
                key: "not the key".to_owned(),
            },
        )
        .await
        .expect_err("a wrong key is refused");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");
    second
        .request::<p::CryptoRecover>(Some(&erin), RecoverParams { key: recovery_key })
        .await;
    second
        .wait(session, "the second device to be verified", |r| {
            ready(r, "enabled", true)
        })
        .await;

    read_diary(&mut second, &erin, &room_id).await;

    // With the member list open, the room says when the list is complete.
    let vault = RoomParams {
        room_id: room_id.clone(),
    };
    let details = second
        .subscribe::<p::RoomStream>(Some(&erin), vault.clone())
        .await;
    let members = second.subscribe::<p::Members>(Some(&erin), vault).await;
    second
        .wait(details, "the member list to be complete", |r| {
            (r.value["membersLoaded"] == true).then_some(())
        })
        .await;
    assert_eq!(second.replica(members).keyed.len(), 1);

    // The room's history comes back decrypted, page by page, for the search
    // index: the newest event first.
    let page = second
        .request::<p::RoomHistory>(
            Some(&erin),
            HistoryParams {
                room_id: room_id.clone(),
                from: None,
                limit: 50,
            },
        )
        .await;
    let diary = page
        .events
        .iter()
        .find(|event| event["content"]["body"] == "dear diary")
        .expect("the diary's message in the room's history");
    assert_eq!(diary["type"], "m.room.message");
    assert!(diary["event_id"].is_string() && diary["sender"] == erin.as_str());

    // What a sync brings for an encrypted room is handed on decrypted too.
    let feed = first
        .subscribe::<p::RoomEventsStream>(Some(&erin), Empty {})
        .await;
    second
        .request::<p::TimelineSend>(
            Some(&erin),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                content: json!({ "msgtype": "m.text", "body": "second entry" }),
                event_type: None,
                reply_to: None,
            },
        )
        .await;
    first
        .wait(feed, "the new entry in the feed", |r| {
            (r.value["roomId"] == room_id.as_str()
                && r.value["events"].as_array().is_some_and(|events| {
                    events.iter().any(|event| {
                        event["type"] == "m.room.message"
                            && event["content"]["body"] == "second entry"
                    })
                }))
            .then_some(())
        })
        .await;

    // The account's devices are listed: this one and the other, both
    // vouched for by the account now.
    let devices = second.subscribe::<p::Devices>(Some(&erin), Empty {}).await;
    let (this_device, other_device) = second
        .wait(devices, "both devices, verified", |r| {
            if r.keyed.len() != 2 || !r.keyed.values().all(|d| d["verified"] == true) {
                return None;
            }
            let id_of = |current: bool| {
                r.keyed
                    .values()
                    .find(|d| d["current"] == current)
                    .and_then(|d| d["deviceId"].as_str().map(str::to_owned))
            };
            Some((id_of(true)?, id_of(false)?))
        })
        .await;

    // A device is renamed.
    second
        .request::<p::DevicesRename>(
            Some(&erin),
            RenameDeviceParams {
                device_id: this_device.clone(),
                display_name: "Spare laptop".to_owned(),
            },
        )
        .await;
    second
        .wait(devices, "the new name", |r| {
            (r.keyed.get(&this_device)?["displayName"] == "Spare laptop").then_some(())
        })
        .await;

    // The other device is signed out. A homeserver that asks who is there
    // is told the password; without it the command says what is missing.
    let sign_out = |password: Option<String>| DeleteDevicesParams {
        device_ids: vec![other_device.clone()],
        password,
    };
    if let Err(refused) = second
        .try_request::<p::DevicesDelete>(Some(&erin), sign_out(None))
        .await
    {
        let errcode = refused.matrix.as_ref().map(|m| m.errcode.as_str());
        assert_eq!(errcode, Some("M_FORBIDDEN"), "{refused:?}");
        let wrong = second
            .try_request::<p::DevicesDelete>(Some(&erin), sign_out(Some("not it".to_owned())))
            .await
            .expect_err("a wrong password is refused");
        assert_eq!(
            wrong.matrix.map(|m| m.status),
            Some(401),
            "{}",
            wrong.message
        );
        second
            .request::<p::DevicesDelete>(Some(&erin), sign_out(Some(account.password.clone())))
            .await;
    }
    second
        .wait(devices, "one device left", |r| {
            (r.keyed.len() == 1 && r.keyed.contains_key(&this_device)).then_some(())
        })
        .await;

    // The device that was signed out learns that its session is over, and
    // stops asking the homeserver.
    let sessions = first.subscribe::<p::Accounts>(None, Empty {}).await;
    first
        .wait(sessions, "the signed-out device to say so", |r| {
            r.keyed
                .values()
                .any(|s| s["attention"] == "loggedOut" && s["sync"] == "idle")
                .then_some(())
        })
        .await;

    drop(first);
    drop(second);
    first_backend.shutdown().await;
    second_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// A new device is verified by one the account has already: one asks, the
/// other accepts, both are shown the same emoji and both say so.
#[tokio::test(flavor = "multi_thread")]
async fn a_new_device_is_verified_by_another() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 9, "this test needs a ninth account");
    let account = &accounts[8];
    let ready = |r: &support::Replica, recovery: &str, verified: bool| {
        (r.value["recovery"] == recovery && r.value["verified"] == verified).then_some(())
    };

    // The first device has the account's identity and its recovery, and
    // wrote something only the account's devices can read.
    let first_dir = data_dir("verify-first");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let ivan = login(&mut first, &homeserver, account).await;
    let session = first
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    first
        .wait(session, "the first device to be verified", |r| {
            (r.value["verified"] == true && r.value["roomListLoaded"] == true).then_some(())
        })
        .await;
    first
        .request::<p::CryptoEnableRecovery>(Some(&ivan), EnableRecoveryParams::default())
        .await;
    first
        .wait(session, "recovery to be on", |r| ready(r, "enabled", true))
        .await;
    let room_id = diary(&mut first, &ivan).await;

    let second_dir = data_dir("verify-second");
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    assert_eq!(login(&mut second, &homeserver, account).await, ivan);
    let session = second
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    second
        .wait(session, "the second device to be unverified", |r| {
            ready(r, "incomplete", false)
        })
        .await;

    // Neither device has a verification to speak of.
    let first_flow = first
        .subscribe::<p::VerificationStream>(Some(&ivan), Empty {})
        .await;
    let second_flow = second
        .subscribe::<p::VerificationStream>(Some(&ivan), Empty {})
        .await;
    assert!(first.replica(first_flow).value.is_null());
    assert!(second.replica(second_flow).value.is_null());

    // The first device hears of the new one's keys. A request from a device
    // it does not know yet would go unanswered.
    let devices = first.subscribe::<p::Devices>(Some(&ivan), Empty {}).await;
    first
        .wait(devices, "the first to list both devices", |r| {
            (r.keyed.values().filter(|d| d["hasKeys"] == true).count() == 2).then_some(())
        })
        .await;

    // The new device asks, and the first is told.
    second
        .request::<p::VerificationRequest>(Some(&ivan), Empty {})
        .await;
    let flow_id = first
        .wait(first_flow, "the request to arrive", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == true)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    let flow = || VerificationParams {
        flow_id: flow_id.clone(),
    };
    second
        .wait(second_flow, "the request to be out", |r| {
            (r.value["flowId"] == flow_id.as_str() && r.value["incoming"] == false).then_some(())
        })
        .await;

    // The first accepts, and both show the same seven emoji.
    first
        .request::<p::VerificationAccept>(Some(&ivan), flow())
        .await;
    let emojis =
        |r: &support::Replica| (r.value["phase"] == "compare").then(|| r.value["emojis"].clone());
    let on_first = first.wait(first_flow, "emoji on the first", emojis).await;
    let on_second = second
        .wait(second_flow, "emoji on the second", emojis)
        .await;
    assert_eq!(on_first.as_array().map(Vec::len), Some(7), "{on_first}");
    assert_eq!(on_first, on_second);
    assert!(second.replica(second_flow).value["otherDeviceId"].is_string());

    // One says that they match and waits for the other.
    second
        .request::<p::VerificationConfirm>(Some(&ivan), flow())
        .await;
    second
        .wait(second_flow, "the second to wait for the first", |r| {
            (r.value["phase"] == "confirmed").then_some(())
        })
        .await;
    first
        .request::<p::VerificationConfirm>(Some(&ivan), flow())
        .await;
    let done = |r: &support::Replica| (r.value["phase"] == "done").then_some(());
    first.wait(first_flow, "the first to be done", done).await;
    second
        .wait(second_flow, "the second to be done", done)
        .await;

    // The new device is verified, was given the account's secrets by the
    // first, and reads the history.
    second
        .wait(session, "the second device to be verified", |r| {
            ready(r, "enabled", true)
        })
        .await;
    read_diary(&mut second, &ivan, &room_id).await;

    // A request that is turned down says so on both devices.
    first
        .request::<p::VerificationRequest>(Some(&ivan), Empty {})
        .await;
    let again = second
        .wait(second_flow, "the second request to arrive", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == true)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    assert_ne!(again, flow_id);
    second
        .request::<p::VerificationCancel>(
            Some(&ivan),
            CancelVerificationParams {
                flow_id: again.clone(),
                mismatch: false,
            },
        )
        .await;
    second
        .wait(second_flow, "the second to have cancelled", |r| {
            (r.value["phase"] == "cancelled" && r.value["cancelledHere"] == true).then_some(())
        })
        .await;
    first
        .wait(first_flow, "the first to be told", |r| {
            (r.value["flowId"] == again.as_str()
                && r.value["phase"] == "cancelled"
                && r.value["cancelledHere"] == false)
                .then_some(())
        })
        .await;

    drop(first);
    drop(second);
    first_backend.shutdown().await;
    second_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// A room with recent activity is ready before anyone opens it: what was
/// written while this device was off is fetched in the background.
#[tokio::test(flavor = "multi_thread")]
async fn a_recent_room_is_ready_before_it_is_opened() {
    const ENTRIES: usize = 30;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 10, "this test needs a tenth account");
    let account = &accounts[9];
    let entries = |r: &support::Replica| {
        messages(&r.list)
            .iter()
            .filter(|(item, body)| body.starts_with("entry ") && item["eventId"].is_string())
            .count()
    };

    // One device makes a room and is switched off.
    let home_dir = data_dir("warm-home");
    let home_backend = start(&home_dir).await;
    let mut home = Ui::connect(&home_backend);
    let judy = login(&mut home, &homeserver, account).await;
    let room_id = home
        .request::<p::RoomCreate>(
            Some(&judy),
            CreateRoomParams {
                request: json!({ "name": "Logbook" }),
            },
        )
        .await
        .room_id;
    let rooms = home.subscribe::<p::Rooms>(Some(&judy), Empty {}).await;
    home.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    drop(home);
    home_backend.shutdown().await;
    drop(home_backend);

    // Another device of the account writes a screenful into the room.
    let away_dir = data_dir("warm-away");
    let away_backend = start(&away_dir).await;
    let mut away = Ui::connect(&away_backend);
    assert_eq!(login(&mut away, &homeserver, account).await, judy);
    let rooms = away.subscribe::<p::Rooms>(Some(&judy), Empty {}).await;
    away.wait(rooms, "the room on the other device", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    let timeline = away
        .subscribe::<p::Timeline>(Some(&judy), live_timeline(&room_id))
        .await;
    for entry in 0..ENTRIES {
        away.request::<p::TimelineSend>(
            Some(&judy),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                content: json!({ "msgtype": "m.text", "body": format!("entry {entry}") }),
                event_type: None,
                reply_to: None,
            },
        )
        .await;
    }
    away.wait(timeline, "every entry to be sent", |r| {
        (entries(r) == ENTRIES).then_some(())
    })
    .await;
    drop(away);
    away_backend.shutdown().await;

    // Back on, the first device gets the newest event with the sync and
    // nothing before it. Nobody asks for more, and the rest arrives.
    let home_backend = start(&home_dir).await;
    let mut home = Ui::connect(&home_backend);
    let timeline = home
        .subscribe::<p::Timeline>(Some(&judy), live_timeline(&room_id))
        .await;
    home.wait(timeline, "the room to fill in by itself", |r| {
        (entries(r) == ENTRIES).then_some(())
    })
    .await;

    // A room can be asked for by name too, as the UI does for the room under
    // the pointer; one that is ready already takes nothing.
    home.request::<p::RoomWarm>(
        Some(&judy),
        WarmParams {
            room_id: room_id.clone(),
            show_hidden: false,
        },
    )
    .await;

    drop(home);
    home_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&home_dir);
    let _ = std::fs::remove_dir_all(&away_dir);
}

/// State of a type the sync does not carry, such as an emoji pack, is asked
/// of the homeserver when somebody wants it.
#[tokio::test(flavor = "multi_thread")]
async fn state_the_sync_leaves_out_is_fetched() {
    const PACK: &str = "im.ponies.room_emotes";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let dir = data_dir("custom-state");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;
    let grace = login(&mut ui, &homeserver, &accounts[6]).await;

    // A room that had a pack from the start: whoever joins later never sees
    // the event that made it go by.
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({
                    "name": "Studio",
                    "preset": "public_chat",
                    "initial_state": [{
                        "type": PACK,
                        "state_key": "cats",
                        "content": { "pack": { "display_name": "Cats" } },
                    }],
                }),
            },
        )
        .await
        .room_id;
    ui.request::<p::RoomJoin>(
        Some(&grace),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&grace), Empty {}).await;
    ui.wait(rooms, "the room to be joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    // The stream of the room's packs has it all the same.
    let packs = ui
        .subscribe::<p::RoomState>(
            Some(&grace),
            RoomStateParams {
                room_id: room_id.clone(),
                event_type: PACK.to_owned(),
            },
        )
        .await;
    ui.wait(packs, "the pack the room started with", |r| {
        (r.keyed.get("cats")?["content"]["pack"]["display_name"] == "Cats").then_some(())
    })
    .await;

    // And so has the command that reads state once.
    let events = ui
        .request::<p::RoomGetState>(
            Some(&grace),
            GetStateParams {
                room_id: room_id.clone(),
                event_type: PACK.to_owned(),
                state_key: None,
            },
        )
        .await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["state_key"], "cats");

    // A change made now reaches the stream.
    ui.request::<p::RoomSetState>(
        Some(&frank),
        SetStateParams {
            room_id: room_id.clone(),
            event_type: PACK.to_owned(),
            state_key: "cats".to_owned(),
            content: json!({ "pack": { "display_name": "Big cats" } }),
        },
    )
    .await;
    ui.wait(packs, "the pack's new name", |r| {
        (r.keyed.get("cats")?["content"]["pack"]["display_name"] == "Big cats").then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Waits until the member list has a user under a membership.
async fn membership(ui: &mut Ui, members: u32, user_id: &str, wanted: &'static str) {
    ui.wait(members, wanted, |r| {
        (r.keyed.get(user_id)?["membership"] == wanted).then_some(())
    })
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn the_member_list_follows_moderation() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let dir = data_dir("moderation");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;
    let grace = login(&mut ui, &homeserver, &accounts[6]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({ "name": "Gatehouse", "invite": [grace.as_str()] }),
            },
        )
        .await
        .room_id;
    let grace_rooms = ui.subscribe::<p::Rooms>(Some(&grace), Empty {}).await;
    ui.wait(grace_rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&grace),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;

    // The room is known to its creator once a sync has brought it.
    let frank_rooms = ui.subscribe::<p::Rooms>(Some(&frank), Empty {}).await;
    ui.wait(frank_rooms, "the room on Frank's side", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    let members = ui
        .subscribe::<p::Members>(
            Some(&frank),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    membership(&mut ui, members, &grace, "joined").await;

    // A message from someone else is worth a notification, once the first
    // sync is through. It says who wrote, and where.
    let session = ui
        .subscribe::<p::SessionStream>(Some(&frank), Empty {})
        .await;
    ui.wait(session, "Frank's first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let notifications = ui
        .subscribe::<p::Notifications>(Some(&frank), Empty {})
        .await;
    assert!(ui.replica(notifications).value.is_null());
    let grace_timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&room_id))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&grace),
        SendParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            content: json!({ "msgtype": "m.text", "body": "anyone at the gate?" }),
            event_type: None,
            reply_to: None,
        },
    )
    .await;
    ui.wait(notifications, "the notification", |r| {
        let notification = &r.value;
        (notification["roomId"] == room_id.as_str()
            && notification["sender"] == grace.as_str()
            && notification["eventId"].is_string()
            && notification["type"] == "m.room.message"
            && notification["content"]["body"] == "anyone at the gate?")
            .then_some(())
    })
    .await;
    ui.unsubscribe(grace_timeline);

    // What is written in an encrypted room arrives readable.
    let vault_id = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({
                    "name": "Vault",
                    "invite": [grace.as_str()],
                    "initial_state": [{
                        "type": "m.room.encryption",
                        "state_key": "",
                        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                    }],
                }),
            },
        )
        .await
        .room_id;
    ui.wait(grace_rooms, "the invitation to the vault", |r| {
        r.keyed.get(&vault_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&grace),
        JoinParams {
            id_or_alias: vault_id.clone(),
            via: vec![],
        },
    )
    .await;
    ui.wait(grace_rooms, "Grace in the vault", |r| {
        r.keyed
            .get(&vault_id)
            .filter(|room| room["membership"] == "joined" && room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let grace_vault = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&vault_id))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&grace),
        SendParams {
            room_id: vault_id.clone(),
            focus: Focus::Live,
            content: json!({ "msgtype": "m.text", "body": "the code is 4-2" }),
            event_type: None,
            reply_to: None,
        },
    )
    .await;
    ui.wait(notifications, "the notification from the vault", |r| {
        let notification = &r.value;
        (notification["roomId"] == vault_id.as_str()
            && notification["type"] == "m.room.message"
            && notification["content"]["body"] == "the code is 4-2")
            .then_some(())
    })
    .await;
    ui.unsubscribe(grace_vault);
    ui.unsubscribe(notifications);

    // The homeserver's own record of what it notified about has both, the
    // encrypted one decrypted, each with who sent it. Not every homeserver
    // keeps one.
    let listed = ui
        .try_request::<p::NotificationsList>(
            Some(&frank),
            ListNotificationsParams {
                from: None,
                limit: 20,
                only_highlights: false,
            },
        )
        .await;
    let listed = match listed {
        Ok(listed) => listed,
        Err(error) => {
            assert_eq!(error.code, ErrorCode::Unsupported, "{error:?}");
            p::notifications::NotificationsPage {
                notifications: Vec::new(),
                next_token: None,
            }
        }
    };
    if !listed.notifications.is_empty() || listed.next_token.is_some() {
        let bodies: Vec<&str> = listed
            .notifications
            .iter()
            .filter_map(|n| n.event["content"]["body"].as_str())
            .collect();
        assert!(bodies.contains(&"anyone at the gate?"), "{bodies:?}");
        assert!(bodies.contains(&"the code is 4-2"), "{bodies:?}");
        assert!(
            listed
                .notifications
                .iter()
                .all(|n| n.event["sender"] == grace.as_str() && n.sender_name.is_some()),
            "{:?}",
            listed.notifications
        );
    }

    // Each step shows in the list, whether or not the homeserver sends the
    // member's state along with the event.
    let action = |reason: Option<&str>| MemberActionParams {
        room_id: room_id.clone(),
        user_id: grace.clone(),
        reason: reason.map(str::to_owned),
    };
    ui.request::<p::RoomKick>(Some(&frank), action(Some("left the gate open")))
        .await;
    membership(&mut ui, members, &grace, "left").await;
    ui.request::<p::RoomBan>(Some(&frank), action(None)).await;
    membership(&mut ui, members, &grace, "banned").await;
    ui.request::<p::RoomUnban>(Some(&frank), action(None)).await;
    membership(&mut ui, members, &grace, "left").await;
    ui.request::<p::RoomInvite>(Some(&frank), action(Some("all is forgiven")))
        .await;
    membership(&mut ui, members, &grace, "invited").await;

    // The event behind a membership is there to read: who did it, and why.
    let events = ui
        .request::<p::RoomGetState>(
            Some(&frank),
            GetStateParams {
                room_id: room_id.clone(),
                event_type: "m.room.member".to_owned(),
                state_key: Some(grace.clone()),
            },
        )
        .await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["sender"], frank.as_str());
    assert_eq!(events[0]["content"]["reason"], "all is forgiven");

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_thread_keeps_its_replies_together() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 8, "this test needs eight accounts");
    let dir = data_dir("threads");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let heidi = login(&mut ui, &homeserver, &accounts[7]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&heidi),
            CreateRoomParams {
                request: json!({ "name": "Shipyard" }),
            },
        )
        .await
        .room_id;
    // The room is known once a sync has brought it.
    let rooms = ui.subscribe::<p::Rooms>(Some(&heidi), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let room_timeline = ui
        .subscribe::<p::Timeline>(Some(&heidi), live_timeline(&room_id))
        .await;
    let send = |focus: Focus, body: &str| SendParams {
        room_id: room_id.clone(),
        focus,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
    };
    ui.request::<p::TimelineSend>(Some(&heidi), send(Focus::Live, "what shall we build?"))
        .await;
    let root_id = ui
        .wait(room_timeline, "the question to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "what shall we build?")
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        })
        .await;

    // What is written into the thread shows there, under the message the
    // thread starts at.
    let thread = Focus::Thread {
        root_id: root_id.clone(),
    };
    let thread_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&heidi),
            TimelineParams {
                room_id: room_id.clone(),
                focus: thread.clone(),
                show_hidden: false,
            },
        )
        .await;
    ui.request::<p::TimelineSend>(Some(&heidi), send(thread.clone(), "a boat"))
        .await;
    ui.wait(thread_timeline, "the thread with its reply", |r| {
        let bodies: Vec<&str> = messages(&r.list).iter().map(|(_, body)| *body).collect();
        (bodies == ["what shall we build?", "a boat"]
            && messages(&r.list)
                .iter()
                .all(|(item, _)| item["eventId"].is_string()))
        .then_some(())
    })
    .await;

    // The room's own timeline keeps the reply out, and says on the question
    // that a thread hangs off it.
    ui.wait(room_timeline, "the summary of the thread", |r| {
        let question = messages(&r.list)
            .into_iter()
            .find(|(_, body)| *body == "what shall we build?")?
            .0;
        (question["threadSummary"]["count"] == 1).then_some(())
    })
    .await;
    assert!(
        !messages(&ui.replica(room_timeline).list)
            .iter()
            .any(|(_, body)| *body == "a boat"),
        "a thread reply does not show in the room's timeline"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn account_data_after_sync_is_never_the_stale_copy() {
    const TYPE: &str = "com.example.probe";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 3, "this test needs a third account");
    let account = &accounts[2];
    let params = |after_sync| AccountDataParams {
        event_type: TYPE.to_owned(),
        room_id: None,
        after_sync,
    };
    let set = |n: u32| SetAccountDataParams {
        event_type: TYPE.to_owned(),
        content: json!({ "n": n }),
        room_id: None,
    };

    // A device writes, and keeps what the sync echoes back.
    let dir = data_dir("account-data-first");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let carol = login(&mut ui, &homeserver, account).await;
    ui.request::<p::AccountSetData>(Some(&carol), set(1)).await;
    let data = ui
        .subscribe::<p::AccountData>(Some(&carol), params(None))
        .await;
    ui.wait(data, "the write to come back", |r| {
        (r.value["n"] == 1).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);

    // Another device changes it while the first one is closed.
    let other_dir = data_dir("account-data-other");
    let other_backend = start(&other_dir).await;
    let mut other = Ui::connect(&other_backend);
    assert_eq!(login(&mut other, &homeserver, account).await, carol);
    other
        .request::<p::AccountSetData>(Some(&carol), set(2))
        .await;
    drop(other);
    other_backend.shutdown().await;
    drop(other_backend);

    // Back on the first device, the stream that waits for the sync starts
    // from the homeserver's copy, never from the one stored last run.
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let fresh = ui
        .subscribe::<p::AccountData>(Some(&carol), params(Some(true)))
        .await;
    assert_eq!(
        ui.replica(fresh).value,
        json!({ "n": 2 }),
        "the first value is the account's current one"
    );
    let plain = ui
        .subscribe::<p::AccountData>(Some(&carol), params(None))
        .await;
    ui.wait(plain, "the plain stream to catch up", |r| {
        (r.value["n"] == 2).then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other_dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn single_sign_on_comes_back_to_a_loopback_address() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("sso");
    // The "browser": it goes straight to where the homeserver would send it
    // back, with a token the homeserver never issued.
    let opened = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen = opened.clone();
    let browser = Arc::new(std::sync::Mutex::new(None::<std::thread::JoinHandle<()>>));
    let browsing = browser.clone();
    let host = DirHost::new(&dir, "Dirac test").with_opener(Arc::new(move |url: &str| {
        seen.lock().unwrap().push(url.to_owned());
        let url = url::Url::parse(url).map_err(|e| e.to_string())?;
        let back = url
            .query_pairs()
            .find(|(key, _)| key == "redirectUrl")
            .map(|(_, value)| value.into_owned())
            .ok_or("no redirectUrl")?;
        *browsing.lock().unwrap() = Some(std::thread::spawn(move || {
            let back = url::Url::parse(&back).unwrap();
            let get = |target: &str| {
                let mut stream =
                    std::net::TcpStream::connect((back.host_str().unwrap(), back.port().unwrap()))
                        .unwrap();
                std::io::Write::write_all(
                    &mut stream,
                    format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes(),
                )
                .unwrap();
                let mut page = String::new();
                std::io::Read::read_to_string(&mut stream, &mut page).unwrap();
                page
            };
            // Someone else on the machine, without the secret path, cannot
            // slip the app a token of their own.
            let planted = get("/?loginToken=planted");
            assert!(planted.starts_with("HTTP/1.1 404"), "{planted}");
            assert!(back.path().len() > 16, "{back}");
            let page = get(&format!("{}?loginToken=never-issued", back.path()));
            assert!(page.starts_with("HTTP/1.1 200"), "{page}");
            // The browser waits for the homeserver's answer, and does not
            // call a refused token a success.
            assert!(page.contains("Not signed in"), "{page}");
        }));
        Ok(())
    }));
    let backend = Backend::start(Arc::new(host))
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let hello = ui
        .request::<p::AppHello>(
            None,
            HelloParams {
                protocol_version: PROTOCOL_VERSION,
            },
        )
        .await;
    assert!(hello.capabilities.contains(&Capability::SsoLoopback));

    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    ui.request::<p::AuthDiscover>(
        Some(&pending),
        DiscoverParams {
            server: homeserver.clone(),
        },
    )
    .await;
    // The browser comes back with the token, which the homeserver refuses.
    let refused = ui
        .try_request::<p::AuthLoginSso>(
            Some(&pending),
            LoginSsoParams {
                server: homeserver.clone(),
                idp_id: Some("invented-provider".to_owned()),
                device_name: None,
            },
        )
        .await
        .expect_err("a token the homeserver never issued");
    assert_eq!(refused.code, ErrorCode::Matrix, "{}", refused.message);
    let browser = browser
        .lock()
        .unwrap()
        .take()
        .expect("the browser was opened");
    browser.join().expect("the browser saw what it should");
    let opened = opened.lock().unwrap().clone();
    assert_eq!(opened.len(), 1);
    assert!(opened[0].contains("/login/sso/redirect"), "{}", opened[0]);
    assert!(opened[0].contains("invented-provider"), "{}", opened[0]);

    // The pending account can still log in another way.
    ui.request::<p::AuthLoginPassword>(
        Some(&pending),
        LoginPasswordParams {
            server: homeserver.clone(),
            user: accounts[0].user.clone(),
            password: accounts[0].password.clone(),
            device_name: None,
        },
    )
    .await;
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Logging out, or quitting, right after a login stops the sync at once.
/// The SDK loses a stop that arrives before its sync loop first runs, which
/// once left a logout or an exit waiting forever.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_stopped_right_after_it_starts_stops() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("stop-at-once");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = &accounts[0];
    let quick = std::time::Duration::from_secs(8);
    let log_in = async |ui: &mut Ui| {
        let pending = ui
            .request::<p::AccountsBeginLogin>(None, Empty {})
            .await
            .account;
        ui.request::<p::AuthDiscover>(
            Some(&pending),
            DiscoverParams {
                server: homeserver.clone(),
            },
        )
        .await;
        ui.request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: homeserver.clone(),
                user: account.user.clone(),
                password: account.password.clone(),
                device_name: None,
            },
        )
        .await
        .account
    };
    for round in 0..10 {
        let mxid = log_in(&mut ui).await;
        let started = std::time::Instant::now();
        ui.request::<p::AuthLogout>(Some(&mxid), Empty {}).await;
        let took = started.elapsed();
        assert!(took < quick, "round {round}: the logout took {took:?}");
    }
    log_in(&mut ui).await;
    let started = std::time::Instant::now();
    tokio::time::timeout(quick * 2, backend.shutdown())
        .await
        .expect("the shutdown ends");
    let took = started.elapsed();
    assert!(took < quick, "the shutdown took {took:?}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// The unread counts of one room in a `rooms` replica, as
/// `(messages, notifications, mentions, muted)`.
fn unread_of(r: &support::Replica, room_id: &str) -> Option<(u64, u64, u64, bool)> {
    let unread = &r.keyed.get(room_id)?["unread"];
    Some((
        unread["messages"].as_u64()?,
        unread["notifications"].as_u64()?,
        unread["mentions"].as_u64()?,
        unread["muted"].as_bool()?,
    ))
}

#[tokio::test(flavor = "multi_thread")]
async fn unread_counts_follow_the_rules() {
    // More than a sync brings back, and more than a recent room is paged
    // back by itself after a gap.
    const AWAY: u64 = 120;
    // More rooms than are readied at startup.
    const FILLERS: usize = 9;
    // Written while the device is up, from several connections at once, so
    // that syncs skip some of it.
    const BURST: u64 = 30;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");

    // The friend writes from a device of their own, which stays up while the
    // account's device is switched off.
    let friend_dir = data_dir("unread-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[3]).await;

    let dir = data_dir("unread");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    let create = |name: &str| CreateRoomParams {
        request: json!({ "name": name, "invite": [me], "preset": "private_chat" }),
    };
    let chat = there
        .request::<p::RoomCreate>(Some(&friend), create("Unread chat"))
        .await
        .room_id;
    let yard = there
        .request::<p::RoomCreate>(Some(&friend), create("Unread yard"))
        .await
        .room_id;
    let pier = there
        .request::<p::RoomCreate>(Some(&friend), create("Unread pier"))
        .await
        .room_id;
    // Two more direct chats, one of them encrypted, catch up after the
    // device was off.
    let plain = there
        .request::<p::RoomCreate>(Some(&friend), create("Unread plain"))
        .await
        .room_id;
    let secret = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({
                    "name": "Unread secret",
                    "invite": [me],
                    "preset": "private_chat",
                    "initial_state": [{
                        "type": "m.room.encryption",
                        "state_key": "",
                        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
                    }],
                }),
            },
        )
        .await
        .room_id;
    let directs = [&chat, &plain, &secret];
    for room_id in [&chat, &yard, &pier, &plain, &secret] {
        ui.wait(rooms, "the invitation", |r| {
            r.keyed.get(room_id).map(|_| ())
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
    }
    ui.request::<p::AccountSetData>(
        Some(&me),
        p::rooms::SetAccountDataParams {
            event_type: "m.direct".to_owned(),
            content: json!({ friend.clone(): directs }),
            room_id: None,
        },
    )
    .await;
    ui.wait(rooms, "the chats to be direct and the rooms joined", |r| {
        (directs.iter().all(|id| r.keyed[*id]["isDirect"] == true)
            && [&chat, &yard, &pier, &plain, &secret]
                .iter()
                .all(|id| r.keyed[*id]["membership"] == "joined"))
        .then_some(())
    })
    .await;
    // Messages in the encrypted chat are sent from the friend's timeline,
    // which encrypts them.
    let friend_rooms = there.subscribe::<p::Rooms>(Some(&friend), Empty {}).await;
    there
        .wait(friend_rooms, "the account in the encrypted chat", |r| {
            (r.keyed.get(&secret)?["joinedCount"].as_u64()? >= 2).then_some(())
        })
        .await;
    let secret_timeline = there
        .subscribe::<p::Timeline>(Some(&friend), live_timeline(&secret))
        .await;
    let whisper = async |there: &mut Ui, body: String| {
        there
            .request::<p::TimelineSend>(
                Some(&friend),
                SendParams {
                    room_id: secret.clone(),
                    focus: Focus::Live,
                    content: json!({ "msgtype": "m.text", "body": body }),
                    event_type: None,
                    reply_to: None,
                },
            )
            .await;
    };

    let mut sent = 0;
    let mut say = async |there: &mut Ui, room_id: &str, content: Value| -> String {
        sent += 1;
        let event = there
            .request::<p::RawRequest>(
                Some(&friend),
                RawRequestParams {
                    method: "PUT".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/unread-{sent}"
                    ),
                    query: None,
                    body: Some(content),
                },
            )
            .await;
        event["event_id"].as_str().unwrap().to_owned()
    };
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });

    // In a direct chat every message is a ping.
    say(&mut there, &chat, text("are you there?")).await;
    ui.wait(rooms, "a ping in the chat", |r| {
        (unread_of(r, &chat)? == (1, 1, 1, false)).then_some(())
    })
    .await;

    // In a room, a plain message only makes it unread; one that names the
    // user is counted and pings.
    let first = say(&mut there, &yard, text("nothing much")).await;
    ui.wait(rooms, "an unread message in the room", |r| {
        (unread_of(r, &yard)? == (1, 0, 0, false)).then_some(())
    })
    .await;
    say(
        &mut there,
        &yard,
        json!({
            "msgtype": "m.text",
            "body": "look at this",
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    ui.wait(rooms, "a mention in the room", |r| {
        (unread_of(r, &yard)? == (2, 1, 1, false)).then_some(())
    })
    .await;

    // A muted room shows nothing, though it still has something to read.
    let rules = |muted: bool| p::notifications::UnreadRules {
        rooms: vec![p::notifications::RoomUnreadRule {
            room_id: yard.clone(),
            level: None,
            pings: None,
            muted,
        }],
        ..Default::default()
    };
    ui.request::<p::NotificationsSetRules>(Some(&me), rules(true))
        .await;
    ui.wait(rooms, "the room to be muted", |r| {
        (unread_of(r, &yard)? == (2, 0, 0, true)).then_some(())
    })
    .await;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules(false))
        .await;
    ui.wait(rooms, "the room to be heard again", |r| {
        (unread_of(r, &yard)? == (2, 1, 1, false)).then_some(())
    })
    .await;

    // Reading the room clears it. A reply in a thread makes it unread again,
    // though the room's own timeline has nothing new.
    let read = |room_id: &str| MarkRoomReadParams {
        room_id: room_id.to_owned(),
        private: false,
    };
    ui.request::<p::RoomMarkRead>(Some(&me), read(&yard)).await;
    ui.wait(rooms, "the room to be read", |r| {
        (unread_of(r, &yard)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    say(
        &mut there,
        &yard,
        json!({
            "msgtype": "m.text",
            "body": "about that",
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": first,
                "is_falling_back": true,
                "m.in_reply_to": { "event_id": first },
            },
        }),
    )
    .await;
    ui.wait(rooms, "the thread reply to count", |r| {
        (unread_of(r, &yard)?.0 == 1).then_some(())
    })
    .await;
    // Marking the room as read takes in its threads.
    ui.request::<p::RoomMarkRead>(Some(&me), read(&yard)).await;
    ui.wait(rooms, "the thread to be read", |r| {
        (unread_of(r, &yard)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    say(&mut there, &plain, text("hello")).await;
    whisper(&mut there, "hello".to_owned()).await;
    ui.wait(rooms, "the other chats to be unread", |r| {
        (unread_of(r, &plain)?.0 == 1 && unread_of(r, &secret)?.0 == 1).then_some(())
    })
    .await;
    for room_id in directs {
        ui.request::<p::RoomMarkRead>(Some(&me), read(room_id))
            .await;
    }
    ui.wait(rooms, "the chats to be read", |r| {
        directs
            .iter()
            .all(|id| unread_of(r, id) == Some((0, 0, 0, false)))
            .then_some(())
    })
    .await;

    // Rooms with newer activity than the direct chats, so that those are
    // not among the rooms readied at startup and only the unread counts
    // fetch their history.
    let mut fillers = Vec::new();
    for index in 0..FILLERS {
        let room_id = there
            .request::<p::RoomCreate>(Some(&friend), create(&format!("Unread filler {index}")))
            .await
            .room_id;
        ui.wait(rooms, "the filler's invitation", |r| {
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
        fillers.push(room_id);
    }
    ui.wait(rooms, "the fillers to be joined", |r| {
        fillers
            .iter()
            .all(|id| r.keyed[id]["membership"] == "joined")
            .then_some(())
    })
    .await;

    // The rules outlast a restart, and so does what was read. While the
    // device is off, far more is written than a sync brings back at once.
    ui.request::<p::NotificationsSetRules>(Some(&me), rules(true))
        .await;
    ui.wait(rooms, "the room to be muted again", |r| {
        (unread_of(r, &yard)?.3).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    for index in 0..AWAY {
        say(&mut there, &yard, text(&format!("while away {index}"))).await;
        say(&mut there, &plain, text(&format!("while away {index}"))).await;
        whisper(&mut there, format!("while away {index}")).await;
    }
    let last = format!("while away {}", AWAY - 1);
    there
        .wait(secret_timeline, "the encrypted messages to be sent", |r| {
            messages(&r.list)
                .iter()
                .any(|(item, body)| *body == last && item["eventId"].is_string())
                .then_some(())
        })
        .await;
    // Another room's newest message is a reply in a thread, so a device that
    // signs in now holds only that reply of the room.
    let root = say(&mut there, &pier, text("pier root")).await;
    for index in 1..=3 {
        say(&mut there, &pier, text(&format!("pier line {index}"))).await;
    }
    for index in 1..=2 {
        say(
            &mut there,
            &pier,
            json!({
                "msgtype": "m.text",
                "body": format!("pier thread reply {index}"),
                "m.relates_to": {
                    "rel_type": "m.thread",
                    "event_id": root,
                    "is_falling_back": true,
                    "m.in_reply_to": { "event_id": root },
                },
            }),
        )
        .await;
    }

    for room_id in &fillers {
        say(&mut there, room_id, text("filler")).await;
    }
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account restored", |r| {
        r.keyed
            .values()
            .any(|s| s["phase"] == "ready" && s["account"] == me.as_str())
            .then_some(())
    })
    .await;
    let back = std::time::Instant::now();
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    // The direct chats count every message written while away, and while
    // the history comes in their counts only climb: what the badge shows
    // never goes back down. Synapse gives no counts with the sync, so there
    // the count climbs page by page; Tuwunel and Continuwuity give theirs
    // at once.
    let full = Some((AWAY, AWAY, AWAY, false));
    let mut seen: [Vec<(u64, u64, u64)>; 2] = [Vec::new(), Vec::new()];
    ui.until("every message written while away to count", |ui| {
        let r = ui.replica(rooms);
        let now = [unread_of(r, &plain), unread_of(r, &secret)];
        for (seen, now) in seen.iter_mut().zip(now) {
            let Some((messages, notifications, mentions, _)) = now else {
                continue;
            };
            if seen.last() != Some(&(messages, notifications, mentions)) {
                seen.push((messages, notifications, mentions));
            }
        }
        // The muted room is not paged back: nobody sees its count, only
        // that it is unread.
        let yard_unread =
            unread_of(r, &yard).is_some_and(|(messages, _, _, muted)| messages > 0 && muted);
        (now == [full, full] && yard_unread).then_some(())
    })
    .await;
    let caught_up = back.elapsed();
    eprintln!(
        "caught up after {caught_up:?}: plain {:?}, encrypted {:?}",
        seen[0], seen[1]
    );
    for seen in &seen {
        // The first value can be the one stored before the device went off.
        let climbing = seen.iter().skip(1).collect::<Vec<_>>();
        assert!(
            climbing.windows(2).all(|pair| pair[0].0 <= pair[1].0
                && pair[0].1 <= pair[1].1
                && pair[0].2 <= pair[1].2),
            "a count went back down while catching up: {seen:?}"
        );
    }
    assert!(
        caught_up < std::time::Duration::from_secs(20),
        "catching up took {caught_up:?}"
    );
    // A room read to the end shows nothing unread after the restart.
    assert_eq!(unread_of(ui.replica(rooms), &chat), Some((0, 0, 0, false)));

    // Messages written while the device is up, faster than it syncs, leave
    // gaps again, and the SDK unloads the history once more. The count
    // still never goes back down, and reaches the full number.
    let mut senders: Vec<Ui> = (0..10).map(|_| Ui::connect(&friend_backend)).collect();
    futures_util::future::join_all(senders.iter_mut().enumerate().map(|(sender, ui)| {
        let (plain, friend) = (plain.clone(), friend.clone());
        async move {
            for index in 0..BURST / 10 {
                let _: Value = ui
                    .request::<p::RawRequest>(
                        Some(&friend),
                        RawRequestParams {
                            method: "PUT".to_owned(),
                            path: format!(
                                "/_matrix/client/v3/rooms/{plain}/send/m.room.message/burst-{sender}-{index}"
                            ),
                            query: None,
                            body: Some(json!({ "msgtype": "m.text", "body": "in a hurry" })),
                        },
                    )
                    .await;
            }
        }
    }))
    .await;
    drop(senders);
    let burst = std::time::Instant::now();
    // Synapse was seen, under load, to leave one of the messages sent at the
    // same moment out of the room's history, for every client: the count
    // follows the history as the homeserver gives it.
    let history = there
        .request::<p::RawRequest>(
            Some(&friend),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{plain}/messages"),
                query: Some(vec![
                    ("dir".to_owned(), "b".to_owned()),
                    ("limit".to_owned(), "100".to_owned()),
                ]),
                body: None,
            },
        )
        .await;
    let visible = history["chunk"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["content"]["body"] == "in a hurry")
        .count() as u64;
    if visible < BURST {
        eprintln!("the homeserver's history holds {visible} of {BURST} hurried messages");
    }
    let mut seen = Vec::new();
    let mut follow = |ui: &mut Ui, wanted: u64| {
        let now = unread_of(ui.replica(rooms), &plain).map(|(m, n, h, _)| (m, n, h));
        if let Some(now) = now
            && seen.last() != Some(&now)
        {
            seen.push(now);
        }
        (now == Some((wanted, wanted, wanted))).then_some(())
    };
    let patience = std::time::Duration::from_secs(30);
    let hurried = tokio::time::timeout(
        patience,
        ui.until("the hurried messages to count", |ui| {
            follow(ui, AWAY + visible)
        }),
    )
    .await;
    // One more, after things have settled: the SDK counts it on top of what
    // it holds, which must be everything back to the receipt.
    let last = match hurried {
        Ok(()) => {
            say(&mut there, &plain, text("one more")).await;
            tokio::time::timeout(
                patience,
                ui.until("the last message to count", |ui| {
                    follow(ui, AWAY + visible + 1)
                }),
            )
            .await
        }
        Err(error) => Err(error),
    };
    assert!(
        last.is_ok(),
        "the hurried messages did not all count: {seen:?}"
    );
    let burst = burst.elapsed();
    eprintln!("hurried messages counted after {burst:?}: {seen:?}");
    assert!(
        seen.windows(2)
            .all(|pair| pair[0].0 <= pair[1].0 && pair[0].1 <= pair[1].1 && pair[0].2 <= pair[1].2),
        "a count went back down after a later gap: {seen:?}"
    );
    assert!(
        burst < std::time::Duration::from_secs(20),
        "counting the hurried messages took {burst:?}"
    );

    // A new device marks that room as read from the list, without opening
    // it: all it holds of the room is the newest thread reply.
    let new_dir = data_dir("unread-new");
    let new_backend = start(&new_dir).await;
    let mut new = Ui::connect(&new_backend);
    login(&mut new, &homeserver, &accounts[2]).await;
    let new_rooms = new.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    new.wait(new_rooms, "the room to be unread on the new device", |r| {
        (unread_of(r, &pier)?.0 > 0).then_some(())
    })
    .await;
    new.request::<p::RoomMarkRead>(Some(&me), read(&pier)).await;
    new.wait(new_rooms, "the room to be read on the new device", |r| {
        (unread_of(r, &pier)? == (0, 0, 0, false)).then_some(())
    })
    .await;

    // The first device finds it read too, also once it holds the room's
    // messages, as when the room was readied for the pointer resting on it:
    // a count from them must start at the receipt.
    let warm = WarmParams {
        room_id: pier.clone(),
        show_hidden: false,
    };
    ui.request::<p::RoomWarm>(Some(&me), warm.clone()).await;
    ui.wait(rooms, "the room to be read on the first device", |r| {
        (unread_of(r, &pier)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    // Opening the room marks its timeline as read where its own messages
    // end, before the thread reply the receipt is on; the room stays read.
    let pier_timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&pier))
        .await;
    ui.wait(pier_timeline, "the room's messages", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "pier line 3")
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineMarkRead>(
        Some(&me),
        MarkReadParams {
            room_id: pier.clone(),
            focus: Focus::Live,
            private: false,
        },
    )
    .await;
    // A sync that would bring a receipt back has come in.
    let yard_before = unread_of(ui.replica(rooms), &yard).unwrap().0;
    say(&mut there, &yard, text("one for the muted room")).await;
    ui.wait(rooms, "the muted room's new message", |r| {
        (unread_of(r, &yard)?.0 > yard_before).then_some(())
    })
    .await;
    assert_eq!(unread_of(ui.replica(rooms), &pier), Some((0, 0, 0, false)));
    // So does the new device after a restart.
    drop(new);
    new_backend.shutdown().await;
    drop(new_backend);
    let new_backend = start(&new_dir).await;
    let mut new = Ui::connect(&new_backend);
    let new_accounts = new.subscribe::<p::Accounts>(None, Empty {}).await;
    new.wait(new_accounts, "the new device restored", |r| {
        r.keyed
            .values()
            .any(|s| s["phase"] == "ready" && s["account"] == me.as_str())
            .then_some(())
    })
    .await;
    let new_rooms = new.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    new.request::<p::RoomWarm>(Some(&me), warm).await;
    new.wait(new_rooms, "the room to be read after a restart", |r| {
        (unread_of(r, &pier)? == (0, 0, 0, false)).then_some(())
    })
    .await;

    // A message after that is the only one unread, on both devices.
    say(&mut there, &pier, text("pier after the mark")).await;
    ui.wait(rooms, "one new message", |r| {
        (unread_of(r, &pier)? == (1, 0, 0, false)).then_some(())
    })
    .await;
    new.wait(new_rooms, "one new message on the new device", |r| {
        (unread_of(r, &pier)? == (1, 0, 0, false)).then_some(())
    })
    .await;

    drop(ui);
    drop(new);
    drop(there);
    backend.shutdown().await;
    new_backend.shutdown().await;
    friend_backend.shutdown().await;
    for dir in [&dir, &new_dir, &friend_dir] {
        let _ = std::fs::remove_dir_all(dir);
    }
}
