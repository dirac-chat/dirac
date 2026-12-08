//! End-to-end tests of the backend against a real homeserver.
//!
//! They run only when `DIRAC_TEST_HOMESERVER` and `DIRAC_TEST_ACCOUNTS` are
//! set (see `backend/README.md`), with accounts made for the purpose: most
//! tests create rooms and devices and never clean them up. The presence
//! tests, and the test of a removed account, have accounts of their own
//! (`PRESENCE_ACCOUNTS`) and leave them as they found them.

// The SDK's futures nest deeply; matrix-sdk itself raises the limit too.
#![recursion_limit = "256"]

#[path = "live/send_encryption.rs"]
mod send_encryption;
mod support;
// Pushers and pushes.
#[path = "live/push.rs"]
mod push;
// The runtime of every `#[tokio::test]` here: the apps' (see the module).
use support::tokio;

use std::{collections::BTreeMap, sync::Arc};

use dirac_core::protocol::{
    self as p, Capability, Empty, ErrorCode, HelloParams, PROTOCOL_VERSION, RawRequestParams,
    accounts::AccountParams,
    auth::{
        LoginPasswordParams, LoginSsoParams, RegisterFlowsParams, RegisterParams,
        RegistrationStatus, ResetPasswordParams, SsoAction, SsoUrlParams,
    },
    crypto::{
        BackupDeletion, BackupDeletionPlan, BackupToDelete, EnableRecoveryParams, ExportKeysParams,
        ImportKeysParams, KeyChangeParams, RecoverParams, ResetIdentityParams,
    },
    devices::{DeleteDevicesParams, RenameDeviceParams},
    media::{CancelUploadParams, FileRef, UploadParams},
    notifications::ListNotificationsParams,
    profile::{SetAvatarParams, SetDisplayNameParams},
    rooms::{
        AccountDataParams, CreateRoomParams, EventAtParams, GetStateParams, GetStatesParams,
        JoinParams, ListAccountDataParams, MarkRoomReadParams, MemberActionParams, MemberParams,
        RoomParams, RoomStateParams, SetAccountDataParams, SetStateParams, TypingParams,
        UserParams, WarmParams,
    },
    timeline::{
        CancelEditParams, Direction, EditParams, Focus, ItemParams, MarkReadParams, PaginateParams,
        ReactParams, RedactParams, SendAttachmentParams, SendParams, TimelineParams,
    },
    verification::{
        AcceptVerificationParams, CancelVerificationParams, RequestDeviceVerificationParams,
        RequestUserVerificationParams, RequestVerificationParams, ScanVerificationParams,
        VerificationParams,
    },
};
use dirac_core::{Backend, host::native::DirHost};
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters},
    ruma::events::room::MediaSource,
};
use serde_json::{Value, json};
use support::{
    HeldHost, Hold, PATIENCE, Proxy, Replica, TestAccount, Ui, Verdict, data_dir, live, start,
    start_with_host,
};

/// Logs an account in on a fresh slot and returns its MXID.
async fn login(ui: &mut Ui, homeserver: &str, account: &TestAccount) -> String {
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    let info = ui.discover(&pending, homeserver).await;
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

/// A command must use the same timeline as the stream, even while the other
/// Show Hidden Events variant is cached. Each command starts with the normal
/// timeline older than the one the caller is looking at.
#[tokio::test(flavor = "multi_thread")]
async fn timeline_commands_use_the_subscribed_variant() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let fail = Arc::new(AtomicBool::new(false));
    let fail_sends = fail.clone();
    let receipt = Arc::new(std::sync::Mutex::new(Value::Null));
    let seen_receipt = receipt.clone();
    let proxy = Proxy::start(&homeserver, move |request| {
        if fail_sends.load(Ordering::SeqCst) && request.path.contains("/send/m.room.message/") {
            return Verdict::Answer(
                403,
                json!({"errcode": "M_FORBIDDEN", "error": "test failure"}),
            );
        }
        if request.path.ends_with("/read_markers") {
            *seen_receipt.lock().unwrap() = request.body.clone();
        }
        Verdict::Forward
    })
    .await;
    let (backend, host) = start_with_host(&data_dir("timeline-variants")).await;
    let mut ui = Ui::connect(&backend);
    let account = login(&mut ui, &proxy.url, &accounts[0]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&account),
            CreateRoomParams {
                request: json!({"name": "Timeline variants"}),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&account), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let normal = live_timeline(&room_id);
    let shown = TimelineParams {
        show_hidden: true,
        ..normal.clone()
    };
    let open = async |ui: &mut Ui| {
        let normal = ui
            .subscribe::<p::Timeline>(Some(&account), normal.clone())
            .await;
        let shown = ui
            .subscribe::<p::Timeline>(Some(&account), shown.clone())
            .await;
        (normal, shown)
    };
    let close = |ui: &mut Ui, (normal, shown)| {
        ui.unsubscribe(normal);
        ui.unsubscribe(shown);
    };
    let text = |body: &str| json!({"msgtype": "m.text", "body": body});
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: true,
        content: text(body),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let item = |item_id| ItemParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: true,
        item_id,
    };

    // Developer Tools sends directly to the room, with no row or reply.
    let streams = open(&mut ui).await;
    // The SDK numbers items independently. Events only the shown variant
    // includes put its subsequent item IDs beyond those in the other one.
    for index in 0..3 {
        let event_id = send_now(
            &mut ui,
            &account,
            &room_id,
            "chat.dirac.test.hidden",
            json!({ "index": index }),
        )
        .await;
        ui.wait(
            streams.1,
            "an event only the shown timeline includes",
            |r| {
                r.list
                    .iter()
                    .any(|row| row["eventId"] == event_id)
                    .then_some(())
            },
        )
        .await;
    }
    let confirmed = ui
        .request::<p::TimelineSendConfirmed>(
            Some(&account),
            p::timeline::SendConfirmedParams {
                room_id: room_id.clone(),
                event_type: "m.room.message".to_owned(),
                content: text("the original"),
            },
        )
        .await;
    close(&mut ui, streams);
    let streams = open(&mut ui).await;
    let item_id_for = async |ui: &mut Ui, stream, event_id: &str| {
        ui.wait(stream, "the sent message", |r| {
            r.list.iter().find(|row| row["eventId"] == event_id)?["id"]
                .as_str()
                .map(str::to_owned)
        })
        .await
    };
    let target = item_id_for(&mut ui, streams.1, &confirmed.event_id).await;
    let ordinary_id = item_id_for(&mut ui, streams.0, &confirmed.event_id).await;
    assert_ne!(target, ordinary_id);
    let wrong_variant = ui
        .try_request::<p::TimelineReact>(
            Some(&account),
            ReactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: true,
                item_id: ordinary_id,
                key: "🎉".to_owned(),
                shortcode: None,
                join: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(wrong_variant.code, ErrorCode::NotFound);
    let reacted = ui
        .try_request::<p::TimelineReact>(
            Some(&account),
            ReactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: true,
                item_id: target.clone(),
                key: "🎉".to_owned(),
                shortcode: None,
                join: None,
            },
        )
        .await;
    if reacted.is_ok() {
        ui.wait(streams.1, "the reaction in the shown timeline", |r| {
            let item = r.list.iter().find(|row| row["id"] == target)?;
            (item["reactions"][0]["key"] == "🎉").then_some(())
        })
        .await;
    }
    close(&mut ui, streams);

    let streams = open(&mut ui).await;
    let edited = ui
        .try_request::<p::TimelineEdit>(
            Some(&account),
            EditParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: true,
                item_id: target.clone(),
                content: text("the edit"),
                mentions: None,
                edit_id: None,
            },
        )
        .await;
    if edited.is_ok() {
        ui.wait(streams.1, "the edit in the shown timeline", |r| {
            messages(&r.list)
                .iter()
                .any(|(_, body)| *body == "the edit")
                .then_some(())
        })
        .await;
    }
    close(&mut ui, streams);

    let streams = open(&mut ui).await;
    let redacted = ui
        .try_request::<p::TimelineRedact>(
            Some(&account),
            RedactParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: true,
                item_id: target,
                reason: None,
            },
        )
        .await;
    if redacted.is_ok() {
        ui.wait(streams.1, "the redaction in the shown timeline", |r| {
            r.list
                .iter()
                .any(|row| row["eventId"] == confirmed.event_id && row["body"]["t"] == "redacted")
                .then_some(())
        })
        .await;
    }
    close(&mut ui, streams);

    let streams = open(&mut ui).await;
    fail.store(true, Ordering::SeqCst);
    let failed_echo = async |ui: &mut Ui, streams: (u32, u32), body: &str| {
        let txn = ui
            .request::<p::TimelineSend>(Some(&account), send(body))
            .await
            .txn_id;
        let failed_id = async |ui: &mut Ui, stream| {
            ui.wait(stream, "a failed local echo", |r| {
                let row = r.list.iter().find(|row| row["txnId"] == txn)?;
                if row["sendState"]["t"] != "failed" {
                    return None;
                }
                assert!(row["eventId"].is_null());
                row["id"].as_str().map(str::to_owned)
            })
            .await
        };
        let shown = failed_id(ui, streams.1).await;
        assert_ne!(shown, failed_id(ui, streams.0).await);
        (txn, shown)
    };
    let (retry_txn, retry_id) = failed_echo(&mut ui, streams, "retry this").await;
    // Text sends use the shared queue. Opening both streams again restores
    // their order independently of whatever timeline the send consulted.
    close(&mut ui, streams);
    let streams = open(&mut ui).await;
    fail.store(false, Ordering::SeqCst);
    let retried = ui
        .try_request::<p::TimelineRetry>(Some(&account), item(retry_id))
        .await;
    if retried.is_ok() {
        ui.wait(streams.1, "the retry to be sent", |r| {
            messages(&r.list)
                .iter()
                .any(|(row, body)| *body == "retry this" && row["eventId"].is_string())
                .then_some(())
        })
        .await;
    } else {
        // Clear this failed attempt by transaction ID so the cancel case
        // starts with an empty send queue even on a backend with the bug.
        ui.request::<p::TimelineCancel>(Some(&account), item(retry_txn))
            .await;
    }
    fail.store(true, Ordering::SeqCst);
    let (cancel_txn, cancel_id) = failed_echo(&mut ui, streams, "cancel this").await;
    close(&mut ui, streams);
    let streams = open(&mut ui).await;
    let cancelled = ui
        .try_request::<p::TimelineCancel>(Some(&account), item(cancel_id))
        .await;
    if cancelled.as_ref().is_ok_and(|answer| answer.cancelled) {
        ui.wait(streams.1, "the canceled echo to disappear", |r| {
            r.list
                .iter()
                .all(|row| row["txnId"] != cancel_txn)
                .then_some(())
        })
        .await;
    } else {
        ui.request::<p::TimelineCancel>(Some(&account), item(cancel_txn))
            .await;
    }
    fail.store(false, Ordering::SeqCst);

    // All send paths publish to the room, so both visible variants receive
    // the same event, even though their local item IDs differ.
    let marker = ui
        .request::<p::TimelineSend>(Some(&account), send("receipt target"))
        .await;
    let marker_event = ui
        .wait(streams.1, "the receipt target", |r| {
            let (item, _) = messages(&r.list)
                .into_iter()
                .find(|(row, body)| *body == "receipt target" && row["sendState"].is_null())?;
            item["eventId"].as_str().map(str::to_owned)
        })
        .await;
    assert!(!marker.txn_id.is_empty());
    close(&mut ui, streams);
    let streams = open(&mut ui).await;
    ui.request::<p::TimelineMarkRead>(
        Some(&account),
        MarkReadParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: true,
            private: false,
        },
    )
    .await;
    assert_eq!(receipt.lock().unwrap()["m.fully_read"], marker_event);

    for direct in [None, Some("variant-upload".to_owned())] {
        let label = if direct.is_some() {
            "direct.png"
        } else {
            "queued.png"
        };
        host.put_file(label, some_bytes(32, 1));
        let mut params = attachment(&room_id, Focus::Live, label, label, json!({}));
        params.direct = direct;
        params.show_hidden = true;
        ui.request::<p::TimelineSendAttachment>(Some(&account), params)
            .await;
        for stream in [streams.0, streams.1] {
            ui.wait(stream, "the attachment to be sent", |r| {
                attachments(&r.list, label)
                    .iter()
                    .any(|row| row["eventId"].is_string())
                    .then_some(())
            })
            .await;
        }
    }

    close(&mut ui, streams);
    let streams = open(&mut ui).await;
    let reached_start = |ui: &Ui, stream| {
        ui.replica(stream)
            .list
            .iter()
            .any(|row| row["v"]["t"] == "timelineStart")
    };
    assert!(!reached_start(&ui, streams.1));
    for _ in 0..3 {
        let page = ui
            .request::<p::TimelinePaginate>(
                Some(&account),
                PaginateParams {
                    room_id: room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: true,
                    dir: Direction::Back,
                    count: 100,
                },
            )
            .await;
        if page.reached_end {
            break;
        }
        // Every command again starts with the normal timeline as the older one.
        let reopened = open(&mut ui).await;
        close(&mut ui, reopened);
    }
    // A snapshot read after the page sees the timeline start only where the
    // SDK inserted it. Reopen both streams to drain any deltas first.
    let paged = open(&mut ui).await;
    let shown_paged = reached_start(&ui, paged.1);
    let normal_paged = reached_start(&ui, paged.0);
    eprintln!(
        "react={reacted:?}; edit={edited:?}; redact={redacted:?}; retry={retried:?}; cancel={cancelled:?}; paged shown={shown_paged}, normal={normal_paged}; room sends and receipt succeeded"
    );
    assert!(
        reacted.is_ok()
            && edited.is_ok()
            && redacted.is_ok()
            && retried.is_ok()
            && cancelled.is_ok_and(|answer| answer.cancelled)
            // Both variants use the room event cache. Only the displayed
            // variant needs to reach the start for this command to succeed.
            && shown_paged,
        "commands must act on the shown timeline"
    );
}

/// A thread's receipts use the visible replies in that variant. A focused
/// timeline has its own IDs, including when it is the only one cached.
#[tokio::test(flavor = "multi_thread")]
async fn timeline_commands_keep_thread_and_event_focus() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let receipt = Arc::new(std::sync::Mutex::new(None));
    let seen_receipt = receipt.clone();
    let proxy = Proxy::start(&homeserver, move |request| {
        if let Some((_, id)) = request.path.rsplit_once("/receipt/m.read/") {
            *seen_receipt.lock().unwrap() = Some((id.to_owned(), request.body.clone()));
        }
        Verdict::Forward
    })
    .await;
    let backend = start(&data_dir("timeline-focus-variants")).await;
    let mut ui = Ui::connect(&backend);
    let account = login(&mut ui, &proxy.url, &accounts[0]).await;
    let friend = login(&mut ui, &homeserver, &accounts[1]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&account),
            CreateRoomParams {
                request: json!({"name": "Focused variants", "preset": "public_chat"}),
            },
        )
        .await
        .room_id;
    ui.request::<p::RoomJoin>(
        Some(&friend),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&account), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let root_id = send_now(
        &mut ui,
        &friend,
        &room_id,
        "m.room.message",
        json!({"msgtype": "m.text", "body": "The thread root"}),
    )
    .await;
    let open = async |ui: &mut Ui, focus, show_hidden| {
        ui.subscribe::<p::Timeline>(
            Some(&account),
            TimelineParams {
                room_id: room_id.clone(),
                focus,
                show_hidden,
            },
        )
        .await
    };
    let thread = Focus::Thread {
        root_id: root_id.clone(),
    };
    let ordinary_thread = open(&mut ui, thread.clone(), false).await;
    let shown_thread = open(&mut ui, thread.clone(), true).await;
    let relation = json!({
        "rel_type": "m.thread", "event_id": root_id,
        "is_falling_back": true, "m.in_reply_to": { "event_id": root_id },
    });
    let reply_id = send_now(
        &mut ui,
        &friend,
        &room_id,
        "m.room.message",
        json!({"msgtype": "m.text", "body": "The first reply", "m.relates_to": relation}),
    )
    .await;
    let hidden_id = send_now(
        &mut ui, &friend, &room_id, "m.room.message",
        json!({"msgtype": "chat.dirac.test.hidden", "body": "A hidden reply", "m.relates_to": relation}),
    ).await;
    let row_id = async |ui: &mut Ui, stream, id: &str| {
        ui.wait(stream, "the event in the selected variant", |r| {
            r.list.iter().find(|row| row["eventId"] == id)?["id"]
                .as_str()
                .map(str::to_owned)
        })
        .await
    };
    row_id(&mut ui, ordinary_thread, &reply_id).await;
    row_id(&mut ui, shown_thread, &hidden_id).await;
    assert!(
        !ui.replica(ordinary_thread)
            .list
            .iter()
            .any(|row| row["eventId"] == hidden_id)
    );

    ui.request::<p::TimelineMarkRead>(
        Some(&account),
        MarkReadParams {
            room_id: room_id.clone(),
            focus: thread.clone(),
            show_hidden: true,
            private: false,
        },
    )
    .await;
    let (read, body) = receipt.lock().unwrap().take().expect("a thread receipt");
    // The path can percent-encode the '$' at the front of the event ID.
    assert!(read.ends_with(hidden_id.trim_start_matches('$')), "{read}");
    assert_eq!(body["thread_id"], root_id);

    ui.request::<p::TimelineSend>(
        Some(&account),
        SendParams {
            room_id: room_id.clone(),
            focus: thread,
            show_hidden: true,
            content: json!({"msgtype": "m.text", "body": "A thread reply"}),
            event_type: None,
            txn_id: None,
            reply_to: None,
        },
    )
    .await;
    let sent_id = ui
        .wait(shown_thread, "the sent reply in the thread", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "A thread reply")?
                .0["eventId"]
                .as_str()
                .map(str::to_owned)
        })
        .await;
    let raw = raw_get(
        &mut ui,
        &account,
        format!("/_matrix/client/v3/rooms/{room_id}/event/{sent_id}"),
    )
    .await;
    let relation = &raw["content"]["m.relates_to"];
    assert_eq!(relation["event_id"], root_id);
    assert_eq!(relation["m.in_reply_to"]["event_id"], hidden_id);

    let focus = Focus::Event {
        event_id: sent_id.clone(),
    };
    for show_hidden in [true, false] {
        let focused = open(&mut ui, focus.clone(), show_hidden).await;
        let item_id = row_id(&mut ui, focused, &sent_id).await;
        // React once with only the hidden variant open, then again with
        // both variants cached and the ordinary one on screen.
        let key = if show_hidden { "👍" } else { "🎉" };
        ui.request::<p::TimelineReact>(
            Some(&account),
            ReactParams {
                room_id: room_id.clone(),
                focus: focus.clone(),
                show_hidden,
                item_id,
                key: key.to_owned(),
                shortcode: None,
                join: None,
            },
        )
        .await;
        ui.wait(focused, "the focused timeline to show the reaction", |r| {
            let item = r.list.iter().find(|row| row["eventId"] == sent_id)?;
            item["reactions"]
                .as_array()?
                .iter()
                .any(|group| group["key"] == key)
                .then_some(())
        })
        .await;
        ui.unsubscribe(focused);
    }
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
    assert_eq!(summary["encryptionKnown"], true);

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
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": "first", "chat.dirac.test": { "kept": true } }),
                event_type: None,
                reply_to: None,
                txn_id: None,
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
    // Bob's room list shows the reason with the invite.
    ui.wait(bob_rooms, "Bob's invite", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| {
                room["membership"] == "invited"
                    && room["inviter"]["userId"] == alice.as_str()
                    && room["inviteReason"] == "please come"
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
                show_hidden: false,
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
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": "a reply" }),
            event_type: None,
            reply_to: Some(first_event_id.clone()),
            txn_id: None,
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
            show_hidden: false,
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
            show_hidden: false,
            item_id: reply_item_id.clone(),
            key: "mxc://example.org/party".to_owned(),
            shortcode: Some("party".to_owned()),
            join: None,
        },
    )
    .await;
    ui.request::<p::TimelineEdit>(
        Some(&alice),
        EditParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: first_item_id.clone(),
            content: json!({ "msgtype": "m.text", "body": "first, edited", "chat.dirac.test": { "kept": true } }),
            mentions: None,
            edit_id: None,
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

    // Bob sees what the custom emoji is called, and joins the reaction under
    // that name, as the reaction's button does.
    let bob_reply_item_id = ui
        .wait(
            bob_timeline,
            "the shortcode of the reaction at Bob's",
            |r| {
                r.list
                    .iter()
                    .find(|item| {
                        item["body"]["content"]["body"] == "a reply"
                            && item["reactions"][0]["shortcode"] == "party"
                    })
                    .and_then(|item| item["id"].as_str().map(ToOwned::to_owned))
            },
        )
        .await;
    // A reaction Bob picks counts for more than one he joins, even when the
    // join is newer.
    let bob_emoji = ui
        .subscribe::<p::RecentEmojiStream>(Some(&bob), Empty {})
        .await;
    let first_item_id = ui
        .wait(bob_timeline, "Alice's message at Bob's", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, body)| body.starts_with("first") && item["eventId"].is_string())
                .and_then(|(item, _)| item["id"].as_str().map(ToOwned::to_owned))
        })
        .await;
    ui.request::<p::TimelineReact>(
        Some(&bob),
        ReactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: first_item_id,
            key: "👀".to_owned(),
            shortcode: None,
            join: None,
        },
    )
    .await;
    ui.wait(bob_emoji, "Bob's picked reaction to be learned", |r| {
        (recent_keys(r, "reaction") == ["👀"]).then_some(())
    })
    .await;
    let join_params = ReactParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: bob_reply_item_id.clone(),
        key: "mxc://example.org/party".to_owned(),
        shortcode: Some("party".to_owned()),
        join: Some(true),
    };
    ui.request::<p::TimelineReact>(Some(&bob), join_params.clone())
        .await;
    let senders_of_party = |count: usize| {
        move |r: &support::Replica| {
            r.list
                .iter()
                .any(|item| {
                    item["body"]["content"]["body"] == "a reply"
                        && item["reactions"][0]["senders"]
                            .as_array()
                            .is_some_and(|senders| senders.len() == count)
                })
                .then_some(())
        }
    };
    ui.wait(
        alice_timeline,
        "Bob to join the reaction",
        senders_of_party(2),
    )
    .await;
    ui.wait(bob_emoji, "Bob's joined reaction to count for less", |r| {
        (recent_keys(r, "reaction") == ["👀", "mxc://example.org/party"]).then_some(())
    })
    .await;
    let history = ui
        .request::<p::RawRequest>(
            Some(&alice),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/messages"),
                query: Some(vec![
                    ("dir".to_owned(), "b".to_owned()),
                    ("limit".to_owned(), "30".to_owned()),
                ]),
                body: None,
            },
        )
        .await;
    let joined_reaction = history["chunk"]
        .as_array()
        .and_then(|events| {
            events
                .iter()
                .find(|event| event["type"] == "m.reaction" && event["sender"] == bob.as_str())
        })
        .unwrap_or_else(|| panic!("Bob's reaction is not in the history: {history}"));
    assert_eq!(
        joined_reaction["content"]["shortcode"], "party",
        "{joined_reaction}"
    );
    ui.request::<p::TimelineReact>(Some(&bob), join_params)
        .await;
    ui.wait(
        alice_timeline,
        "Bob to leave the reaction",
        senders_of_party(1),
    )
    .await;
    ui.wait(bob_emoji, "the reaction Bob left to stop counting", |r| {
        (recent_keys(r, "reaction") == ["👀"]).then_some(())
    })
    .await;

    // The same reaction again removes it.
    ui.request::<p::TimelineReact>(
        Some(&alice),
        ReactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: reply_item_id.clone(),
            key: "mxc://example.org/party".to_owned(),
            shortcode: Some("party".to_owned()),
            join: None,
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
            show_hidden: false,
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
    // What Bob's device learned is kept on it, with no other device around.
    let bob_emoji = ui
        .subscribe::<p::RecentEmojiStream>(Some(&bob), Empty {})
        .await;
    ui.wait(bob_emoji, "Bob's recent emoji after a restart", |r| {
        (recent_keys(r, "reaction") == ["👀"]).then_some(())
    })
    .await;

    hold_the_identity(&mut ui, &alice, &accounts[0].password).await;
    hold_the_identity(&mut ui, &bob, &accounts[1].password).await;
    an_unverified_device_verifies_a_user(&mut ui, &homeserver, &accounts[0], &alice, &bob).await;
    users_verify_each_other(&mut ui, &alice, &bob).await;
    a_spare_device_steps_aside(&mut ui, &homeserver, &accounts[1], &alice, &bob).await;

    // Removing an account logs it out and deletes what it stored.
    let bob_slot = ui.replica(accounts_sub).keyed[&bob]["slot"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(dir.join("stores").join(&bob_slot).exists());
    let before = ui.replica(accounts_sub).upserts.len();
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
    // On its way out the slot is never a blank login, which a login page
    // that opens meanwhile would take up and then lose.
    let blank = ui.replica(accounts_sub).upserts[before..]
        .iter()
        .find(|s| s["slot"] == bob_slot.as_str() && s["phase"] == "pending")
        .cloned();
    assert_eq!(blank, None, "the removed slot showed as a blank login");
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
    drop(backend);
    support::assert_closed(&dir, "both accounts shut down").await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Other tests log in to the same fresh accounts at the same moment, and
/// each new device may set up the account's identity: the last one wins. A
/// device that lost holds no part of the identity the homeserver has, and
/// cannot vouch for anyone. It takes the identity back as a user would, by
/// resetting it.
async fn hold_the_identity(ui: &mut Ui, user: &str, password: &str) {
    let session = ui.subscribe::<p::SessionStream>(Some(user), Empty {}).await;
    let verified = |r: &support::Replica| (r.value["verified"] == true).then_some(());
    let held = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ui.wait(session, "the device to hold the identity", verified),
    )
    .await
    .is_ok();
    if !held {
        eprintln!("{user} lost its identity to another device, and resets it");
        let key = answer_passwords::<p::CryptoResetIdentity>(
            ui,
            user,
            ResetIdentityParams {
                passphrase: None,
                ..Default::default()
            },
            &[password],
        )
        .await
        .expect("the reset with the password")
        .0;
        keep_key(ui, user, &key).await;
        ui.wait(
            session,
            "the device to hold the identity it reset",
            verified,
        )
        .await;
    }
    ui.unsubscribe(session);
}

/// Two users verify each other: one asks in a direct chat made for it, the
/// other joins it and accepts, both see the same emoji and say so, and each
/// account vouches for the other's identity after.
async fn users_verify_each_other(ui: &mut Ui, alice: &str, bob: &str) {
    let of = |user: &str| UserParams {
        user_id: user.to_owned(),
    };
    let before = ui
        .request::<p::UserVerificationOf>(Some(alice), of(bob))
        .await;
    assert!(before.has_identity && !before.verified, "{before:?}");
    // Each side follows whether it vouches for the other, as a profile does.
    let alice_vouches = ui
        .subscribe::<p::UserVerificationStream>(Some(alice), of(bob))
        .await;
    let bob_vouches = ui
        .subscribe::<p::UserVerificationStream>(Some(bob), of(alice))
        .await;
    let vouches = |verified: bool| {
        move |r: &support::Replica| {
            (r.value["hasIdentity"] == true && r.value["verified"] == verified).then_some(())
        }
    };
    ui.wait(
        alice_vouches,
        "Alice not to vouch for Bob yet",
        vouches(false),
    )
    .await;

    let alice_flow = ui
        .subscribe::<p::VerificationStream>(Some(alice), Empty {})
        .await;
    let bob_flow = ui
        .subscribe::<p::VerificationStream>(Some(bob), Empty {})
        .await;
    // A first request is where plaintext answers in Bob's name are tried:
    // Bob's device takes none of them. The SDK on Alice's side, as upstream,
    // takes a room event of a request from the user it asked by sender alone,
    // plaintext or not, so the made-up cancel may end the request there, and
    // nothing here counts on whether it does. Bob ends it, and the
    // verification itself goes on with a second request.
    let mut joined = false;
    let (flow_id, _room_id) = loop {
        ui.request::<p::VerificationRequestUser>(
            Some(alice),
            RequestUserVerificationParams {
                user_id: bob.to_owned(),
                can_scan: false,
                replaces: None,
            },
        )
        .await;
        let (flow_id, room_id) = ui
            .wait(alice_flow, "the request to be out", |r| {
                (r.value["phase"] == "requested"
                    && r.value["incoming"] == false
                    && r.value["otherUserId"] == bob)
                    .then(|| {
                        Some((
                            r.value["flowId"].as_str()?.to_owned(),
                            r.value["roomId"].as_str()?.to_owned(),
                        ))
                    })
                    .flatten()
            })
            .await;

        // The request waits in the direct chat Bob is invited to.
        if !joined {
            ui.request::<p::RoomJoin>(
                Some(bob),
                JoinParams {
                    id_or_alias: room_id.clone(),
                    via: vec![],
                },
            )
            .await;
        }
        ui.wait(bob_flow, "the request to reach Bob", |r| {
            (r.value["flowId"] == flow_id.as_str()
                && r.value["phase"] == "requested"
                && r.value["incoming"] == true
                && r.value["otherUserId"] == alice
                && r.value["roomId"] == room_id.as_str())
            .then_some(())
        })
        .await;
        if joined {
            break (flow_id, room_id);
        }
        joined = true;
        forged_answers_end_nothing(ui, bob, &room_id, &flow_id, bob_flow).await;
        let ended = |r: &support::Replica| {
            (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "cancelled").then_some(())
        };
        ui.request::<p::VerificationCancel>(
            Some(bob),
            CancelVerificationParams {
                flow_id: flow_id.clone(),
                mismatch: false,
            },
        )
        .await;
        ui.wait(bob_flow, "Bob to end the first request", ended)
            .await;
        ui.wait(alice_flow, "the first request to end for Alice", ended)
            .await;
    };
    let flow = || VerificationParams {
        flow_id: flow_id.clone(),
    };
    // The replies the SDK sends by itself in the room go out at once, not
    // after the next long poll of the encryption sync (30 seconds each).
    let accepted = std::time::Instant::now();
    ui.request::<p::VerificationAccept>(
        Some(bob),
        AcceptVerificationParams {
            flow_id: flow_id.clone(),
            can_scan: false,
        },
    )
    .await;
    let emojis =
        |r: &support::Replica| (r.value["phase"] == "compare").then(|| r.value["emojis"].clone());
    let on_alice = ui.wait(alice_flow, "emoji for Alice", emojis).await;
    let on_bob = ui.wait(bob_flow, "emoji for Bob", emojis).await;
    assert_eq!(on_alice.as_array().map(Vec::len), Some(7), "{on_alice}");
    assert_eq!(on_alice, on_bob);

    ui.request::<p::VerificationConfirm>(Some(alice), flow())
        .await;
    ui.request::<p::VerificationConfirm>(Some(bob), flow())
        .await;
    let done = |r: &support::Replica| (r.value["phase"] == "done").then_some(());
    ui.wait(alice_flow, "Alice to be done", done).await;
    ui.wait(bob_flow, "Bob to be done", done).await;
    let took = accepted.elapsed();
    eprintln!("users verified each other {took:?} after the accept");
    assert!(
        took < std::time::Duration::from_secs(20),
        "the verification took {took:?}"
    );

    // Each side signs the other's identity once it is done, and the stream
    // of each follows without being asked again.
    ui.wait(alice_vouches, "Alice to vouch for Bob", vouches(true))
        .await;
    ui.wait(bob_vouches, "Bob to vouch for Alice", vouches(true))
        .await;
    for (me, other) in [(alice, bob), (bob, alice)] {
        let after = ui
            .request::<p::UserVerificationOf>(Some(me), of(other))
            .await;
        assert!(
            after.has_identity && after.verified,
            "{me} does not vouch for {other}: {after:?}"
        );
    }
    ui.unsubscribe(alice_vouches);
    ui.unsubscribe(bob_vouches);
}

/// Alice asks Bob, who has a second device: that one answers, and the first
/// closes the request with a line that says so, sending nothing. A second
/// request from Alice then reaches both, and the first answers it.
async fn a_spare_device_steps_aside(
    ui: &mut Ui,
    homeserver: &str,
    account: &TestAccount,
    alice: &str,
    bob: &str,
) {
    let dir = data_dir("talk-second-bob");
    let backend = start(&dir).await;
    let mut other = Ui::connect(&backend);
    assert_eq!(login(&mut other, homeserver, account).await, bob);
    let session = other
        .subscribe::<p::SessionStream>(Some(bob), Empty {})
        .await;
    other
        .wait(session, "Bob's second device to load its rooms", |r| {
            (r.value["roomListLoaded"] == true).then_some(())
        })
        .await;
    let alice_flow = ui
        .subscribe::<p::VerificationStream>(Some(alice), Empty {})
        .await;
    let bob_flow = ui
        .subscribe::<p::VerificationStream>(Some(bob), Empty {})
        .await;
    let second_flow = other
        .subscribe::<p::VerificationStream>(Some(bob), Empty {})
        .await;

    // Alice's device may ask before it heard of Bob's new device, which then
    // cannot read the request: Alice asks again.
    let ask = async |ui: &mut Ui, other: &mut Ui, what: &str| loop {
        ui.request::<p::VerificationRequestUser>(
            Some(alice),
            RequestUserVerificationParams {
                user_id: bob.to_owned(),
                can_scan: false,
                replaces: None,
            },
        )
        .await;
        let flow_id = ui
            .wait(alice_flow, "Alice's request to be out", |r| {
                (r.value["phase"] == "requested"
                    && r.value["incoming"] == false
                    && r.value["otherUserId"] == bob)
                    .then(|| r.value["flowId"].as_str().map(str::to_owned))
                    .flatten()
            })
            .await;
        let shown = |r: &support::Replica| {
            (r.value["flowId"] == flow_id.as_str()
                && r.value["phase"] == "requested"
                && r.value["incoming"] == true)
                .then_some(())
        };
        ui.wait(bob_flow, what, shown).await;
        let reached = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            other.wait(second_flow, what, shown),
        )
        .await
        .is_ok();
        if reached {
            break flow_id;
        }
        eprintln!("Bob's second device did not get the request, Alice asks again");
        ui.request::<p::VerificationCancel>(
            Some(alice),
            CancelVerificationParams {
                flow_id,
                mismatch: false,
            },
        )
        .await;
    };

    // The second device answers: the first says so, and Alice's request goes
    // on with the second.
    let flow_id = ask(ui, &mut other, "the request to reach both of Bob's devices").await;
    other
        .request::<p::VerificationAccept>(
            Some(bob),
            AcceptVerificationParams {
                flow_id: flow_id.clone(),
                can_scan: false,
            },
        )
        .await;
    ui.wait(bob_flow, "the first device to step aside", |r| {
        (r.value["flowId"] == flow_id.as_str()
            && r.value["phase"] == "cancelled"
            && r.value["endedElsewhere"] == "answered")
            .then_some(())
    })
    .await;
    // The first device sent no cancel: the verification goes on with the
    // second, which shows the same emoji as Alice, and she ends it herself.
    let emojis = |flow_id: String| {
        move |r: &support::Replica| {
            (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "compare")
                .then(|| r.value["emojis"].clone())
        }
    };
    let on_alice = ui
        .wait(alice_flow, "emoji for Alice", emojis(flow_id.clone()))
        .await;
    let on_second = other
        .wait(
            second_flow,
            "emoji on Bob's second device",
            emojis(flow_id.clone()),
        )
        .await;
    assert_eq!(on_alice, on_second);
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < until {
        ui.pump(std::time::Duration::from_millis(500)).await;
    }
    let shown = &ui.replica(alice_flow).value;
    assert_eq!(shown["flowId"], flow_id.as_str(), "{shown}");
    assert_eq!(shown["phase"], "compare", "{shown}");
    ui.request::<p::VerificationCancel>(
        Some(alice),
        CancelVerificationParams {
            flow_id: flow_id.clone(),
            mismatch: false,
        },
    )
    .await;
    other
        .wait(second_flow, "the second device to be told", |r| {
            (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "cancelled").then_some(())
        })
        .await;

    // A second request reaches both, and the first device answers it this
    // time: the two compare emoji, and the second steps aside.
    let again = ask(ui, &mut other, "the second request to reach both devices").await;
    assert_ne!(again, flow_id);
    ui.request::<p::VerificationAccept>(
        Some(bob),
        AcceptVerificationParams {
            flow_id: again.clone(),
            can_scan: false,
        },
    )
    .await;
    other
        .wait(second_flow, "the second device to step aside", |r| {
            (r.value["flowId"] == again.as_str()
                && r.value["phase"] == "cancelled"
                && r.value["endedElsewhere"] == "answered")
                .then_some(())
        })
        .await;
    let on_alice = ui
        .wait(alice_flow, "emoji for Alice", emojis(again.clone()))
        .await;
    let on_bob = ui
        .wait(bob_flow, "emoji for Bob", emojis(again.clone()))
        .await;
    assert_eq!(on_alice, on_bob);
    let flow = || VerificationParams {
        flow_id: again.clone(),
    };
    ui.request::<p::VerificationConfirm>(Some(alice), flow())
        .await;
    ui.request::<p::VerificationConfirm>(Some(bob), flow())
        .await;
    let done = |r: &support::Replica| (r.value["phase"] == "done").then_some(());
    ui.wait(alice_flow, "Alice to be done", done).await;
    ui.wait(bob_flow, "Bob to be done", done).await;
    crossed_answers(
        ui,
        homeserver,
        account,
        (alice, alice_flow),
        (bob, bob_flow),
    )
    .await;

    ui.unsubscribe(alice_flow);
    ui.unsubscribe(bob_flow);
    drop(other);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Two of Bob's devices answer Alice's request, each before it read the
/// other's answer, and the answer sent first reaches Alice's device and
/// Bob's other one only later, its room key arriving late. Alice goes on
/// with the device whose answer she read: the other one's late events do not
/// end her verification, which she and that device finish, and the other
/// device ends its own without adding trust.
async fn crossed_answers(
    ui: &mut Ui,
    homeserver: &str,
    account: &TestAccount,
    (alice, alice_flow): (&str, u32),
    (bob, bob_flow): (&str, u32),
) {
    let gate = UploadGate::start(homeserver).await;
    let dir = data_dir("talk-third-bob");
    let backend = start(&dir).await;
    let mut late = Ui::connect(&backend);
    assert_eq!(login(&mut late, &gate.url, account).await, bob);
    let session = late
        .subscribe::<p::SessionStream>(Some(bob), Empty {})
        .await;
    late.wait(session, "Bob's late device to load its rooms", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let late_flow = late
        .subscribe::<p::VerificationStream>(Some(bob), Empty {})
        .await;
    let of = |user: &str| UserParams {
        user_id: user.to_owned(),
    };
    let before = late
        .request::<p::UserVerificationOf>(Some(bob), of(alice))
        .await;
    assert!(before.has_identity && !before.verified, "{before:?}");

    // Alice asks until the request reaches both of Bob's devices: hers may
    // ask before it heard of the new one.
    let flow_id = loop {
        let before = ui.replica(alice_flow).value["flowId"].clone();
        ui.request::<p::VerificationRequestUser>(
            Some(alice),
            RequestUserVerificationParams {
                user_id: bob.to_owned(),
                can_scan: false,
                replaces: None,
            },
        )
        .await;
        let flow_id = ui
            .wait(alice_flow, "Alice's crossed request to be out", |r| {
                (r.value["phase"] == "requested"
                    && r.value["incoming"] == false
                    && r.value["flowId"] != before)
                    .then(|| r.value["flowId"].as_str().map(str::to_owned))
                    .flatten()
            })
            .await;
        let shown = |r: &support::Replica| {
            (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "requested").then_some(())
        };
        ui.wait(bob_flow, "the crossed request on Bob's first device", shown)
            .await;
        let reached = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            late.wait(late_flow, "the crossed request on the late device", shown),
        )
        .await
        .is_ok();
        if reached {
            break flow_id;
        }
        eprintln!("Bob's late device did not get the request, Alice asks again");
        ui.request::<p::VerificationCancel>(
            Some(alice),
            CancelVerificationParams {
                flow_id,
                mismatch: false,
            },
        )
        .await;
    };
    let accept = || AcceptVerificationParams {
        flow_id: flow_id.clone(),
        can_scan: false,
    };

    // The late device answers first, its room key kept from everyone; Bob's
    // first device answers before it can read that answer. Alice reads only
    // the first device's, and compares emoji with it. The late device, which
    // takes her start for itself, shows emoji of its own.
    gate.keep_keys();
    late.request::<p::VerificationAccept>(Some(bob), accept())
        .await;
    ui.request::<p::VerificationAccept>(Some(bob), accept())
        .await;
    let compare = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "compare")
            .then(|| r.value["emojis"].clone())
    };
    let on_alice = ui
        .wait(alice_flow, "Alice to compare with one device", compare)
        .await;
    let on_bob = ui
        .wait(bob_flow, "Bob's first device to compare", compare)
        .await;
    assert_eq!(on_alice, on_bob);
    late.wait(late_flow, "the late device to compare", compare)
        .await;
    let late_device = late.replica(session).value["deviceId"].clone();
    assert!(late_device.is_string());
    let partner = ui.replica(alice_flow).value["otherDeviceId"].clone();
    assert_ne!(
        partner, late_device,
        "Alice took the answer she could not read"
    );

    // On the late device Bob says that the emoji match, as one who did not
    // look would, and Alice says so too. Then Alice reads what the late
    // device sent: its answer, its key, its MAC and its cancel. None of them
    // ends her verification with the first device, which finishes it.
    let flow = || VerificationParams {
        flow_id: flow_id.clone(),
    };
    let _ = late
        .try_request::<p::VerificationConfirm>(Some(bob), flow())
        .await;
    ui.request::<p::VerificationConfirm>(Some(alice), flow())
        .await;
    assert!(gate.pass_keys(homeserver).await > 0, "no room key was kept");
    let not_done = |what: &str, r: &support::Replica| {
        assert_ne!(r.value["phase"], "done", "{what} finished: {}", r.value);
    };
    for _ in 0..6 {
        ui.pump(std::time::Duration::from_millis(500)).await;
        late.pump(std::time::Duration::from_millis(500)).await;
        not_done("the late device", late.replica(late_flow));
        let shown = &ui.replica(alice_flow).value;
        assert!(
            shown["flowId"] == flow_id.as_str()
                && (shown["phase"] == "compare" || shown["phase"] == "confirmed"),
            "the late device ended Alice's verification: {shown}"
        );
    }
    ui.request::<p::VerificationConfirm>(Some(bob), flow())
        .await;
    let done = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "done").then_some(())
    };
    ui.wait(alice_flow, "Alice to finish with the first device", done)
        .await;
    ui.wait(bob_flow, "Bob's first device to finish", done)
        .await;
    assert_eq!(ui.replica(alice_flow).value["otherDeviceId"], partner);
    late.wait(late_flow, "the late device to end its verification", |r| {
        let value = &r.value;
        assert_ne!(value["phase"], "done", "the late device finished: {value}");
        (value["flowId"] == flow_id.as_str() && value["phase"] == "cancelled").then_some(())
    })
    .await;
    // The late device added no trust.
    let after = late
        .request::<p::UserVerificationOf>(Some(bob), of(alice))
        .await;
    assert!(
        !after.verified,
        "the late device vouches for Alice: {after:?}"
    );

    late.request::<p::AuthLogout>(Some(bob), Empty {}).await;
    drop(late);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Plaintext events in Bob's name in the encrypted direct chat, as if
/// another of his devices took up, canceled or finished the request, which
/// the homeserver could make up: they end nothing, and the request still
/// waits for Bob's answer.
async fn forged_answers_end_nothing(
    ui: &mut Ui,
    bob: &str,
    room_id: &str,
    flow_id: &str,
    bob_flow: u32,
) {
    let relates = json!({ "rel_type": "m.reference", "event_id": flow_id });
    let forged = [
        (
            "m.key.verification.ready",
            json!({
                "from_device": "FORGEDDEVICE",
                "methods": ["m.sas.v1"],
                "m.relates_to": relates,
            }),
        ),
        (
            "m.key.verification.cancel",
            json!({ "code": "m.user", "reason": "forged", "m.relates_to": relates }),
        ),
        (
            "m.key.verification.done",
            json!({ "m.relates_to": relates }),
        ),
        (
            "m.room.message",
            json!({ "msgtype": "m.text", "body": "after the forged answers" }),
        ),
    ];
    for (index, (kind, content)) in forged.into_iter().enumerate() {
        ui.request::<p::RawRequest>(
            Some(bob),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/send/{kind}/test-raw-forged{index}"
                ),
                query: None,
                body: Some(content),
            },
        )
        .await;
    }
    // Once the message after them shows, the sync took them in.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(bob), live_timeline(room_id))
        .await;
    ui.wait(timeline, "the message after the forged answers", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "after the forged answers")
            .then_some(())
    })
    .await;
    ui.unsubscribe(timeline);
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while std::time::Instant::now() < until {
        ui.pump(std::time::Duration::from_millis(500)).await;
    }
    let shown = &ui.replica(bob_flow).value;
    assert_eq!(shown["flowId"], flow_id, "{shown}");
    assert_eq!(shown["phase"], "requested", "{shown}");
}

/// A new device of Alice's, not verified itself, verifies Bob, whom Alice's
/// account does not vouch for yet. Bob's device is verified, but the device
/// does not hold the account's key for vouching for other users: the dialog
/// says so, and not that Bob is verified.
async fn an_unverified_device_verifies_a_user(
    ui: &mut Ui,
    homeserver: &str,
    account: &TestAccount,
    alice: &str,
    bob: &str,
) {
    let dir = data_dir("talk-unverified");
    let backend = start(&dir).await;
    let mut other = Ui::connect(&backend);
    assert_eq!(login(&mut other, homeserver, account).await, alice);
    let session = other
        .subscribe::<p::SessionStream>(Some(alice), Empty {})
        .await;
    other
        .wait(session, "the new device, unverified", |r| {
            (r.value["verified"] == false && r.value["roomListLoaded"] == true).then_some(())
        })
        .await;

    let alice_flow = other
        .subscribe::<p::VerificationStream>(Some(alice), Empty {})
        .await;
    let bob_flow = ui
        .subscribe::<p::VerificationStream>(Some(bob), Empty {})
        .await;
    other
        .request::<p::VerificationRequestUser>(
            Some(alice),
            RequestUserVerificationParams {
                user_id: bob.to_owned(),
                can_scan: false,
                replaces: None,
            },
        )
        .await;
    let (flow_id, room_id) = other
        .wait(alice_flow, "the request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["otherUserId"] == bob)
                .then(|| {
                    Some((
                        r.value["flowId"].as_str()?.to_owned(),
                        r.value["roomId"].as_str()?.to_owned(),
                    ))
                })
                .flatten()
        })
        .await;
    // Bob joins the direct chat from its invite, as a user does.
    let bob_rooms = ui.subscribe::<p::Rooms>(Some(bob), Empty {}).await;
    ui.wait(bob_rooms, "the new device's invite to reach Bob", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["membership"] == "invited")
            .map(|_| ())
    })
    .await;
    ui.unsubscribe(bob_rooms);
    ui.request::<p::RoomJoin>(
        Some(bob),
        JoinParams {
            id_or_alias: room_id,
            via: vec![],
        },
    )
    .await;
    ui.wait(bob_flow, "the new device's request to reach Bob", |r| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "requested").then_some(())
    })
    .await;
    ui.request::<p::VerificationAccept>(
        Some(bob),
        AcceptVerificationParams {
            flow_id: flow_id.clone(),
            can_scan: false,
        },
    )
    .await;
    let emojis =
        |r: &support::Replica| (r.value["phase"] == "compare").then(|| r.value["emojis"].clone());
    let on_alice = other.wait(alice_flow, "emoji for Alice", emojis).await;
    let on_bob = ui.wait(bob_flow, "emoji for Bob", emojis).await;
    assert_eq!(on_alice, on_bob);
    let flow = || VerificationParams {
        flow_id: flow_id.clone(),
    };
    other
        .request::<p::VerificationConfirm>(Some(alice), flow())
        .await;
    ui.request::<p::VerificationConfirm>(Some(bob), flow())
        .await;

    let ended = other
        .wait(alice_flow, "the verification to end", |r| {
            matches!(r.value["phase"].as_str(), Some("done" | "deviceOnly"))
                .then(|| r.value.clone())
        })
        .await;
    assert_eq!(ended["phase"], "deviceOnly", "{ended}");
    assert_eq!(ended["deviceOnly"], "noUserSigningKey", "{ended}");
    // Emoji verify Bob's device along with his identity.
    assert_eq!(ended["deviceVerified"], true, "{ended}");
    // Bob's side ends too, vouching for Alice's identity if the new device
    // named it.
    ui.wait(bob_flow, "Bob's side to end", |r| {
        matches!(r.value["phase"].as_str(), Some("done" | "deviceOnly")).then_some(())
    })
    .await;
    ui.unsubscribe(bob_flow);
    drop(other);
    backend.shutdown().await;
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
    // Asked to, the backend says how far the upload got.
    host.put_file("picture", b"not really a picture".to_vec());
    let upload = UploadParams {
        file: FileRef {
            id: "picture".to_owned(),
        },
        mime_type: "image/png".to_owned(),
        progress: Some("avatar".to_owned()),
    };
    let uploaded = ui
        .request::<p::MediaUpload>(Some(&carol), upload.clone())
        .await;
    assert!(uploaded.url.starts_with("mxc://"), "{}", uploaded.url);
    let size = b"not really a picture".len() as u64;
    ui.until("the upload's progress", |ui| {
        ui.events
            .iter()
            .any(|(account, kind, data)| {
                account.as_deref() == Some(carol.as_str())
                    && kind == "uploadProgress"
                    && data["progress"] == "avatar"
                    && data["current"] == size
                    && data["total"] == size
            })
            .then_some(())
    })
    .await;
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
                progress: None,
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
                progress: None,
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
                progress: None,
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
            main_only: false,
            keep_marked_unread: false,
        },
    )
    .await;

    // A file saved to disk comes a part at a time, decrypted, straight from
    // the homeserver, and only once its hash matched. This comes last: the
    // unread test uses the same account, and a profile change that comes
    // later writes into its rooms while it counts.
    let large: Vec<u8> = (0..3 * 1024 * 1024 + 17)
        .map(|i: u32| (i % 251) as u8)
        .collect();
    let mut reader = std::io::Cursor::new(large.clone());
    let mut encryptor = matrix_sdk_base::crypto::AttachmentEncryptor::new(&mut reader);
    let mut ciphertext = Vec::new();
    std::io::Read::read_to_end(&mut encryptor, &mut ciphertext).unwrap();
    let info = encryptor.finish();
    host.put_file("large", ciphertext.clone());
    let sealed = ui
        .request::<p::MediaUpload>(
            Some(&carol),
            UploadParams {
                file: FileRef {
                    id: "large".to_owned(),
                },
                mime_type: "application/octet-stream".to_owned(),
                progress: None,
            },
        )
        .await;
    let mut file = serde_json::to_value(&info).unwrap();
    file["url"] = sealed.url.clone().into();
    let source = MediaSource::Encrypted(Box::new(serde_json::from_value(file.clone()).unwrap()));
    let mut streamed = backend
        .download(&carol, &source, Some(large.len() as u64))
        .await
        .expect("a download starts");
    // Tuwunel and Continuwuity stream media without stating its length.
    assert!(
        streamed.total().is_none_or(|n| n == large.len() as u64),
        "{:?}",
        streamed.total()
    );
    let (mut saved, mut parts) = (Vec::new(), 0);
    while let Some(part) = streamed.next_part().await.expect("a part") {
        assert!(!part.is_empty());
        saved.extend_from_slice(&part);
        parts += 1;
    }
    assert!(saved == large, "the download is the file");
    assert!(parts > 1, "the file came in parts");
    // The same file under another hash is refused at its end.
    let mut tampered = file.clone();
    tampered["hashes"]["sha256"] = "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU".into();
    let source = MediaSource::Encrypted(Box::new(serde_json::from_value(tampered).unwrap()));
    let mut streamed = backend.download(&carol, &source, None).await.unwrap();
    let mut failed = None;
    loop {
        match streamed.next_part().await {
            Ok(Some(_)) => {}
            Ok(None) => break,
            Err(error) => {
                failed = Some(error);
                break;
            }
        }
    }
    assert!(failed.is_some(), "a file that does not match its hash");
    // The size an event gives is the sending client's word and often wrong:
    // a file of another size downloads all the same.
    let source = MediaSource::Encrypted(Box::new(serde_json::from_value(file.clone()).unwrap()));
    let mut streamed = backend
        .download(&carol, &source, Some(large.len() as u64 - 1))
        .await
        .expect("a download starts");
    let mut saved = Vec::new();
    while let Some(part) = streamed.next_part().await.expect("a part") {
        saved.extend_from_slice(&part);
    }
    assert!(saved == large, "a file of another size than its event says");
    // Nothing comes from the media cache, which knows a file by its address
    // alone: the plain file at the encrypted one's address is the ciphertext
    // the homeserver has, not the plaintext the cache holds for it.
    let shown = backend
        .media_content(
            &carol,
            &MediaRequestParameters {
                source: source.clone(),
                format: MediaFormat::File,
            },
        )
        .await
        .expect("the file shown, and cached");
    assert!(shown == large);
    let mut streamed = backend
        .download(
            &carol,
            &MediaSource::Plain(sealed.url.as_str().into()),
            None,
        )
        .await
        .unwrap();
    let mut raw = Vec::new();
    while let Some(part) = streamed.next_part().await.unwrap() {
        raw.extend_from_slice(&part);
    }
    assert!(raw == ciphertext, "the homeserver's bytes");
    // A plain file, from the homeserver or the media cache.
    let mut streamed = backend
        .download(&carol, &MediaSource::Plain(notes.url.as_str().into()), None)
        .await
        .unwrap();
    let mut saved = Vec::new();
    while let Some(part) = streamed.next_part().await.unwrap() {
        saved.extend_from_slice(&part);
    }
    assert_eq!(saved, b"notes as they were sent");
    let gone = backend
        .download(&carol, &missing.source, None)
        .await
        .err()
        .expect("media that was never uploaded");
    assert!(
        gone.matrix
            .as_ref()
            .is_some_and(|m| (400..500).contains(&m.status)),
        "{gone:?}"
    );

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
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": "dear diary" }),
            event_type: None,
            reply_to: None,
            txn_id: None,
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
                show_hidden: false,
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

/// The keys of the emoji a `recentEmoji` replica lists, as reactions or in
/// messages.
fn recent_keys(r: &support::Replica, list: &str) -> Vec<String> {
    r.value[list]
        .as_array()
        .map(|uses| {
            uses.iter()
                .filter_map(|u| u["key"].as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

/// The emoji an account uses most are learned from what one device sends,
/// and reach another device that holds the backup key, which can take a
/// reaction back for both.
async fn emoji_follow_the_account(first: &mut Ui, second: &mut Ui, account: &str) {
    // A room of its own, so that what is sent here stays out of the diary.
    let room_id = &diary(first, account).await;
    let mine = first
        .subscribe::<p::RecentEmojiStream>(Some(account), Empty {})
        .await;
    let theirs = second
        .subscribe::<p::RecentEmojiStream>(Some(account), Empty {})
        .await;
    let timeline = first
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    first
        .request::<p::TimelineSend>(
            Some(account),
            SendParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({
                    "msgtype": "m.text",
                    "body": "🎉 party 🚫",
                    "format": "org.matrix.custom.html",
                    "formatted_body": "🎉 party <code>🚫</code>",
                }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
    let item_id = first
        .wait(timeline, "the party to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, body)| *body == "🎉 party 🚫" && item["eventId"].is_string())
                .and_then(|(item, _)| item["id"].as_str().map(ToOwned::to_owned))
        })
        .await;
    first
        .request::<p::TimelineReact>(
            Some(account),
            ReactParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                key: "👍".to_owned(),
                shortcode: None,
                join: None,
            },
        )
        .await;
    let learned = |r: &support::Replica| {
        let reaction = recent_keys(r, "reaction");
        let message = recent_keys(r, "message");
        (reaction.first().map(String::as_str) == Some("👍")
            && message.first().map(String::as_str) == Some("🎉")
            && !message.iter().any(|key| key == "🚫"))
        .then_some(())
    };
    first.wait(mine, "the emoji to be learned", learned).await;
    second
        .wait(theirs, "the emoji to reach the other device", learned)
        .await;

    // The other device takes the reaction back.
    let timeline = second
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    let item_id = second
        .wait(timeline, "the party with its reaction", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, body)| {
                    *body == "🎉 party 🚫"
                        && item["reactions"]
                            .as_array()
                            .is_some_and(|groups| groups.iter().any(|g| g["key"] == "👍"))
                })
                .and_then(|(item, _)| item["id"].as_str().map(ToOwned::to_owned))
        })
        .await;
    second
        .request::<p::TimelineReact>(
            Some(account),
            ReactParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                item_id,
                key: "👍".to_owned(),
                shortcode: None,
                join: None,
            },
        )
        .await;
    let withdrawn = |r: &support::Replica| {
        (!recent_keys(r, "reaction").iter().any(|key| key == "👍")
            && recent_keys(r, "message").first().map(String::as_str) == Some("🎉"))
        .then_some(())
    };
    second
        .wait(theirs, "the reaction to be taken back", withdrawn)
        .await;
    first
        .wait(
            mine,
            "the reaction to be taken back on the first device",
            withdrawn,
        )
        .await;

    // A message deleted no longer counts.
    first
        .request::<p::TimelineSend>(
            Some(account),
            SendParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": "🦄 a unicorn" }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
    let timeline = first
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    let unicorn = first
        .wait(timeline, "the unicorn to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, body)| *body == "🦄 a unicorn" && item["eventId"].is_string())
                .and_then(|(item, _)| item["id"].as_str().map(ToOwned::to_owned))
        })
        .await;
    let has_unicorn =
        |r: &support::Replica| recent_keys(r, "message").iter().any(|key| key == "🦄");
    first
        .wait(mine, "the unicorn to be learned", |r| {
            has_unicorn(r).then_some(())
        })
        .await;
    // Known on the other device too, so that it is the deletion it waits for.
    second
        .wait(theirs, "the unicorn to reach the other device", |r| {
            has_unicorn(r).then_some(())
        })
        .await;
    first
        .request::<p::TimelineRedact>(
            Some(account),
            RedactParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: unicorn,
                reason: None,
            },
        )
        .await;
    first
        .wait(mine, "the deleted unicorn to stop counting", |r| {
            (!has_unicorn(r)).then_some(())
        })
        .await;
    second
        .wait(theirs, "the deleted unicorn to stop counting there", |r| {
            (!has_unicorn(r) && !recent_keys(r, "message").is_empty()).then_some(())
        })
        .await;

    // The homeserver holds a journal of each device, under its own type,
    // and cannot read them.
    let devices = first
        .request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/devices".to_owned(),
                query: None,
                body: None,
            },
        )
        .await;
    let device_ids: Vec<String> = devices["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|d| d["device_id"].as_str().map(ToOwned::to_owned))
        .collect();
    assert!(device_ids.len() >= 2, "{devices}");
    async fn journal(ui: &mut Ui, account: &str, device: &str) -> Option<Value> {
        ui.try_request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!(
                    "/_matrix/client/v3/user/{account}/account_data/chat.dirac.emoji_usage.device.{device}"
                ),
                query: None,
                body: None,
            },
        )
        .await
        .ok()
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    let journals = loop {
        let mut journals = Vec::new();
        for device in &device_ids {
            if let Some(journal) = journal(first, account, device).await {
                journals.push(journal);
            }
        }
        if journals.len() == 2 && journals.iter().all(|j| j["data"]["ciphertext"].is_string()) {
            break journals;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the two devices never wrote a journal each: {journals:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    };
    for journal in journals {
        let text = journal.to_string();
        // Event IDs start with `$`, which base64 never has.
        for plain in ["🎉", "👍", "🦄", "$"]
            .into_iter()
            .chain(device_ids.iter().map(String::as_str))
        {
            assert!(!text.contains(plain), "{plain} in the journal: {text}");
        }
    }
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
    stored_index_choice(&mut first, &erin, true).await;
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
    // Through a gate, which refuses to save a backup key further on.
    let gate = UploadGate::start(&homeserver).await;
    let erin_again = login(&mut second, &gate.url, account).await;
    stored_index_choice(&mut second, &erin_again, true).await;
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
        .request::<p::CryptoRecover>(
            Some(&erin),
            RecoverParams {
                key: recovery_key.clone(),
            },
        )
        .await;
    second
        .wait(session, "the second device to be verified", |r| {
            ready(r, "enabled", true)
        })
        .await;

    read_diary(&mut second, &erin, &room_id).await;
    emoji_follow_the_account(&mut first, &mut second, &erin).await;
    recovery_and_backup_are_managed(&mut second, &gate, &erin, session, &room_id, &recovery_key)
        .await;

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

    // What a sync brings for an encrypted room goes into each device's
    // search index, decrypted.
    second
        .request::<p::TimelineSend>(
            Some(&erin),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": "second entry" }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
    let entry = |terms: &str| p::search::SearchFilter {
        rooms: vec![room_id.to_string()],
        terms: terms.to_owned(),
        ..Default::default()
    };
    search_until(
        &mut first,
        &erin,
        entry("entry"),
        &["second entry"],
        "the entry, first",
    )
    .await;
    search_until(
        &mut second,
        &erin,
        entry("entry"),
        &["second entry"],
        "the entry, second",
    )
    .await;
    // The second device has what it wrote, but not the diary's message: that
    // was sent before the device existed, and is the room's history, which
    // the index takes in for a room picked for it.
    search_until(&mut second, &erin, entry("diary"), &[], "no diary yet").await;
    second
        .request::<p::SearchPickRoom>(
            Some(&erin),
            p::search::PickRoomParams {
                room_id: room_id.to_string(),
                picked: true,
            },
        )
        .await;
    // Picked, the room's history comes in decrypted, with the keys from the
    // backup.
    let diary = search_until(
        &mut second,
        &erin,
        entry("diary"),
        &["dear diary"],
        "the diary from the history",
    )
    .await;
    assert_eq!(diary[0]["type"], "m.room.message");
    assert!(diary[0]["event_id"].is_string() && diary[0]["sender"] == erin.as_str());

    // The account's devices are listed: this one and the other, both
    // vouched for by the account now.
    let devices = second.subscribe::<p::Devices>(Some(&erin), Empty {}).await;
    let (this_device, other_device) = second
        .wait(devices, "both devices, verified", |r| {
            let rows = r.value["devices"].as_array()?;
            if rows.len() != 2 || !rows.iter().all(|d| d["verified"] == true) {
                return None;
            }
            let id_of = |current: bool| {
                rows.iter()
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
            r.value["devices"]
                .as_array()?
                .iter()
                .any(|d| {
                    d["deviceId"] == this_device.as_str() && d["displayName"] == "Spare laptop"
                })
                .then_some(())
        })
        .await;

    // The other device is signed out. A homeserver that asks who is there
    // asks the user, through the UI: a user who gives up changes nothing, a
    // wrong password is asked for again with the homeserver's complaint,
    // and the right one signs the device out.
    let sign_out = || DeleteDevicesParams {
        device_ids: vec![other_device.clone()],
    };
    let mut asked = Vec::new();
    let gave_up = second
        .try_request_answering::<p::DevicesDelete>(Some(&erin), sign_out(), |_, data| {
            asked.push(data.clone());
            Value::Null
        })
        .await;
    if let Err(gave_up) = gave_up {
        assert_eq!(gave_up.code, ErrorCode::Cancelled, "{gave_up:?}");
        assert_password_asked(&asked);
        let (_, asked) = answer_passwords::<p::DevicesDelete>(
            &mut second,
            &erin,
            sign_out(),
            &["not it", &account.password],
        )
        .await
        .expect("the devices are signed out");
        assert_password_asked_again(&asked);
    }
    second
        .wait(devices, "one device left", |r| {
            let rows = r.value["devices"].as_array()?;
            (rows.len() == 1 && rows[0]["deviceId"] == this_device.as_str()).then_some(())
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

/// Taken by every test that uses the sixteenth account: the profile tests
/// change its profile, and do nothing with encryption, but a device of them
/// that starts while the account has no key backup makes one of its own.
static SIXTEENTH_ACCOUNT: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Each version of the key backup is restored once, by itself, as soon as a
/// device can use it. A device whose keys are only in the backup reads the
/// old messages without fetching their keys one by one; a restore cut short
/// by a restart is done again; one of a version replaced meanwhile goes on
/// with the new version; a version restored is not restored again.
#[tokio::test(flavor = "multi_thread")]
async fn each_key_backup_is_restored_once_by_itself() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = accounts
        .get(15)
        .expect("this test needs a sixteenth account");
    let _turn = SIXTEENTH_ACCOUNT.lock().await;

    // The first device holds the identity and recovery and writes in an
    // encrypted room; then it stops, so that no device can hand the room's
    // key over: it is only in the backup.
    let first_dir = data_dir("restore-first");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let me = login(&mut first, &homeserver, account).await;
    let recovery_key = hold_recovery(&mut first, &me, &account.password).await;
    let room_id = diary(&mut first, &me).await;
    every_key_backed_up(&mut first, &me).await;
    drop(first);
    first_backend.shutdown().await;
    drop(first_backend);

    // A second device, through a gate that gives no room key of a single
    // room or message from the backup, opens recovery. The restore starts by
    // itself, and shows as one asked for does.
    let gate = UploadGate::start(&homeserver).await;
    gate.refuse_single_keys(true);
    gate.hold_whole_backup(true);
    gate.hold_backup_secret(true);
    let second_dir = data_dir("restore-second");
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    assert_eq!(login(&mut second, &gate.url, account).await, me);
    let backup = second
        .subscribe::<p::KeyBackupStream>(Some(&me), Empty {})
        .await;
    let session = second
        .subscribe::<p::SessionStream>(Some(&me), Empty {})
        .await;
    let recover = second.start::<p::CryptoRecover>(
        Some(&me),
        RecoverParams {
            key: recovery_key.clone(),
        },
    );
    second
        .wait(
            session,
            "the device to verify while the backup secret is held",
            |r| (r.value["verified"] == true && r.value["recovery"] == "incomplete").then_some(()),
        )
        .await;
    assert!(gate.whole_backup_asked().is_empty());
    gate.hold_backup_secret(false);
    second
        .answer::<p::CryptoRecover>(recover)
        .await
        .expect("recovery finishes after the backup secret arrives");
    let version = gate.wait_whole_backup_asked(1).await[0].clone();
    assert!(!version.is_empty(), "the restore names its version");
    second
        .wait(backup, "the restore to show", |r| {
            r.value["restore"].is_object().then_some(())
        })
        .await;

    // The app stops in the middle of it and starts again: the restore is
    // done again. Restore Backup, asked for while it runs, joins it rather
    // than fetching the backup once more.
    drop(second);
    second_backend.shutdown().await;
    drop(second_backend);
    let (second_backend, mut second) = restart(&second_dir, &me).await;
    let asked = gate.wait_whole_backup_asked(2).await;
    assert_eq!(asked, [version.clone(), version.clone()]);
    let asked_for = second.start::<p::CryptoRestoreBackup>(Some(&me), Empty {});
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    gate.hold_whole_backup(false);
    let joined = second
        .answer::<p::CryptoRestoreBackup>(asked_for)
        .await
        .expect("the restore asked for");
    assert!(joined.imported >= 1, "{joined:?}");
    assert_eq!(gate.whole_backup_asked().len(), 2, "fetched once more");
    // To the end, and the old message can be read.
    restore_over(&mut second, &me).await;
    read_diary(&mut second, &me, &room_id).await;

    // Restored, the version is not restored again, after a restart either.
    drop(second);
    second_backend.shutdown().await;
    drop(second_backend);
    let (second_backend, mut second) = restart(&second_dir, &me).await;
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    assert_eq!(gate.whole_backup_asked().len(), 2, "restored again");

    // The backup is replaced by a new one, which is restored in turn; that
    // one is replaced while its keys are on their way, and the restore goes
    // on with the newest.
    gate.hold_whole_backup(true);
    replace_backup(&mut second, &me, &recovery_key).await;
    let replaced = gate.wait_whole_backup_asked(3).await[2].clone();
    assert_ne!(replaced, version);
    replace_backup(&mut second, &me, &recovery_key).await;
    gate.hold_whole_backup(false);
    let newest = gate.wait_whole_backup_asked(4).await[3].clone();
    assert_ne!(newest, replaced);
    assert_eq!(
        backup_and_recovery(&mut second, &me).await.0,
        json!(newest),
        "the newest backup is the homeserver's"
    );
    restore_over(&mut second, &me).await;

    // Neither is restored again after a restart.
    drop(second);
    second_backend.shutdown().await;
    drop(second_backend);
    let (second_backend, second) = restart(&second_dir, &me).await;
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    assert_eq!(gate.whole_backup_asked().len(), 4, "restored again");

    drop(second);
    second_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// The crypto store can take a replacement identity before the SDK's
/// recovery check returns from secret storage. That wait must never keep
/// the session showing the signature of the previous identity.
#[tokio::test(flavor = "multi_thread")]
async fn a_replacement_identity_invalidates_the_session_before_recovery_answers() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let default_key = Hold::new("recovery after the replacement keys query");
    let original_master = Arc::new(std::sync::Mutex::new(None::<Value>));
    let replacement = Arc::new(std::sync::Mutex::new(None));
    let gate = Proxy::start(&homeserver, {
        let default_key = default_key.clone();
        let original_master = original_master.clone();
        let replacement = replacement.clone();
        move |request| match (request.method, request.path) {
            ("POST", "/_matrix/client/v3/keys/query") => {
                let original_master = original_master.clone();
                let replacement = replacement.clone();
                Verdict::Edit(Box::new(move |status, body| {
                    let original = original_master.lock().unwrap();
                    if let Some(original) = &*original
                        && let Some(masters) = body["master_keys"].as_object()
                        && let Some(master) = masters.values().find_map(|master| {
                            (master["user_id"] == original["user_id"]
                                && master["keys"].is_object()
                                && master["keys"] != original["keys"])
                                .then_some(&master["keys"])
                        })
                    {
                        let mut replacement = replacement.lock().unwrap();
                        if replacement.is_none() {
                            *replacement = Some(master.clone());
                        }
                    }
                    (status, body)
                }))
            }
            ("GET", path)
                if path.ends_with("/account_data/m.secret_storage.default_key")
                    && replacement.lock().unwrap().is_some() =>
            {
                let default_key = default_key.clone();
                Verdict::Wait(Box::pin(async move {
                    default_key.held(Value::Null).await;
                    Verdict::Forward
                }))
            }
            _ => Verdict::Forward,
        }
    })
    .await;

    let first_dir = data_dir("replaced-identity-first");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let me = login(&mut first, &gate.url, account).await;
    hold_recovery(&mut first, &me, &account.password).await;
    diary(&mut first, &me).await;
    let session = first
        .subscribe::<p::SessionStream>(Some(&me), Empty {})
        .await;
    first
        .wait(session, "the current device to be verified", |r| {
            (r.value["verified"] == true).then_some(())
        })
        .await;

    let other_dir = data_dir("replaced-identity-other");
    let other_backend = start(&other_dir).await;
    let mut other = Ui::connect(&other_backend);
    assert_eq!(login(&mut other, &homeserver, account).await, me);
    let original_keys = master_key(&mut other, &me).await;
    assert!(original_keys.is_object());
    *original_master.lock().unwrap() = Some(json!({ "user_id": me, "keys": original_keys }));
    hold_recovery(&mut other, &me, &account.password).await;
    assert_eq!(
        default_key.caught().await,
        Value::Null,
        "the request is blocked"
    );
    let new_master = master_key(&mut other, &me).await;
    assert_ne!(new_master, original_keys);
    assert_eq!(replacement.lock().unwrap().as_ref(), Some(&new_master));
    first
        .wait(
            session,
            "the old signature to stop counting while recovery is held",
            |r| {
                (r.value["verified"] == false
                    && r.value["identityReplaced"] == true
                    && r.value["identityDamaged"] == false)
                    .then_some(())
            },
        )
        .await;
    default_key.release();

    drop(first);
    drop(other);
    first_backend.shutdown().await;
    other_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&other_dir);
}

/// An identity a homeserver makes up: its three keys, each sub-key signed by
/// the master key, as a homeserver can serve them.
struct ForgedIdentity {
    master: matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey,
    self_signing: matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey,
    user_signing: matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey,
}

impl ForgedIdentity {
    fn new() -> Self {
        use matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey;
        Self {
            master: Ed25519SecretKey::new(),
            self_signing: Ed25519SecretKey::new(),
            user_signing: Ed25519SecretKey::new(),
        }
    }

    fn key_id(key: &matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey) -> String {
        format!("ed25519:{}", key.public_key().to_base64())
    }

    fn sign(
        value: &mut Value,
        user: &str,
        key: &matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey,
    ) {
        let mut signed = value.clone();
        let fields = signed.as_object_mut().expect("an object");
        fields.remove("signatures");
        fields.remove("unsigned");
        let canonical =
            matrix_sdk::ruma::CanonicalJsonValue::try_from(signed).expect("canonical JSON");
        let signature = key.sign(canonical.to_string().as_bytes());
        value["signatures"][user][Self::key_id(key)] = json!(signature.to_base64());
    }

    fn cross_signing_key(
        &self,
        user: &str,
        usage: &str,
        key: &matrix_sdk_base::crypto::vodozemac::Ed25519SecretKey,
    ) -> Value {
        let mut value = json!({
            "user_id": user,
            "usage": [usage],
            "keys": { Self::key_id(key): key.public_key().to_base64() },
        });
        if usage != "master" {
            Self::sign(&mut value, user, &self.master);
        }
        value
    }

    /// Serves this identity in place of the account's in a key query's
    /// answer, and signs every device of the account with it.
    fn serve(&self, user: &str, body: &mut Value) {
        let Some(devices) = body["device_keys"][user].as_object_mut() else {
            return;
        };
        for device in devices.values_mut() {
            Self::sign(device, user, &self.self_signing);
        }
        body["master_keys"][user] = self.cross_signing_key(user, "master", &self.master);
        body["self_signing_keys"][user] =
            self.cross_signing_key(user, "self_signing", &self.self_signing);
        body["user_signing_keys"][user] =
            self.cross_signing_key(user, "user_signing", &self.user_signing);
    }
}

/// A proxy rule for key queries: holds them while closed, and serves a
/// forged identity in their answers once there is one.
#[derive(Clone, Default)]
struct KeyQueryGate {
    closed: Arc<std::sync::atomic::AtomicBool>,
    opened: Arc<tokio::sync::watch::Sender<u64>>,
    forged: Arc<std::sync::Mutex<Option<(String, ForgedIdentity)>>>,
    /// How many answers went back to the client.
    answered: Arc<std::sync::atomic::AtomicU64>,
}

impl KeyQueryGate {
    fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn open(&self) {
        self.closed
            .store(false, std::sync::atomic::Ordering::SeqCst);
        self.opened.send_modify(|times| *times += 1);
    }

    fn answered(&self) -> u64 {
        self.answered.load(std::sync::atomic::Ordering::SeqCst)
    }

    fn forge(&self, user: &str) {
        *self.forged.lock().unwrap() = Some((user.to_owned(), ForgedIdentity::new()));
    }

    /// The verdict for a key query; `None` for anything else.
    fn verdict(&self, request: &support::Seen<'_>) -> Option<Verdict> {
        if (request.method, request.path) != ("POST", "/_matrix/client/v3/keys/query") {
            return None;
        }
        let forged = self.forged.clone();
        let answered = self.answered.clone();
        let edit = Verdict::Edit(Box::new(move |status, mut body| {
            if let Some((user, forged)) = &*forged.lock().unwrap() {
                forged.serve(user, &mut body);
            }
            answered.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            (status, body)
        }));
        if !self.closed.load(std::sync::atomic::Ordering::SeqCst) {
            return Some(edit);
        }
        let mut opened = self.opened.subscribe();
        Some(Verdict::Wait(Box::pin(async move {
            let _ = opened.changed().await;
            edit
        })))
    }
}

/// A plain SDK client of the account, logged in through `url`.
async fn sdk_client(url: &str, account: &TestAccount) -> matrix_sdk::Client {
    sdk_client_as(url, account, None, "Dirac test").await
}

/// [`sdk_client`], as the device with the given ID and name.
async fn sdk_client_as(
    url: &str,
    account: &TestAccount,
    device_id: Option<&str>,
    name: &str,
) -> matrix_sdk::Client {
    let client = matrix_sdk::Client::builder()
        .homeserver_url(url)
        .respect_login_well_known(false)
        .build()
        .await
        .expect("a client");
    let login = client
        .matrix_auth()
        .login_username(&account.user, &account.password)
        .initial_device_display_name(name);
    match device_id {
        Some(device_id) => login.device_id(device_id),
        None => login,
    }
    .send()
    .await
    .expect("the login");
    client
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    // Its keys go out with a sync: nothing can sign the device before.
    send_outgoing(&client).await;
    client
}

/// One sync of a plain SDK client, which sends what its encryption has to
/// send: the device's keys after a login, its signature after a recovery.
async fn send_outgoing(client: &matrix_sdk::Client) {
    client
        .sync_once(matrix_sdk::config::SyncSettings::default().timeout(std::time::Duration::ZERO))
        .await
        .expect("a sync");
}

/// Resets the account's identity on a plain SDK client, with the password.
async fn reset_identity_on(client: &matrix_sdk::Client, password: &str) {
    use matrix_sdk::{
        encryption::CrossSigningResetAuthType,
        ruma::api::client::uiaa::{AuthData, MatrixUserIdentifier, Password, UserIdentifier},
    };
    let handle = client
        .encryption()
        .reset_cross_signing()
        .await
        .expect("the reset starts")
        .expect("the test homeservers ask for the password");
    let CrossSigningResetAuthType::Uiaa(info) = handle.auth_type() else {
        panic!("the test homeserver asks for the password, not for OAuth");
    };
    let mut auth = Password::new(
        UserIdentifier::Matrix(MatrixUserIdentifier::new(
            client.user_id().expect("logged in").to_string(),
        )),
        password.to_owned(),
    );
    auth.session = info.session().map(ToOwned::to_owned);
    handle
        .auth(AuthData::Password(auth))
        .await
        .expect("the reset");
}

/// Has a plain SDK client that holds the account's identity sign one of the
/// account's devices with it.
async fn sign_device_on(client: &matrix_sdk::Client, device_id: &str) {
    let encryption = client.encryption();
    let user_id = client.user_id().expect("logged in").to_owned();
    encryption
        .request_user_identity(&user_id)
        .await
        .expect("the key query");
    encryption
        .get_device(&user_id, device_id.into())
        .await
        .expect("the crypto store")
        .expect("the device is known")
        .verify()
        .await
        .expect("the identity signs the device");
}

/// What the SDK holds of the account's identity and of the client's own
/// device, after asking the homeserver: (identity verified here, its
/// verification violated, device signed by the identity, device trusted
/// through cross-signing).
async fn sdk_states(client: &matrix_sdk::Client) -> (bool, bool, bool, bool) {
    let encryption = client.encryption();
    let user_id = client.user_id().expect("logged in");
    let identity = encryption
        .request_user_identity(user_id)
        .await
        .expect("the key query")
        .expect("the account's identity");
    let device = encryption
        .get_own_device()
        .await
        .expect("the crypto store")
        .expect("the device");
    (
        identity.is_verified(),
        identity.has_verification_violation(),
        device.is_cross_signed_by_owner(),
        device.is_verified_with_cross_signing(),
    )
}

/// Checks every snapshot of the session for three seconds: none says
/// verified.
async fn stays_unverified(ui: &mut Ui, session: u32, what: &str) {
    let end = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while let Some(left) = end.checked_duration_since(tokio::time::Instant::now()) {
        ui.pump(left).await;
        let value = &ui.replica(session).value;
        assert_ne!(value["verified"], true, "{what}: {value}");
    }
    eprintln!("this device {what}: {}", ui.replica(session).value);
}

/// An identity this device never agreed to does not make it verified, even
/// when that identity signs it. Whoever holds the new identity's keys can
/// sign this device's public keys: the user's other device after a reset
/// there, or a homeserver that serves an identity it made up. The device
/// then counts as signed by its owner, but its own identity is no longer one
/// it verified (the SDK calls this a verification violation), and the user
/// must verify it again. Verifying it again counts at once.
///
/// A gate holds this device's key queries while the other device resets
/// and signs, so the new identity and its signature arrive together; a
/// witness, a plain SDK client verified like this device, records the
/// SDK's own states in each case.
#[tokio::test(flavor = "multi_thread")]
async fn an_identity_this_device_never_verified_does_not_verify_it() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let keys = KeyQueryGate::default();
    let gate = Proxy::start(&homeserver, {
        let keys = keys.clone();
        move |request| keys.verdict(request).unwrap_or(Verdict::Forward)
    })
    .await;

    let first_dir = data_dir("never-verified-first");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let me = login(&mut first, &gate.url, account).await;
    let old_key = hold_recovery(&mut first, &me, &account.password).await;
    let session = first
        .subscribe::<p::SessionStream>(Some(&me), Empty {})
        .await;
    let first_device = first
        .wait(session, "this device to be verified", |r| {
            (r.value["verified"] == true)
                .then(|| r.value["deviceId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;

    let witness = sdk_client(&gate.url, account).await;
    witness
        .encryption()
        .recovery()
        .recover(&old_key)
        .await
        .expect("the recovery key opens recovery");
    send_outgoing(&witness).await;
    assert_eq!(
        sdk_states(&witness).await,
        (true, false, true, true),
        "the witness is verified as this device is"
    );

    // The other device resets the identity, and signs this device and the
    // witness with the new one, while their key queries wait.
    keys.close();
    let other = sdk_client(&homeserver, account).await;
    reset_identity_on(&other, &account.password).await;
    let witness_device = witness.device_id().expect("a device").to_string();
    for device_id in [&first_device, &witness_device] {
        sign_device_on(&other, device_id).await;
    }
    keys.open();

    let replaced = sdk_states(&witness).await;
    eprintln!(
        "SDK states after another device replaced the identity and signed this one: \
         (verified here, violation, signed, trusted) = {replaced:?}"
    );
    assert_eq!(replaced, (false, true, true, false));
    first
        .wait(
            session,
            "a signature of the new identity not to verify this device",
            |r| (r.value["verified"] == false).then_some(()),
        )
        .await;
    stays_unverified(&mut first, session, "after the replacement").await;
    // The devices the new identity signed are not verified for this device
    // either: it does not hold that identity as verified, and vouches for
    // no device through it.
    let devices = first.subscribe::<p::Devices>(Some(&me), Empty {}).await;
    let other_device = other.device_id().expect("a device").to_string();
    let other_row = |r: &support::Replica| -> Option<Value> {
        r.value["devices"]
            .as_array()?
            .iter()
            .find(|row| row["deviceId"] == other_device.as_str() && row["verified"].is_boolean())
            .cloned()
    };
    first
        .request::<p::DevicesRefresh>(Some(&me), Empty {})
        .await;
    first
        .wait(devices, "the other device to be listed", |r| {
            (r.value["status"] == "ready"
                && r.value["devices"]
                    .as_array()?
                    .iter()
                    .any(|row| row["deviceId"] == other_device.as_str()))
            .then_some(())
        })
        .await;
    let end = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while let Some(left) = end.checked_duration_since(tokio::time::Instant::now()) {
        first.pump(left).await;
        let row = other_row(first.replica(devices));
        assert!(
            row.is_none(),
            "signed by an identity this device did not verify: {row:?}"
        );
    }
    // Not verified itself, this device asks no other device to be verified
    // by it.
    first
        .try_request::<p::CryptoRequestDeviceVerification>(
            Some(&me),
            RequestDeviceVerificationParams {
                device_id: other_device.clone(),
                can_scan: false,
                replaces: None,
            },
        )
        .await
        .expect_err("an unverified device verifies no other");

    // The user verifies this device with the new identity's recovery key:
    // it counts as soon as the command answers.
    let new_key = other
        .encryption()
        .secret_storage()
        .create_secret_store()
        .await
        .expect("a secret store of the new identity")
        .secret_storage_key();
    first
        .request::<p::CryptoRecover>(
            Some(&me),
            RecoverParams {
                key: new_key.clone(),
            },
        )
        .await;
    first
        .until_within(
            std::time::Duration::from_secs(5),
            "this device to be verified at once by the new recovery key",
            |ui| (ui.replica(session).value["verified"] == true).then_some(()),
        )
        .await;
    witness
        .encryption()
        .recovery()
        .recover(&new_key)
        .await
        .expect("the new recovery key opens recovery");
    send_outgoing(&witness).await;
    let verified_again = sdk_states(&witness).await;
    eprintln!(
        "SDK states after the new recovery key: \
         (verified here, violation, signed, trusted) = {verified_again:?}"
    );
    assert_eq!(verified_again, (true, false, true, true));
    // Holding the new identity as verified now, this device sees the other
    // device verified.
    first
        .request::<p::DevicesRefresh>(Some(&me), Empty {})
        .await;
    first
        .wait(devices, "the other device to be verified here now", |r| {
            (other_row(r)?["verified"] == true).then_some(())
        })
        .await;

    // The homeserver serves an identity it made up, which signs every
    // device of the account. A new device makes this device ask for the
    // account's keys again.
    keys.forge(&me);
    let third = sdk_client(&homeserver, account).await;
    let made_up = sdk_states(&witness).await;
    eprintln!(
        "SDK states with an identity the homeserver made up: \
         (verified here, violation, signed, trusted) = {made_up:?}"
    );
    assert_eq!(made_up, (false, true, true, false));
    first
        .wait(
            session,
            "a made-up identity's signature not to verify this device",
            |r| (r.value["verified"] == false).then_some(()),
        )
        .await;
    stays_unverified(&mut first, session, "with a made-up identity").await;

    for client in [&third, &other, &witness] {
        let _ = client.matrix_auth().logout().await;
    }
    drop(first);
    first_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
}

/// A proxy rule for the account's own key queries: answers held back, this
/// device left out of them, or refused, as a test sets it.
#[derive(Clone, Default)]
struct OwnKeysRule {
    /// The user and device left out of every answer while set.
    leave_out: Arc<std::sync::Mutex<Option<(String, String)>>>,
    /// Every query is refused while set.
    refuse: Arc<std::sync::atomic::AtomicBool>,
    /// The next answer is held back until released.
    hold: Arc<Hold>,
}

impl OwnKeysRule {
    fn new() -> Self {
        Self {
            hold: Hold::new("an answer about our own keys"),
            ..Default::default()
        }
    }

    fn verdict(&self, request: &support::Seen<'_>) -> Verdict {
        if (request.method, request.path) != ("POST", "/_matrix/client/v3/keys/query") {
            return Verdict::Forward;
        }
        if self.refuse.load(std::sync::atomic::Ordering::SeqCst) {
            return Verdict::Answer(502, json!({ "errcode": "M_UNKNOWN", "error": "refused" }));
        }
        let leave_out = self.leave_out.lock().unwrap().clone();
        let hold = self.hold.clone();
        Verdict::Later(Box::new(move |status, mut body| {
            Box::pin(async move {
                let body = if hold.take() {
                    hold.hold_answer(None, status, body).await.1
                } else {
                    if let Some((user, device)) = &leave_out
                        && let Some(devices) = body["device_keys"][user.as_str()].as_object_mut()
                    {
                        devices.remove(device.as_str());
                    }
                    body
                };
                (status, body)
            })
        }))
    }
}

/// A restored session shows this device as verified only once an answer of
/// the homeserver agrees with the keys it stores: before the first one, its
/// verification is being checked.
#[tokio::test(flavor = "multi_thread")]
async fn a_restored_session_waits_for_an_answer_before_it_says_verified() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let rule = OwnKeysRule::new();
    let gate = Proxy::start(&homeserver, {
        let rule = rule.clone();
        move |request| rule.verdict(request)
    })
    .await;
    let dir = data_dir("restored-waits-for-an-answer");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &gate.url, account).await;
    hold_recovery(&mut ui, &me, &account.password).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "this device to be verified", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;

    // The homeserver does not answer about the account's keys yet.
    rule.refuse.store(true, std::sync::atomic::Ordering::SeqCst);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the restored session", |r| {
        (r.value["userId"] == me.as_str()).then_some(())
    })
    .await;
    stays_unverified(&mut ui, session, "before the first answer").await;
    rule.refuse
        .store(false, std::sync::atomic::Ordering::SeqCst);
    ui.wait(session, "the first answer to verify this device", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The answers about the account's own keys are taken in the order their
/// queries were sent: an older answer that comes last does not undo a newer
/// one that contradicts this device. And a contradiction is asked about
/// again until an answer agrees, through failed queries, with no change of
/// keys and nothing else to wake it.
#[tokio::test(flavor = "multi_thread")]
async fn own_key_answers_count_in_order_and_are_asked_again() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let rule = OwnKeysRule::new();
    let gate = Proxy::start(&homeserver, {
        let rule = rule.clone();
        move |request| rule.verdict(request)
    })
    .await;
    let dir = data_dir("own-key-answers-in-order");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &gate.url, account).await;
    hold_recovery(&mut ui, &me, &account.password).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    let device_id = ui
        .wait(session, "this device to be verified", |r| {
            (r.value["verified"] == true)
                .then(|| r.value["deviceId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;

    // A list read asks, and its answer, which agrees, is held back.
    let devices = ui.subscribe::<p::Devices>(Some(&me), Empty {}).await;
    ui.wait(devices, "the list", |r| {
        (r.value["status"] == "ready").then_some(())
    })
    .await;
    rule.hold.arm();
    ui.request::<p::DevicesRefresh>(Some(&me), Empty {}).await;
    rule.hold.caught().await;
    // A newer query, which a new device of the account brings, is answered
    // without this device.
    *rule.leave_out.lock().unwrap() = Some((me.clone(), device_id));
    let third = sdk_client(&homeserver, account).await;
    ui.wait(
        session,
        "the newer answer to withdraw the verification",
        |r| {
            (r.value.get("verified").is_none() && r.value["verificationError"] == true)
                .then_some(())
        },
    )
    .await;
    // The older answer comes last, and changes nothing.
    rule.hold.release();
    stays_unverified(&mut ui, session, "after the older answer came last").await;
    ui.unsubscribe(devices);

    // The homeserver fails for a while, and then serves this device again,
    // with no change of keys: the account asks again by itself.
    rule.refuse.store(true, std::sync::atomic::Ordering::SeqCst);
    *rule.leave_out.lock().unwrap() = None;
    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
    stays_unverified(&mut ui, session, "while the homeserver fails").await;
    rule.refuse
        .store(false, std::sync::atomic::Ordering::SeqCst);
    ui.wait(
        session,
        "an answer that agrees to give the verification back",
        |r| (r.value["verified"] == true).then_some(()),
    )
    .await;

    let _ = third.matrix_auth().logout().await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// An answer of the homeserver that contradicts this device's own keys, as
/// one that leaves this device out, withdraws its verification at once,
/// although the crypto store still holds the signature; an answer that
/// agrees again gives it back.
#[tokio::test(flavor = "multi_thread")]
async fn an_answer_that_contradicts_this_device_withdraws_its_verification() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let leave_out = Arc::new(std::sync::Mutex::new(None::<(String, String)>));
    let gate = Proxy::start(&homeserver, {
        let leave_out = leave_out.clone();
        move |request| {
            if (request.method, request.path) != ("POST", "/_matrix/client/v3/keys/query") {
                return Verdict::Forward;
            }
            let leave_out = leave_out.clone();
            Verdict::Edit(Box::new(move |status, mut body| {
                if let Some((user, device)) = &*leave_out.lock().unwrap()
                    && let Some(devices) = body["device_keys"][user.as_str()].as_object_mut()
                {
                    devices.remove(device.as_str());
                }
                (status, body)
            }))
        }
    })
    .await;

    let dir = data_dir("contradicting-answer");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &gate.url, account).await;
    hold_recovery(&mut ui, &me, &account.password).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    let device_id = ui
        .wait(session, "this device to be verified", |r| {
            (r.value["verified"] == true)
                .then(|| r.value["deviceId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;

    // The homeserver leaves this device out; a new device of the account
    // makes this device ask for the account's keys.
    *leave_out.lock().unwrap() = Some((me.clone(), device_id));
    let third = sdk_client(&homeserver, account).await;
    let withdrawn = ui
        .wait(
            session,
            "the contradiction to withdraw the verification",
            |r| {
                (r.value.get("verified").is_none() && r.value["verificationError"] == true)
                    .then(|| r.value.clone())
            },
        )
        .await;
    eprintln!("this device while the answer leaves it out: {withdrawn}");
    stays_unverified(&mut ui, session, "while the answer leaves it out").await;

    // The homeserver serves it again: the next answer gives it back.
    *leave_out.lock().unwrap() = None;
    let _ = third.matrix_auth().logout().await;
    ui.wait(session, "the verification to come back", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A recovery reports success only when this device is verified at its end:
/// one whose signature of this device the homeserver refused says so, and
/// can be tried again.
#[tokio::test(flavor = "multi_thread")]
async fn a_recovery_whose_signature_is_refused_says_so() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    // The homeserver takes the request and refuses the signature in it, as
    // it answers a signature it does not accept: the SDK keeps it to try
    // again later.
    let refuse = Arc::new(std::sync::Mutex::new(None::<(String, String)>));
    let gate = Proxy::start(&homeserver, {
        let refuse = refuse.clone();
        move |request| {
            if request.method == "POST"
                && request.path == "/_matrix/client/v3/keys/signatures/upload"
                && let Some((user, device)) = &*refuse.lock().unwrap()
            {
                return Verdict::Answer(
                    200,
                    json!({ "failures": { user.as_str(): { device.as_str(): {
                        "errcode": "M_INVALID_SIGNATURE",
                        "error": "refused",
                    } } } }),
                );
            }
            Verdict::Forward
        }
    })
    .await;

    let holder_dir = data_dir("refused-signature-holder");
    let holder_backend = start(&holder_dir).await;
    let mut holder = Ui::connect(&holder_backend);
    let me = login(&mut holder, &homeserver, account).await;
    let recovery_key = hold_recovery(&mut holder, &me, &account.password).await;

    let dir = data_dir("refused-signature");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    assert_eq!(login(&mut ui, &gate.url, account).await, me);
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    let device_id = ui
        .wait(session, "the new device to be unverified", |r| {
            (r.value["verified"] == false)
                .then(|| r.value["deviceId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;

    *refuse.lock().unwrap() = Some((me.clone(), device_id));
    let refused = ui
        .try_request::<p::CryptoRecover>(
            Some(&me),
            RecoverParams {
                key: recovery_key.clone(),
            },
        )
        .await
        .expect_err("a recovery that could not sign this device");
    assert!(
        refused.message.contains("could not be signed"),
        "{refused:?}"
    );

    *refuse.lock().unwrap() = None;
    ui.request::<p::CryptoRecover>(Some(&me), RecoverParams { key: recovery_key })
        .await;
    ui.wait(session, "this device to be verified", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;

    drop(ui);
    drop(holder);
    backend.shutdown().await;
    holder_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&holder_dir);
}

/// What recovery and the key backup decide from this device's verification
/// rests on the verification as it is when they decide. A recovery that
/// takes in no self-signing key (here: a Recovery Key whose store holds no
/// secrets) reports that it could not verify this device when the device
/// lost its verification while the recovery ran; and a failed recovery is
/// reported as one of a verified device only while the device is verified
/// as the session says, not merely signed by an identity it never verified.
#[tokio::test(flavor = "multi_thread")]
async fn recovery_reads_this_devices_verification_when_it_decides() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let keys = KeyQueryGate::default();
    let default_key = Hold::new("the recovery's read of its default key");
    let gate = Proxy::start(&homeserver, {
        let keys = keys.clone();
        let default_key = default_key.clone();
        move |request| {
            if let Some(verdict) = keys.verdict(request) {
                return verdict;
            }
            if request.method == "GET"
                && request
                    .path
                    .ends_with("/account_data/m.secret_storage.default_key")
            {
                return default_key.request();
            }
            Verdict::Forward
        }
    })
    .await;

    let first_dir = data_dir("recovery-reads-verification");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let me = login(&mut first, &gate.url, account).await;
    hold_recovery(&mut first, &me, &account.password).await;
    let session = first
        .subscribe::<p::SessionStream>(Some(&me), Empty {})
        .await;
    let first_device = first
        .wait(session, "this device to be verified", |r| {
            (r.value["verified"] == true)
                .then(|| r.value["deviceId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    let backup = first
        .subscribe::<p::KeyBackupStream>(Some(&me), Empty {})
        .await;
    let wrong_key = || RecoverParams {
        key: "EsTc LW2K PGiF wKEA 3As5 g5dd 6ZgN WD2B wXa6 E6Ae RE4c Gm4d".to_owned(),
    };
    first
        .try_request::<p::CryptoRecover>(Some(&me), wrong_key())
        .await
        .expect_err("a wrong key opens nothing");
    first
        .wait(
            backup,
            "a verified device to report its failed recovery",
            |r| r.value["recoveryError"].is_string().then_some(()),
        )
        .await;

    // Another device resets the identity, and a device that holds none of
    // its keys makes a Recovery Key whose store holds no secrets. This
    // device starts a recovery with it while it is still verified, and
    // learns of the new identity while the recovery reads its key.
    keys.close();
    let other = sdk_client(&homeserver, account).await;
    reset_identity_on(&other, &account.password).await;
    let keyless = sdk_client(&homeserver, account).await;
    let empty_key = keyless
        .encryption()
        .secret_storage()
        .create_secret_store()
        .await
        .expect("a secret store")
        .secret_storage_key();
    default_key.arm();
    let recovery = first.start::<p::CryptoRecover>(
        Some(&me),
        RecoverParams {
            key: empty_key.clone(),
        },
    );
    default_key.caught().await;
    keys.open();
    first
        .wait(session, "the new identity to unverify this device", |r| {
            (r.value["verified"] == false).then_some(())
        })
        .await;
    default_key.release();
    let answer = first.answer::<p::CryptoRecover>(recovery).await;
    let error = answer
        .expect_err("a recovery that verified nothing while the device lost its verification");
    assert!(
        error.message.contains("could not verify this device"),
        "{error:?}"
    );

    // The new identity signs this device, which leaves it unverified: a
    // failed recovery is not reported as one of a verified device.
    keys.close();
    sign_device_on(&other, &first_device).await;
    let answered = keys.answered();
    keys.open();
    first
        .until("this device to take the signature in", |_| {
            (keys.answered() > answered).then_some(())
        })
        .await;
    stays_unverified(&mut first, session, "signed by the new identity").await;
    assert!(
        first.replica(backup).value.get("recoveryError").is_none(),
        "{}",
        first.replica(backup).value
    );
    first
        .try_request::<p::CryptoRecover>(Some(&me), wrong_key())
        .await
        .expect_err("a wrong key opens nothing");
    let end = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while let Some(left) = end.checked_duration_since(tokio::time::Instant::now()) {
        first.pump(left).await;
        let value = &first.replica(backup).value;
        assert!(
            value.get("recoveryError").is_none(),
            "a failed recovery of an unverified device: {value}"
        );
    }

    for client in [&keyless, &other] {
        let _ = client.matrix_auth().logout().await;
    }
    drop(first);
    first_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
}

/// A device's badge belongs to the keys the homeserver serves now under its
/// ID. A device logged out and logged in again under the same ID has new
/// keys, which nobody verified: neither while this device has yet to ask
/// for them, nor once the SDK, which refuses a changed key under a known
/// ID, keeps the old device's keys, does the row show the old badge.
#[tokio::test(flavor = "multi_thread")]
async fn a_device_id_used_again_does_not_inherit_the_badge() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[15];
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let keys = KeyQueryGate::default();
    let gate = Proxy::start(&homeserver, {
        let keys = keys.clone();
        move |request| keys.verdict(request).unwrap_or(Verdict::Forward)
    })
    .await;

    let first_dir = data_dir("device-id-again");
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let me = login(&mut first, &gate.url, account).await;
    let recovery_key = hold_recovery(&mut first, &me, &account.password).await;
    let devices = first.subscribe::<p::Devices>(Some(&me), Empty {}).await;
    let phone_id = format!(
        "PHONE{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    );
    let row = |r: &support::Replica, name: &str| -> Option<Value> {
        r.value["devices"]
            .as_array()?
            .iter()
            .find(|row| row["deviceId"] == phone_id.as_str() && row["displayName"] == name)
            .cloned()
    };

    let phone = sdk_client_as(&homeserver, account, Some(&phone_id), "Old phone").await;
    phone
        .encryption()
        .recovery()
        .recover(&recovery_key)
        .await
        .expect("the recovery key verifies the phone");
    send_outgoing(&phone).await;
    first
        .request::<p::DevicesRefresh>(Some(&me), Empty {})
        .await;
    first
        .wait(devices, "the phone to be verified", |r| {
            (row(r, "Old phone")?["verified"] == true).then_some(())
        })
        .await;

    // Logged out and in again under the same ID, while this device's key
    // queries wait: the new keys are not signed by anyone.
    keys.close();
    phone
        .matrix_auth()
        .logout()
        .await
        .expect("the phone logs out");
    let again = sdk_client_as(&homeserver, account, Some(&phone_id), "New phone").await;
    first
        .request::<p::DevicesRefresh>(Some(&me), Empty {})
        .await;
    let never_verified = |first: &Ui, what: &str| {
        let r = first.replica(devices);
        if let Some(row) = row(r, "New phone") {
            assert_ne!(row["verified"], true, "{what}: {row}");
        }
    };
    let end = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while let Some(left) = end.checked_duration_since(tokio::time::Instant::now()) {
        first.pump(left).await;
        never_verified(&first, "while the key query waits");
    }

    let answered = keys.answered();
    keys.open();
    first
        .until("the key queries to be answered", |_| {
            (keys.answered() > answered).then_some(())
        })
        .await;
    first
        .request::<p::DevicesRefresh>(Some(&me), Empty {})
        .await;
    let new_row = first
        .wait(devices, "the new phone to be listed", |r| {
            row(r, "New phone")
        })
        .await;
    eprintln!("the device used again: {new_row}");
    let end = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    while let Some(left) = end.checked_duration_since(tokio::time::Instant::now()) {
        first.pump(left).await;
        never_verified(&first, "once the SDK kept the old keys");
    }
    let row_now = row(first.replica(devices), "New phone").expect("still listed");
    assert_eq!(row_now["hasKeys"], true, "{row_now}");
    // Its keys are not the ones this device holds: it is not asked to
    // verify.
    first
        .try_request::<p::CryptoRequestDeviceVerification>(
            Some(&me),
            RequestDeviceVerificationParams {
                device_id: phone_id.clone(),
                can_scan: false,
                replaces: None,
            },
        )
        .await
        .expect_err("a device whose keys are in conflict is not asked");

    let _ = again.matrix_auth().logout().await;
    drop(first);
    first_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_device_list_holds_actions_until_membership_is_current() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let list_answer = Arc::new(std::sync::Mutex::new(None));
    let answer = list_answer.clone();
    let proxy = Proxy::start(&homeserver, move |request| {
        if request.method == "GET"
            && request.path.ends_with("/devices")
            && let Some((status, body)) = answer.lock().unwrap().clone()
        {
            return Verdict::Answer(status, body);
        }
        Verdict::Forward
    })
    .await;
    let dir = data_dir("failed-device-list");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[15]).await;
    let devices = ui.subscribe::<p::Devices>(Some(&me), Empty {}).await;
    let device_id = ui
        .wait(devices, "the current device is listed", |r| {
            r.value["devices"]
                .as_array()?
                .iter()
                .find(|row| row["current"] == true)?["deviceId"]
                .as_str()
                .map(str::to_owned)
        })
        .await;
    let rename = || RenameDeviceParams {
        device_id: device_id.clone(),
        display_name: "New name".to_owned(),
    };

    *list_answer.lock().unwrap() = Some((503, json!({ "errcode": "M_UNKNOWN" })));
    ui.request::<p::DevicesRefresh>(Some(&me), Empty {}).await;
    ui.wait(
        devices,
        "the failed list keeps the device without its proof",
        |r| {
            (r.value["status"] == "error"
                && r.value["devices"].as_array()?.iter().any(|device| {
                    device["deviceId"] == device_id.as_str() && device.get("verified").is_none()
                }))
            .then_some(())
        },
    )
    .await;
    ui.try_request::<p::DevicesRename>(Some(&me), rename())
        .await
        .expect_err("an unknown list holds a rename");
    assert_eq!(proxy.count_all(&["PUT ", "/devices/"]), 0);

    *list_answer.lock().unwrap() = Some((200, json!({ "devices": [] })));
    let gone = ui
        .try_request::<p::DevicesRename>(Some(&me), rename())
        .await
        .expect_err("the latest list removed the target");
    assert_eq!(gone.code, ErrorCode::NotFound);
    assert_eq!(proxy.count_all(&["PUT ", "/devices/"]), 0);

    *list_answer.lock().unwrap() = None;
    ui.request::<p::DevicesRefresh>(Some(&me), Empty {}).await;
    ui.wait(devices, "the next good list releases the hold", |r| {
        (r.value["status"] == "ready"
            && r.value["devices"]
                .as_array()?
                .iter()
                .any(|row| row["deviceId"] == device_id.as_str()))
        .then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The Devices screen opens the account's devices, or the removal of one,
/// at the identity provider the homeserver's account management metadata
/// names: only an `https` page of the issuer. Of the test homeservers only
/// Continuwuity publishes such metadata; the gate answers for the others.
#[tokio::test(flavor = "multi_thread")]
async fn the_identity_provider_manages_the_devices() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = accounts
        .get(15)
        .expect("this test needs a sixteenth account");
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let gate = UploadGate::start(&homeserver).await;
    let dir = data_dir("account-management");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &gate.url, account).await;
    // Another device of the account, under the ID the removal pages name:
    // a page is given only for a device the homeserver lists.
    let phone = matrix_sdk::Client::builder()
        .homeserver_url(&homeserver)
        .build()
        .await
        .expect("a client");
    phone
        .matrix_auth()
        .login_username(&account.user, &account.password)
        .device_id("PHONE")
        .initial_device_display_name("Phone")
        .send()
        .await
        .expect("the phone's login");
    let pages = async |ui: &mut Ui| {
        let pages = ui
            .request::<p::DevicesAccountManagement>(
                Some(&me),
                p::devices::AccountManagementParams {
                    device_ids: vec!["PHONE".to_owned()],
                },
            )
            .await;
        (pages.devices, pages.remove.get("PHONE").cloned())
    };

    // What the homeserver itself publishes.
    let published = ui
        .try_request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v1/auth_metadata".to_owned(),
                query: None,
                body: None,
            },
        )
        .await
        .ok()
        .and_then(|metadata| {
            metadata["account_management_uri"]
                .as_str()
                .or(metadata["issuer"].as_str())
                .map(str::to_owned)
        });
    eprintln!("account management published by the homeserver: {published:?}");
    match &published {
        Some(published) => {
            let (devices, remove) = pages(&mut ui).await;
            let devices = devices.expect("the published page");
            assert!(devices.starts_with(published.as_str()), "{devices}");
            assert!(
                devices.contains("action=org.matrix.devices_list"),
                "{devices}"
            );
            let remove = remove.expect("the published removal page");
            assert!(remove.starts_with(published.as_str()), "{remove}");
            assert!(remove.contains("device_id=PHONE"), "{remove}");
        }
        None => assert_eq!(pages(&mut ui).await, (None, None)),
    }

    let management = async |ui: &mut Ui| {
        ui.request::<p::DevicesAccountManagement>(
            Some(&me),
            p::devices::AccountManagementParams {
                device_ids: vec!["PHONE".to_owned()],
            },
        )
        .await
    };
    // None: nothing is offered. (The body carries an `error`, as a Matrix
    // error must, or the answer is not recognized as one.)
    gate.answer_auth_metadata(Some((
        404,
        json!({ "errcode": "M_UNRECOGNIZED", "error": "Unrecognized request" }),
    )));
    assert_eq!(pages(&mut ui).await, (None, None));
    // A denial or a temporary failure after that answer keeps it: devices
    // are signed out here, not held.
    for (status, code) in [(403, "M_FORBIDDEN"), (503, "M_UNKNOWN")] {
        gate.answer_auth_metadata(Some((status, json!({ "errcode": code }))));
        let kept = management(&mut ui).await;
        assert!(
            !kept.unreachable && kept.devices.is_none(),
            "{status}: {kept:?}"
        );
    }

    // A provider that is not served over https, or an account page that is
    // not the issuer's, is not opened.
    let metadata = |issuer: &str, account_page: &str| {
        json!({
            "issuer": issuer,
            "authorization_endpoint": format!("{issuer}authorize"),
            "token_endpoint": format!("{issuer}token"),
            "revocation_endpoint": format!("{issuer}revoke"),
            "registration_endpoint": format!("{issuer}register"),
            "response_types_supported": ["code"],
            "response_modes_supported": ["query", "fragment"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "account_management_uri": account_page,
            "account_management_actions_supported": [
                "org.matrix.devices_list",
                "org.matrix.device_delete",
            ],
        })
    };
    for (issuer, account_page) in [
        (
            "http://auth.example.org/",
            "http://auth.example.org/account/",
        ),
        (
            "https://auth.example.org/",
            "https://elsewhere.example.net/account/",
        ),
    ] {
        gate.answer_auth_metadata(Some((200, metadata(issuer, account_page))));
        assert_eq!(pages(&mut ui).await, (None, None), "{account_page}");
    }

    // Metadata without a registration endpoint, which v1.9.3 refused, offers
    // nothing: devices are signed out in the app, as there.
    let mut incomplete = metadata(
        "https://auth.example.org/",
        "https://auth.example.org/account/",
    );
    incomplete
        .as_object_mut()
        .unwrap()
        .remove("registration_endpoint");
    gate.answer_auth_metadata(Some((200, incomplete)));
    assert_eq!(pages(&mut ui).await, (None, None));

    // A provider that names only the older actions gets those.
    let mut older = metadata(
        "https://auth.example.org/",
        "https://auth.example.org/account/",
    );
    older["account_management_actions_supported"] = json!(["sessions_list", "session_end"]);
    gate.answer_auth_metadata(Some((200, older)));
    assert_eq!(
        pages(&mut ui).await,
        (
            Some("https://auth.example.org/account/?action=sessions_list".to_owned()),
            Some("https://auth.example.org/account/?action=session_end&device_id=PHONE".to_owned()),
        )
    );

    // A valid one gives the page of the devices, and that of removing one.
    gate.answer_auth_metadata(Some((
        200,
        metadata(
            "https://auth.example.org/",
            "https://auth.example.org/account/",
        ),
    )));
    assert_eq!(
        pages(&mut ui).await,
        (
            Some("https://auth.example.org/account/?action=org.matrix.devices_list".to_owned()),
            Some(
                "https://auth.example.org/account/?action=org.matrix.device_delete&device_id=PHONE"
                    .to_owned()
            ),
        )
    );
    // The provider named keeps its pages through a denial or a failure of
    // the homeserver's answer: its devices are never signed out here.
    for (status, code) in [(403, "M_FORBIDDEN"), (503, "M_UNKNOWN")] {
        gate.answer_auth_metadata(Some((status, json!({ "errcode": code }))));
        assert_eq!(
            pages(&mut ui).await,
            (
                Some("https://auth.example.org/account/?action=org.matrix.devices_list".to_owned()),
                Some(
                    "https://auth.example.org/account/?action=org.matrix.device_delete&device_id=PHONE"
                        .to_owned()
                ),
            ),
            "{status}"
        );
    }
    // A device the homeserver no longer lists gets no removal page.
    phone
        .matrix_auth()
        .logout()
        .await
        .expect("the phone logs out");
    assert_eq!(
        pages(&mut ui).await,
        (
            Some("https://auth.example.org/account/?action=org.matrix.devices_list".to_owned()),
            None,
        )
    );

    // A homeserver whose answer fails from the start, for an account signed
    // in with the homeserver's own login: devices are signed out here, not
    // held for ever.
    drop(ui);
    backend.shutdown().await;
    gate.answer_auth_metadata(Some((503, json!({ "errcode": "M_UNKNOWN" }))));
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the restored session", |r| {
        (r.value["userId"] == me.as_str()).then_some(())
    })
    .await;
    let failing = management(&mut ui).await;
    assert!(
        !failing.unreachable && failing.devices.is_none(),
        "{failing:?}"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Makes this device hold the account's identity and recovery, by resetting
/// the identity if another device made it, and returns the recovery key.
async fn hold_recovery(ui: &mut Ui, user: &str, password: &str) -> String {
    let session = ui.subscribe::<p::SessionStream>(Some(user), Empty {}).await;
    let verified = |r: &support::Replica| (r.value["verified"] == true).then_some(());
    let held = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        ui.wait(session, "the device to hold the identity", verified),
    )
    .await
    .is_ok();
    // A device that holds the identity sets recovery up, unless an earlier
    // test of the account left a key backup that this device cannot take
    // over: then it resets, as one that does not hold the identity.
    let enabled = if held {
        ui.try_request::<p::CryptoEnableRecovery>(Some(user), EnableRecoveryParams::default())
            .await
            .inspect_err(|error| eprintln!("{user} could not set recovery up: {error:?}"))
            .ok()
    } else {
        None
    };
    let key = if let Some(key) = enabled {
        key
    } else {
        eprintln!("{user} has an identity another device made, and resets it");
        answer_passwords::<p::CryptoResetIdentity>(
            ui,
            user,
            ResetIdentityParams {
                passphrase: None,
                ..Default::default()
            },
            &[password],
        )
        .await
        .expect("the reset with the password")
        .0
    };
    keep_key(ui, user, &key).await;
    ui.wait(session, "recovery to be on", |r| {
        (r.value["recovery"] == "enabled" && r.value["verified"] == true).then_some(())
    })
    .await;
    ui.unsubscribe(session);
    key.recovery_key
}

/// Waits until this device has backed up every room key it holds, and the
/// homeserver's backup holds some.
async fn every_key_backed_up(ui: &mut Ui, user: &str) {
    let backup = ui
        .subscribe::<p::KeyBackupStream>(Some(user), Empty {})
        .await;
    ui.wait(backup, "every key to be backed up", |r| {
        (r.value["state"] == "enabled" && r.value["waiting"] == 0).then_some(())
    })
    .await;
    ui.unsubscribe(backup);
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let info = ui
            .request::<p::CryptoBackupInfo>(Some(user), Empty {})
            .await;
        if info.count.is_some_and(|count| count >= 1) {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the backup to hold a key: {info:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
}

/// Starts a backend again on its stores and waits until its account backs
/// keys up and is verified again.
async fn restart(dir: &std::path::PathBuf, user: &str) -> (Backend, Ui) {
    let backend = start(dir).await;
    let mut ui = Ui::connect(&backend);
    let session = ui.subscribe::<p::SessionStream>(Some(user), Empty {}).await;
    ui.wait(session, "the device to be verified again", |r| {
        (r.value["verified"] == true).then_some(())
    })
    .await;
    ui.unsubscribe(session);
    let backup = ui
        .subscribe::<p::KeyBackupStream>(Some(user), Empty {})
        .await;
    ui.wait(backup, "the device to back keys up again", |r| {
        (r.value["state"] == "enabled").then_some(())
    })
    .await;
    ui.unsubscribe(backup);
    (backend, ui)
}

/// Waits until no restore of the backup runs, with the device backing keys
/// up.
async fn restore_over(ui: &mut Ui, user: &str) {
    let backup = ui
        .subscribe::<p::KeyBackupStream>(Some(user), Empty {})
        .await;
    ui.wait(backup, "the restore to be over", |r| {
        (r.value.get("restore").is_none_or(Value::is_null) && r.value["state"] == "enabled")
            .then_some(())
    })
    .await;
    ui.unsubscribe(backup);
}

/// Deletes the homeserver's key backup from this device and sets up a new
/// one with recovery, as the user would on the Devices screen.
async fn replace_backup(ui: &mut Ui, user: &str, recovery_key: &str) {
    let plan = ui
        .request::<p::CryptoBackupDeletionPlan>(Some(user), Empty {})
        .await;
    let BackupDeletionPlan::Delete(confirmed) = plan else {
        panic!("a backup to delete: {plan:?}");
    };
    let deleted = ui
        .request::<p::CryptoDeleteBackup>(Some(user), confirmed)
        .await;
    assert_eq!(deleted, BackupDeletion::Deleted);
    ui.request::<p::CryptoSetUpBackup>(
        Some(user),
        RecoverParams {
            key: recovery_key.to_owned(),
        },
    )
    .await;
}

/// The key backup as a device that opened recovery sees it: details, every
/// key fetched again. Then recovery gets a new key, and is
/// turned off, set up again without a backup (the user turned it off), and
/// turned off once more.
async fn recovery_and_backup_are_managed(
    ui: &mut Ui,
    gate: &UploadGate,
    account: &str,
    session: u32,
    room_id: &str,
    old_key: &str,
) {
    let backup = ui
        .subscribe::<p::KeyBackupStream>(Some(account), Empty {})
        .await;
    ui.wait(backup, "the device to back keys up", |r| {
        (r.value["state"] == "enabled").then_some(())
    })
    .await;
    let info = ui
        .request::<p::CryptoBackupInfo>(Some(account), Empty {})
        .await;
    let version = info.version.clone().expect("the homeserver's backup");
    assert!(info.count.is_some_and(|count| count >= 1), "{info:?}");
    assert_eq!(info.key_matches, Some(true), "{info:?}");
    assert_eq!(info.trusted, Some(true), "{info:?}");
    let restored = ui
        .request::<p::CryptoRestoreBackup>(Some(account), Empty {})
        .await;
    // Everything the backup holds, which this device already has.
    assert!(restored.total >= 1, "{restored:?}");
    assert_eq!(
        restored.imported + restored.skipped + restored.failed,
        restored.total,
        "{restored:?}"
    );
    assert_eq!(restored.failed, 0, "{restored:?}");
    ui.wait(backup, "the restore to be over", |r| {
        r.value.get("restore").is_none().then_some(())
    })
    .await;
    read_diary(ui, account, room_id).await;

    // A new key that the user did not keep is dropped, and the old one goes
    // on working; until then the old one works and the new one does not.
    let recover = async |ui: &mut Ui, key: &str| {
        ui.try_request::<p::CryptoRecover>(
            Some(account),
            RecoverParams {
                key: key.to_owned(),
            },
        )
        .await
    };
    let change_of = |key: &p::crypto::RecoveryKey| KeyChangeParams {
        change: key.change.clone().expect("a change to keep or drop"),
    };
    let replaced = ui
        .request::<p::CryptoChangeRecoveryKey>(Some(account), EnableRecoveryParams::default())
        .await;
    // A second change, as from another window, replaces the first: keeping
    // or dropping the first then fails and changes nothing, and the key it
    // showed never works.
    let dropped = ui
        .request::<p::CryptoChangeRecoveryKey>(Some(account), EnableRecoveryParams::default())
        .await;
    for refused in [
        ui.try_request::<p::CryptoKeepRecoveryKey>(Some(account), change_of(&replaced))
            .await
            .expect_err("no keeping a replaced change"),
        ui.try_request::<p::CryptoDropRecoveryKey>(Some(account), change_of(&replaced))
            .await
            .expect_err("no dropping a replaced change"),
    ] {
        assert_eq!(refused.code, ErrorCode::NotFound, "{refused:?}");
        assert!(refused.message.contains("replaced"), "{refused:?}");
    }
    recover(ui, &replaced.recovery_key)
        .await
        .expect_err("a replaced key opens nothing");
    recover(ui, old_key)
        .await
        .expect("the old key works until the new one is kept");
    let refused = recover(ui, &dropped.recovery_key)
        .await
        .expect_err("a new key opens nothing yet");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");
    ui.request::<p::CryptoDropRecoveryKey>(Some(account), change_of(&dropped))
        .await;
    recover(ui, old_key)
        .await
        .expect("the old key works after a drop");
    recover(ui, &dropped.recovery_key)
        .await
        .expect_err("a dropped key opens nothing");

    // A new key that is kept opens recovery; the old one no longer does. A
    // passphrase is taken as typed, spaces and all.
    let passphrase = " lantern by the gate ";
    let new_key = ui
        .request::<p::CryptoChangeRecoveryKey>(
            Some(account),
            EnableRecoveryParams {
                passphrase: Some(passphrase.to_owned()),
            },
        )
        .await;
    let kept = change_of(&new_key);
    ui.request::<p::CryptoKeepRecoveryKey>(Some(account), kept.clone())
        .await;
    let new_key = new_key.recovery_key.clone();
    let refused = recover(ui, old_key)
        .await
        .expect_err("the old key is refused");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");
    recover(ui, &new_key).await.expect("the new key");
    recover(ui, passphrase)
        .await
        .expect("the passphrase as typed");
    recover(ui, passphrase.trim())
        .await
        .expect_err("the passphrase is not trimmed");
    // Keeping it again, as after an answer that was lost, finds it kept;
    // dropping it, as a window that showed it too would, is refused: it is
    // the key in use.
    ui.request::<p::CryptoKeepRecoveryKey>(Some(account), kept.clone())
        .await;
    let refused = ui
        .try_request::<p::CryptoDropRecoveryKey>(Some(account), kept)
        .await
        .expect_err("the kept key is in use");
    assert_eq!(refused.code, ErrorCode::Conflict, "{refused:?}");
    assert_eq!(
        backup_and_recovery(ui, account).await.0,
        json!(version),
        "a new key keeps the backup"
    );

    // Another client replaces the backup: this device stops using the old
    // one, and does not change the recovery key over the new one. Once that
    // backup is deleted too, the device uses its own again.
    let other_backup = ui
        .request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "POST".to_owned(),
                path: "/_matrix/client/v3/room_keys/version".to_owned(),
                query: None,
                body: Some(json!({
                    "algorithm": "m.megolm_backup.v1.curve25519-aes-sha2",
                    "auth_data": { "public_key": OTHER_BACKUP_KEY },
                })),
            },
        )
        .await["version"]
        .as_str()
        .expect("the other client's backup")
        .to_owned();
    // The deletion plan names the backup there is, whoever made it.
    let plan = ui
        .request::<p::CryptoBackupDeletionPlan>(Some(account), Empty {})
        .await;
    assert_eq!(
        plan,
        BackupDeletionPlan::Delete(BackupToDelete {
            version: other_backup.clone(),
            public_key: Some(OTHER_BACKUP_KEY.to_owned()),
        })
    );
    // A new recovery key is refused: the backup key the device holds is not
    // the new backup's, which comes with the recovery key. Comparing the
    // two, the device lets go of the replaced backup.
    let refused = ui
        .try_request::<p::CryptoChangeRecoveryKey>(Some(account), EnableRecoveryParams::default())
        .await
        .expect_err("no new key with a stale backup key");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");
    ui.wait(backup, "the device to let go of the replaced backup", |r| {
        (r.value["state"] != "enabled").then_some(())
    })
    .await;
    assert_eq!(
        backup_and_recovery(ui, account).await.0,
        json!(other_backup),
        "the other client's backup stays"
    );
    ui.request::<p::RawRequest>(
        Some(account),
        RawRequestParams {
            method: "DELETE".to_owned(),
            path: format!("/_matrix/client/v3/room_keys/version/{other_backup}"),
            query: None,
            body: None,
        },
    )
    .await;
    // The device's own backup is the current one again, and it uses it.
    ui.request::<p::CryptoBackupInfo>(Some(account), Empty {})
        .await;
    ui.wait(backup, "the device to use its backup again", |r| {
        (r.value["state"] == "enabled").then_some(())
    })
    .await;
    ui.wait(session, "recovery to be whole again", |r| {
        (r.value["recovery"] == "enabled").then_some(())
    })
    .await;

    // Deleting the message backup deletes the one the user confirmed, and
    // nothing else: confirmed with another key, nothing is deleted, and the
    // backup there is now comes back to confirm.
    let plan = ui
        .request::<p::CryptoBackupDeletionPlan>(Some(account), Empty {})
        .await;
    let (own_backup, default_key) = backup_and_recovery(ui, account).await;
    let BackupDeletionPlan::Delete(confirmed) = plan.clone() else {
        panic!("a backup to delete: {plan:?}");
    };
    assert_eq!(json!(confirmed.version), own_backup);
    let other_key = BackupToDelete {
        public_key: Some(OTHER_BACKUP_KEY.to_owned()),
        ..confirmed.clone()
    };
    let changed = ui
        .request::<p::CryptoDeleteBackup>(Some(account), other_key)
        .await;
    assert_eq!(changed, BackupDeletion::Changed { now: plan });
    assert_eq!(
        backup_and_recovery(ui, account).await.0,
        own_backup,
        "the backup stays"
    );

    // The confirmed one is deleted. Recovery, its key and the account's
    // backup setting stay as they were, and the device stops backing up.
    let setting_path = format!("/_matrix/client/v3/user/{account}/account_data/m.key_backup");
    let setting = raw_get(ui, account, setting_path.clone()).await;
    let deleted = ui
        .request::<p::CryptoDeleteBackup>(Some(account), confirmed.clone())
        .await;
    assert_eq!(deleted, BackupDeletion::Deleted);
    let (no_backup, still) = backup_and_recovery(ui, account).await;
    assert!(no_backup.is_null(), "no key backup: {no_backup}");
    assert_eq!(still, default_key, "the recovery key stays");
    assert_eq!(
        raw_get(ui, account, setting_path).await,
        setting,
        "the setting stays"
    );
    ui.wait(backup, "the device to stop backing keys up", |r| {
        (r.value["state"] != "enabled").then_some(())
    })
    .await;
    ui.wait(session, "recovery to stay whole", |r| {
        (r.value["recovery"] == "enabled").then_some(())
    })
    .await;
    let refused = ui
        .try_request::<p::CryptoRestoreBackup>(Some(account), Empty {})
        .await
        .expect_err("no backup to restore from");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");

    // Deleted already, there is nothing to delete.
    let gone = ui
        .request::<p::CryptoDeleteBackup>(Some(account), confirmed)
        .await;
    assert_eq!(
        gone,
        BackupDeletion::Changed {
            now: BackupDeletionPlan::None
        }
    );
    let plan = ui
        .request::<p::CryptoBackupDeletionPlan>(Some(account), Empty {})
        .await;
    assert_eq!(plan, BackupDeletionPlan::None);

    // The recovery key can still be changed, with no backup.
    let new_key = ui
        .request::<p::CryptoChangeRecoveryKey>(Some(account), EnableRecoveryParams::default())
        .await;
    ui.request::<p::CryptoKeepRecoveryKey>(Some(account), change_of(&new_key))
        .await;
    recover(ui, &new_key.recovery_key)
        .await
        .expect("the changed key");

    // A backup set up again is in use and stored with recovery; there is
    // only ever one. Its key could not be saved to recovery at first: the
    // backup is made, and Settings offers to finish setting it up, also
    // after the dialog closed, which saves the key with the same backup.
    let key = RecoverParams {
        key: new_key.recovery_key.clone(),
    };
    let backup_key_path =
        format!("/_matrix/client/v3/user/{account}/account_data/m.megolm_backup.v1");
    gate.refuse_backup_key(true);
    ui.try_request::<p::CryptoSetUpBackup>(Some(account), key.clone())
        .await
        .expect_err("the backup key is not saved");
    let info = ui
        .request::<p::CryptoBackupInfo>(Some(account), Empty {})
        .await;
    assert!(info.setup_unfinished, "Settings offers to finish: {info:?}");
    let made = info.version.clone().expect("the backup was made");
    gate.refuse_backup_key(false);
    ui.request::<p::CryptoSetUpBackup>(Some(account), key.clone())
        .await;
    let info = ui
        .request::<p::CryptoBackupInfo>(Some(account), Empty {})
        .await;
    assert!(!info.setup_unfinished, "finished: {info:?}");
    assert_eq!(
        info.version.as_deref(),
        Some(made.as_str()),
        "the same backup"
    );
    let saved = raw_get(ui, account, backup_key_path).await;
    assert!(
        saved["encrypted"].is_object(),
        "the key is in recovery: {saved}"
    );
    ui.wait(backup, "the device to back keys up again", |r| {
        (r.value["state"] == "enabled").then_some(())
    })
    .await;
    let (new_backup, _) = backup_and_recovery(ui, account).await;
    assert!(new_backup.is_string(), "a new backup: {new_backup}");
    ui.wait(session, "recovery to be whole with it", |r| {
        (r.value["recovery"] == "enabled").then_some(())
    })
    .await;
    // Setting it up again on this device, as after a setup whose end was
    // lost, finishes it: still one backup.
    ui.request::<p::CryptoSetUpBackup>(Some(account), key).await;
    assert_eq!(
        backup_and_recovery(ui, account).await.0,
        new_backup,
        "one backup at a time"
    );
}

/// The public key of a key backup another client makes in the tests.
const OTHER_BACKUP_KEY: &str = "3f3HZ0yI1k1nNzpMmxGSmQ3ZRoaIvbkyXgsIQ8ADK2o";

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
    // it does not know yet would go unanswered. A row has keys as soon as the
    // homeserver has them, and says whether it is verified once the keys this
    // device holds are those.
    let devices = first.subscribe::<p::Devices>(Some(&ivan), Empty {}).await;
    first
        .wait(devices, "the first to know both devices' keys", |r| {
            (r.value["devices"]
                .as_array()?
                .iter()
                .filter(|d| d["hasKeys"] == true && d["verified"].is_boolean())
                .count()
                == 2)
                .then_some(())
        })
        .await;

    // The new device asks, and the first is told. Neither can scan a QR
    // code, so they compare emoji.
    second
        .request::<p::VerificationRequest>(Some(&ivan), RequestVerificationParams::default())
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
        .request::<p::VerificationAccept>(
            Some(&ivan),
            AcceptVerificationParams {
                flow_id: flow_id.clone(),
                can_scan: false,
            },
        )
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

    // The two verified devices verify each other again by QR code: the new
    // one asks, and scans the code of the first.
    verify_by_qr_code(
        (&mut first, first_flow),
        (&mut second, second_flow),
        false,
        &ivan,
    )
    .await;

    // Both can scan, and the device that was asked picks emoji over the
    // codes: the one that asked compares too.
    verify_by_emoji_instead((&mut second, second_flow), (&mut first, first_flow), &ivan).await;

    // A third device is verified by QR code: it asks and shows a code, which
    // the first scans. It is given the account's secrets, as by emoji.
    let third_dir = data_dir("verify-third");
    let third_backend = start(&third_dir).await;
    let mut third = Ui::connect(&third_backend);
    assert_eq!(login(&mut third, &homeserver, account).await, ivan);
    let third_session = third
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    third
        .wait(third_session, "the third device to be unverified", |r| {
            ready(r, "incomplete", false)
        })
        .await;
    let third_flow = third
        .subscribe::<p::VerificationStream>(Some(&ivan), Empty {})
        .await;
    first
        .wait(devices, "the first to list three devices", |r| {
            (r.value["devices"]
                .as_array()?
                .iter()
                .filter(|d| d["hasKeys"] == true && d["verified"].is_boolean())
                .count()
                == 3)
                .then_some(())
        })
        .await;
    verify_by_qr_code(
        (&mut third, third_flow),
        (&mut first, first_flow),
        true,
        &ivan,
    )
    .await;
    // The second device was asked too: it says that another device took
    // the request up.
    let third_request = third.replica(third_flow).value["flowId"].clone();
    second
        .wait(
            second_flow,
            "the second to say the request was answered",
            |r| {
                (r.value["flowId"] == third_request
                    && r.value["phase"] == "cancelled"
                    && r.value["endedElsewhere"] == "answered")
                    .then_some(())
            },
        )
        .await;
    third
        .wait(third_session, "the third device to be verified", |r| {
            ready(r, "enabled", true)
        })
        .await;
    read_diary(&mut third, &ivan, &room_id).await;
    drop(third);
    third_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&third_dir);

    // A code of this verification that names other keys ends it on both
    // devices, which say why, rather than waiting for another code.
    refuse_a_forged_qr_code((&mut first, first_flow), (&mut second, second_flow), &ivan).await;

    // A request that is turned down says so on both devices.
    first
        .request::<p::VerificationRequest>(Some(&ivan), RequestVerificationParams::default())
        .await;
    let again = first
        .wait(first_flow, "the second request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == false)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    second
        .wait(second_flow, "the second request to arrive", |r| {
            (r.value["flowId"] == again.as_str()
                && r.value["phase"] == "requested"
                && r.value["incoming"] == true)
                .then_some(())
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

    // From its list of devices, the first asks one new, unverified device
    // alone to verify. A command for a verification that device does not
    // show is refused; the one it shows goes through by emoji, and the new
    // device is given the account's secrets.
    let fourth_dir = data_dir("verify-fourth");
    let fourth_backend = start(&fourth_dir).await;
    let mut fourth = Ui::connect(&fourth_backend);
    assert_eq!(login(&mut fourth, &homeserver, account).await, ivan);
    let fourth_session = fourth
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    fourth
        .wait(fourth_session, "the fourth device to be unverified", |r| {
            ready(r, "incomplete", false)
        })
        .await;
    let fourth_devices = fourth.subscribe::<p::Devices>(Some(&ivan), Empty {}).await;
    let fourth_id = fourth
        .wait(fourth_devices, "the fourth device's own ID", |r| {
            r.value["devices"]
                .as_array()?
                .iter()
                .find(|d| d["current"] == true)
                .and_then(|d| d["deviceId"].as_str().map(str::to_owned))
        })
        .await;
    let fourth_flow = fourth
        .subscribe::<p::VerificationStream>(Some(&ivan), Empty {})
        .await;
    first
        .wait(devices, "the first to list the fourth device's keys", |r| {
            r.value["devices"]
                .as_array()?
                .iter()
                .any(|d| {
                    d["deviceId"] == fourth_id.as_str()
                        && d["hasKeys"] == true
                        && d["verified"].is_boolean()
                })
                .then_some(())
        })
        .await;
    first
        .request::<p::CryptoRequestDeviceVerification>(
            Some(&ivan),
            RequestDeviceVerificationParams {
                device_id: fourth_id.clone(),
                can_scan: false,
                replaces: None,
            },
        )
        .await;
    let asked = fourth
        .wait(fourth_flow, "the fourth to be asked", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == true)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    first
        .wait(first_flow, "the request to the fourth to be out", |r| {
            (r.value["flowId"] == asked.as_str() && r.value["incoming"] == false).then_some(())
        })
        .await;
    let refused = fourth
        .try_request::<p::VerificationAccept>(
            Some(&ivan),
            AcceptVerificationParams {
                flow_id: again.clone(),
                can_scan: false,
            },
        )
        .await
        .expect_err("no accepting a verification that is not shown");
    assert_eq!(refused.code, ErrorCode::NotFound, "{refused:?}");
    fourth
        .request::<p::VerificationAccept>(
            Some(&ivan),
            AcceptVerificationParams {
                flow_id: asked.clone(),
                can_scan: false,
            },
        )
        .await;
    let on_first = first.wait(first_flow, "emoji on the first", emojis).await;
    let on_fourth = fourth
        .wait(fourth_flow, "emoji on the fourth", emojis)
        .await;
    assert_eq!(on_first, on_fourth);
    let asked_flow = || VerificationParams {
        flow_id: asked.clone(),
    };
    fourth
        .request::<p::VerificationConfirm>(Some(&ivan), asked_flow())
        .await;
    first
        .request::<p::VerificationConfirm>(Some(&ivan), asked_flow())
        .await;
    first.wait(first_flow, "the first to be done", done).await;
    fourth
        .wait(fourth_flow, "the fourth to be done", done)
        .await;
    fourth
        .wait(fourth_session, "the fourth device to be verified", |r| {
            ready(r, "enabled", true)
        })
        .await;
    fourth.request::<p::AuthLogout>(Some(&ivan), Empty {}).await;
    drop(fourth);
    fourth_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&fourth_dir);

    // The first resets the account's identity while it compares emoji with
    // the second. What the two compared is no longer the account's identity:
    // the verification ends on both without going through, and the second is
    // not verified by the new identity, nor given its secrets.
    let shown_before = first.replica(first_flow).value["flowId"].clone();
    second
        .request::<p::VerificationRequest>(Some(&ivan), RequestVerificationParams::default())
        .await;
    let overtaken = first
        .wait(first_flow, "the request the reset overtakes", |r| {
            (r.value["phase"] == "requested"
                && r.value["incoming"] == true
                && r.value["flowId"] != shown_before)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    first
        .request::<p::VerificationAccept>(
            Some(&ivan),
            AcceptVerificationParams {
                flow_id: overtaken.clone(),
                can_scan: false,
            },
        )
        .await;
    first
        .wait(first_flow, "emoji before the reset", emojis)
        .await;
    second
        .wait(second_flow, "emoji before the reset", emojis)
        .await;
    let new_key = answer_passwords::<p::CryptoResetIdentity>(
        &mut first,
        &ivan,
        ResetIdentityParams {
            passphrase: None,
            ..Default::default()
        },
        &[account.password.as_str()],
    )
    .await
    .expect("the reset with the password")
    .0;
    let overtaken_flow = || VerificationParams {
        flow_id: overtaken.clone(),
    };
    // Each says that the emoji match, as a user who did not notice would;
    // either may be refused, the verification having ended.
    let _ = second
        .try_request::<p::VerificationConfirm>(Some(&ivan), overtaken_flow())
        .await;
    let _ = first
        .try_request::<p::VerificationConfirm>(Some(&ivan), overtaken_flow())
        .await;
    let ended = |r: &support::Replica| {
        assert_ne!(
            r.value["phase"], "done",
            "a verification the reset overtook went through"
        );
        (r.value["flowId"] == overtaken.as_str() && r.value["phase"] == "cancelled").then_some(())
    };
    first
        .wait(
            first_flow,
            "the first to end the overtaken verification",
            ended,
        )
        .await;
    second
        .wait(
            second_flow,
            "the second to end the overtaken verification",
            ended,
        )
        .await;
    keep_key(&mut first, &ivan, &new_key).await;
    let second_session = second
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    second
        .wait(second_session, "the second to need verifying again", |r| {
            (r.value["verified"] == false && r.value["identityReplaced"] == true).then_some(())
        })
        .await;
    // Nothing the first holds of the new identity reached the second.
    let second_status = second
        .request::<p::CryptoBackupInfo>(Some(&ivan), Empty {})
        .await;
    assert_ne!(
        second_status.key_matches,
        Some(true),
        "the second holds the new backup's key"
    );
    second.unsubscribe(second_session);

    // A device signs out while its confirmation of the emoji, the last
    // step, is on its way to the first, which confirmed already: the first
    // does not verify it, and the device that signs in next in the same app
    // holds nothing of that verification: no verification shown, no trust,
    // no secrets.
    let gate = UploadGate::start(&homeserver).await;
    let fifth_dir = data_dir("verify-fifth");
    let fifth_backend = start(&fifth_dir).await;
    let mut fifth = Ui::connect(&fifth_backend);
    assert_eq!(login(&mut fifth, &gate.url, account).await, ivan);
    let fifth_session = fifth
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    let fifth_id = fifth
        .wait(
            fifth_session,
            "the fifth device to know the identity",
            |r| {
                ready(r, "incomplete", false)?;
                r.value["deviceId"].as_str().map(str::to_owned)
            },
        )
        .await;
    fifth.unsubscribe(fifth_session);
    let fifth_flow = fifth
        .subscribe::<p::VerificationStream>(Some(&ivan), Empty {})
        .await;
    first
        .wait(
            devices,
            "the first to list the device that signs out",
            |r| {
                r.value["devices"]
                    .as_array()?
                    .iter()
                    .any(|d| {
                        d["deviceId"] == fifth_id.as_str()
                            && d["hasKeys"] == true
                            && d["verified"].is_boolean()
                    })
                    .then_some(())
            },
        )
        .await;
    let shown_before = first.replica(first_flow).value["flowId"].clone();
    fifth
        .request::<p::VerificationRequest>(Some(&ivan), RequestVerificationParams::default())
        .await;
    let leaving = first
        .wait(
            first_flow,
            "the request of the device that signs out",
            |r| {
                (r.value["phase"] == "requested"
                    && r.value["incoming"] == true
                    && r.value["flowId"] != shown_before)
                    .then(|| r.value["flowId"].as_str().map(str::to_owned))
                    .flatten()
            },
        )
        .await;
    let leaving_flow = || VerificationParams {
        flow_id: leaving.clone(),
    };
    first
        .request::<p::VerificationAccept>(
            Some(&ivan),
            AcceptVerificationParams {
                flow_id: leaving.clone(),
                can_scan: false,
            },
        )
        .await;
    first
        .wait(first_flow, "emoji with the device that signs out", emojis)
        .await;
    fifth
        .wait(fifth_flow, "emoji before signing out", emojis)
        .await;
    first
        .request::<p::VerificationConfirm>(Some(&ivan), leaving_flow())
        .await;
    fifth.pump(std::time::Duration::from_secs(2)).await;
    gate.hold_verification(true);
    let confirming = fifth.start::<p::VerificationConfirm>(Some(&ivan), leaving_flow());
    gate.wait_verification_held(1).await;
    fifth.request::<p::AuthLogout>(Some(&ivan), Empty {}).await;
    let _ = fifth.answer::<p::VerificationConfirm>(confirming).await;
    gate.hold_verification(false);
    assert_eq!(login(&mut fifth, &gate.url, account).await, ivan);
    let fifth_session = fifth
        .subscribe::<p::SessionStream>(Some(&ivan), Empty {})
        .await;
    fifth
        .wait(fifth_session, "the new session to be unverified", |r| {
            ready(r, "incomplete", false)
        })
        .await;
    let fifth_flow = fifth
        .subscribe::<p::VerificationStream>(Some(&ivan), Empty {})
        .await;
    let mut waited = std::time::Duration::ZERO;
    while waited < std::time::Duration::from_secs(5) {
        first.pump(std::time::Duration::from_millis(500)).await;
        fifth.pump(std::time::Duration::from_millis(500)).await;
        waited += std::time::Duration::from_secs(1);
        assert_ne!(
            first.replica(first_flow).value["phase"],
            "done",
            "the first verified the device that signed out"
        );
    }
    let shown = &fifth.replica(fifth_flow).value;
    assert!(
        shown.is_null() || shown["flowId"] != leaving.as_str(),
        "the new session shows the old verification: {shown}"
    );
    assert_eq!(fifth.replica(fifth_session).value["verified"], false);
    let fifth_status = fifth
        .request::<p::CryptoBackupInfo>(Some(&ivan), Empty {})
        .await;
    assert_ne!(
        fifth_status.key_matches,
        Some(true),
        "the new session holds the backup's key"
    );
    // The first waits for an answer that never comes, until the user gives
    // up on it.
    first
        .request::<p::VerificationCancel>(
            Some(&ivan),
            CancelVerificationParams {
                flow_id: leaving.clone(),
                mismatch: false,
            },
        )
        .await;
    first
        .wait(first_flow, "the first to end the verification", |r| {
            (r.value["flowId"] == leaving.as_str() && r.value["phase"] == "cancelled").then_some(())
        })
        .await;
    fifth.request::<p::AuthLogout>(Some(&ivan), Empty {}).await;
    drop(fifth);
    fifth_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&fifth_dir);

    // A request still waiting for its answer when its device logs out goes
    // with the account: what follows it holds the client.
    second
        .request::<p::VerificationRequest>(Some(&ivan), RequestVerificationParams::default())
        .await;
    first
        .wait(first_flow, "the last request to arrive", |r| {
            (r.value["phase"] == "requested"
                && r.value["incoming"] == true
                && r.value["flowId"] != again.as_str())
            .then_some(())
        })
        .await;

    // A device that verified another lets go of its stores when it logs
    // out, and so do both once their backends are gone: the client the
    // verification held stayed alive, its stores open, until the process
    // ended.
    second.request::<p::AuthLogout>(Some(&ivan), Empty {}).await;
    support::assert_closed(&second_dir, "the second device logged out").await;
    drop(first);
    drop(second);
    first_backend.shutdown().await;
    second_backend.shutdown().await;
    drop(first_backend);
    drop(second_backend);
    support::assert_closed(&first_dir, "the first device shut down").await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// Reads a QR code the way a camera would: drawn four pixels a module, with
/// a light margin, and decoded from the picture.
fn scan(code: &serde_json::Value) -> Vec<u8> {
    const SCALE: usize = 4;
    const MARGIN: usize = 4;
    let width = code["width"].as_u64().expect("the code's width") as usize;
    let modules = code["modules"]
        .as_str()
        .expect("the code's modules")
        .as_bytes();
    assert_eq!(modules.len(), width * width, "{code}");
    let side = (width + 2 * MARGIN) * SCALE;
    let mut picture = rqrr::PreparedImage::prepare_from_greyscale(side, side, |x, y| {
        let (x, y) = (x / SCALE, y / SCALE);
        let inside = (MARGIN..MARGIN + width).contains(&x) && (MARGIN..MARGIN + width).contains(&y);
        if inside && modules[(y - MARGIN) * width + (x - MARGIN)] == b'1' {
            0
        } else {
            255
        }
    });
    let grids = picture.detect_grids();
    assert_eq!(grids.len(), 1, "one code in the picture");
    let mut data = Vec::new();
    grids[0].decode_to(&mut data).expect("a readable code");
    data
}

/// The scanner asks, and scans the shower's code with its two keys swapped,
/// as a device standing between the two would show it. Both offer to scan,
/// so the scanner shows a code too, which must not bring the verification
/// back once it stopped.
async fn refuse_a_forged_qr_code(
    (shower, shower_flow): (&mut Ui, u32),
    (scanner, scanner_flow): (&mut Ui, u32),
    ivan: &str,
) {
    scanner
        .request::<p::VerificationRequest>(
            Some(ivan),
            RequestVerificationParams {
                can_scan: true,
                replaces: None,
            },
        )
        .await;
    let flow_id = scanner
        .wait(scanner_flow, "the forged request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == false)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    shower
        .wait(shower_flow, "the forged request to arrive", |r| {
            (r.value["flowId"] == flow_id.as_str() && r.value["incoming"] == true).then_some(())
        })
        .await;
    shower
        .request::<p::VerificationAccept>(
            Some(ivan),
            AcceptVerificationParams {
                flow_id: flow_id.clone(),
                can_scan: true,
            },
        )
        .await;
    let code = shower
        .wait(shower_flow, "the code to forge", |r| {
            (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "ready")
                .then(|| r.value.get("qrCode").cloned())
                .flatten()
        })
        .await;
    scanner
        .wait(scanner_flow, "the scanner to offer scanning", |r| {
            (r.value["flowId"] == flow_id.as_str() && r.value["canScan"] == true).then_some(())
        })
        .await;

    // "MATRIX", the version, the mode, the flow's length and the flow come
    // before the two keys. Swapped, they are still keys, but not the ones
    // this verification is about. (Flipping a bit of one could leave bytes
    // that are no key at all, a code that is refused without stopping.)
    let mut data = scan(&code);
    let flow_length = u16::from_be_bytes([data[8], data[9]]) as usize;
    let keys = 10 + flow_length;
    let (first, second) = data[keys..keys + 64].split_at_mut(32);
    first.swap_with_slice(second);
    let refused = scanner
        .try_request::<p::VerificationScan>(
            Some(ivan),
            ScanVerificationParams {
                flow_id: flow_id.clone(),
                data,
            },
        )
        .await
        .expect_err("a code with other keys");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");
    eprintln!("the forged code was refused: {}", refused.message);

    let mismatched = |here: bool| {
        let flow_id = flow_id.clone();
        move |r: &support::Replica| {
            (r.value["flowId"] == flow_id.as_str()
                && r.value["phase"] == "cancelled"
                && r.value["cancelledHere"] == here
                && r.value["keysMismatched"] == true)
                .then_some(())
        }
    };
    let stopped = tokio::time::timeout(
        std::time::Duration::from_secs(30),
        scanner.wait(scanner_flow, "the scanner to stop", mismatched(true)),
    )
    .await;
    assert!(
        stopped.is_ok(),
        "the scanner did not stop: {}",
        scanner.replica(scanner_flow).value
    );
    shower
        .wait(shower_flow, "the shower to be told", mismatched(false))
        .await;
    // The code the scanner showed does not bring it back.
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    // A reply comes after every update sent before it.
    scanner
        .request::<p::AppHello>(
            None,
            HelloParams {
                protocol_version: PROTOCOL_VERSION,
            },
        )
        .await;
    let after = scanner.replica(scanner_flow).value.clone();
    assert_eq!(after["phase"], "cancelled", "{after}");
}

/// Two devices of the account that can both scan verify each other, and the
/// one that was asked picks emoji over the QR codes.
async fn verify_by_emoji_instead(
    (asker, asker_flow): (&mut Ui, u32),
    (asked, asked_flow): (&mut Ui, u32),
    ivan: &str,
) {
    asker
        .request::<p::VerificationRequest>(
            Some(ivan),
            RequestVerificationParams {
                can_scan: true,
                replaces: None,
            },
        )
        .await;
    let flow_id = asker
        .wait(asker_flow, "the request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == false)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    asked
        .wait(asked_flow, "the request to arrive", |r| {
            (r.value["flowId"] == flow_id.as_str()
                && r.value["phase"] == "requested"
                && r.value["incoming"] == true)
                .then_some(())
        })
        .await;
    asked
        .request::<p::VerificationAccept>(
            Some(ivan),
            AcceptVerificationParams {
                flow_id: flow_id.clone(),
                can_scan: true,
            },
        )
        .await;

    // Both show a code and offer to scan; neither starts comparing emoji.
    let choosing = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str()
            && r.value["phase"] == "ready"
            && r.value["canScan"] == true
            && r.value.get("qrCode").is_some_and(|code| !code.is_null()))
        .then_some(())
    };
    asked
        .wait(asked_flow, "the asked device to offer both", choosing)
        .await;
    asker
        .wait(asker_flow, "the asking device to offer both", choosing)
        .await;

    let flow = || VerificationParams {
        flow_id: flow_id.clone(),
    };
    asked
        .request::<p::VerificationStartSas>(Some(ivan), flow())
        .await;
    let emojis = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "compare")
            .then(|| r.value["emojis"].clone())
    };
    let on_asked = asked
        .wait(asked_flow, "emoji on the asked device", emojis)
        .await;
    let on_asker = asker
        .wait(asker_flow, "emoji on the asking device", emojis)
        .await;
    assert_eq!(on_asked.as_array().map(Vec::len), Some(7), "{on_asked}");
    assert_eq!(on_asked, on_asker);
    assert!(
        asker
            .replica(asker_flow)
            .value
            .get("qrCode")
            .is_none_or(|c| c.is_null())
    );

    asker
        .request::<p::VerificationConfirm>(Some(ivan), flow())
        .await;
    asked
        .request::<p::VerificationConfirm>(Some(ivan), flow())
        .await;
    let done = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "done").then_some(())
    };
    asked
        .wait(asked_flow, "the asked device to be done", done)
        .await;
    asker
        .wait(asker_flow, "the asking device to be done", done)
        .await;
}

/// Two devices of the account verify each other by QR code: the scanner
/// reads the code the shower shows, and the shower says that the scan
/// worked. Either may ask; each says that it can scan only if it is the
/// scanner.
async fn verify_by_qr_code(
    (shower, shower_flow): (&mut Ui, u32),
    (scanner, scanner_flow): (&mut Ui, u32),
    shower_asks: bool,
    ivan: &str,
) {
    let (asker, asker_flow, answerer, answerer_flow) = if shower_asks {
        (&mut *shower, shower_flow, &mut *scanner, scanner_flow)
    } else {
        (&mut *scanner, scanner_flow, &mut *shower, shower_flow)
    };
    asker
        .request::<p::VerificationRequest>(
            Some(ivan),
            RequestVerificationParams {
                can_scan: !shower_asks,
                replaces: None,
            },
        )
        .await;
    // Known by the asker's flow: the answerer's stream may still hold an
    // earlier request it has not been read past.
    let flow_id = asker
        .wait(asker_flow, "the QR request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["incoming"] == false)
                .then(|| r.value["flowId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    answerer
        .wait(answerer_flow, "the QR request to arrive", |r| {
            (r.value["flowId"] == flow_id.as_str()
                && r.value["phase"] == "requested"
                && r.value["incoming"] == true)
                .then_some(())
        })
        .await;
    answerer
        .request::<p::VerificationAccept>(
            Some(ivan),
            AcceptVerificationParams {
                flow_id: flow_id.clone(),
                can_scan: shower_asks,
            },
        )
        .await;

    // The shower shows a code, which the scanner can scan; the scanner has
    // none to show the shower, which cannot scan. Neither starts comparing
    // emoji: the user picks.
    let code = shower
        .wait(shower_flow, "the shower to show a code", |r| {
            (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "ready")
                .then(|| r.value.get("qrCode").cloned())
                .flatten()
        })
        .await;
    assert_eq!(shower.replica(shower_flow).value["canScan"], false);
    scanner
        .wait(scanner_flow, "the scanner to offer scanning", |r| {
            (r.value["flowId"] == flow_id.as_str()
                && r.value["phase"] == "ready"
                && r.value["canScan"] == true)
                .then_some(())
        })
        .await;
    assert!(scanner.replica(scanner_flow).value.get("qrCode").is_none());

    // A code of something else is refused, and changes nothing.
    let refused = scanner
        .try_request::<p::VerificationScan>(
            Some(ivan),
            ScanVerificationParams {
                flow_id: flow_id.clone(),
                data: b"not a verification".to_vec(),
            },
        )
        .await
        .expect_err("a code of something else");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");

    // The scanner scans the code and waits for the shower to say that it
    // worked, which the shower is asked.
    let data = scan(&code);
    assert!(data.starts_with(b"MATRIX"), "{data:?}");
    scanner
        .request::<p::VerificationScan>(
            Some(ivan),
            ScanVerificationParams {
                flow_id: flow_id.clone(),
                data,
            },
        )
        .await;
    scanner
        .wait(scanner_flow, "the scanner to wait for the shower", |r| {
            (r.value["phase"] == "confirmed" && r.value["scanned"] == "theirs").then_some(())
        })
        .await;
    shower
        .wait(shower_flow, "the shower to be asked about the scan", |r| {
            (r.value["phase"] == "compare" && r.value["scanned"] == "ours").then_some(())
        })
        .await;
    assert!(shower.replica(shower_flow).value.get("emojis").is_none());
    assert!(shower.replica(shower_flow).value.get("qrCode").is_none());
    shower
        .request::<p::VerificationConfirm>(
            Some(ivan),
            VerificationParams {
                flow_id: flow_id.clone(),
            },
        )
        .await;
    let done = |r: &support::Replica| {
        (r.value["flowId"] == flow_id.as_str() && r.value["phase"] == "done").then_some(())
    };
    shower
        .wait(shower_flow, "the shower to be done by QR code", done)
        .await;
    scanner
        .wait(scanner_flow, "the scanner to be done by QR code", done)
        .await;
}

/// The keys of an encrypted room's history go with an invite (MSC4268): the
/// invitee reads what was written before they were invited, and each such
/// message names who shared its keys. A message written after they joined
/// names nobody. When the keys cannot be delivered, the invite stands, says
/// so, and they can be shared again.
#[tokio::test(flavor = "multi_thread")]
async fn an_invite_shares_the_keys_of_the_history() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Accounts no other test signs in to: a new device of an account may set
    // up its identity at any moment, which leaves a device of this test
    // unable to share keys.
    assert!(accounts.len() >= 12, "this test needs a twelfth account");
    // Ivan's client goes through a proxy that can refuse the to-device
    // messages that carry keys.
    let refuse_keys = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = {
        let refuse_keys = refuse_keys.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.method == "PUT"
                && seen.path.contains("/sendToDevice/m.room.encrypted/")
                && refuse_keys.load(std::sync::atomic::Ordering::SeqCst)
            {
                // A refusal the client does not retry, so that the invite
                // returns at once.
                Verdict::Answer(
                    403,
                    json!({ "errcode": "M_FORBIDDEN", "error": "refused by the test" }),
                )
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("keys-with-invite");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let ivan = login(&mut ui, &proxy.url, &accounts[10]).await;
    let olga = login(&mut ui, &homeserver, &accounts[11]).await;
    // Keys are shared only by a device of a cross-signed identity, and only
    // with the devices the invitee's identity signed.
    hold_the_identity(&mut ui, &ivan, &accounts[10].password).await;
    hold_the_identity(&mut ui, &olga, &accounts[11].password).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&ivan),
            CreateRoomParams {
                request: json!({
                    "name": "Field notes",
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
    let ivan_rooms = ui.subscribe::<p::Rooms>(Some(&ivan), Empty {}).await;
    ui.wait(ivan_rooms, "the encrypted room", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let ivan_timeline = ui
        .subscribe::<p::Timeline>(Some(&ivan), live_timeline(&room_id))
        .await;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    for body in ["the creek rose overnight", "moss on the north side"] {
        ui.request::<p::TimelineSend>(Some(&ivan), send(body)).await;
    }
    ui.wait(ivan_timeline, "both notes to be sent", |r| {
        let sent = messages(&r.list)
            .iter()
            .filter(|(item, _)| item["eventId"].is_string())
            .count();
        (sent == 2).then_some(())
    })
    .await;
    // The inviter's own messages were never shared with them.
    assert!(
        messages(&ui.replica(ivan_timeline).list)
            .iter()
            .all(|(item, _)| item.get("keyForwarder").is_none())
    );

    let invited = ui
        .request::<p::RoomInvite>(
            Some(&ivan),
            MemberActionParams {
                room_id: room_id.clone(),
                user_id: olga.clone(),
                reason: Some("to read the notes".to_owned()),
            },
        )
        .await;
    assert!(
        matches!(invited.history, Some(p::rooms::HistoryShare::Sent { devices }) if devices >= 1),
        "{invited:?}"
    );
    let olga_rooms = ui.subscribe::<p::Rooms>(Some(&olga), Empty {}).await;
    // The invite carries its reason.
    ui.wait(olga_rooms, "the invite", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| {
                room["membership"] == "invited" && room["inviteReason"] == "to read the notes"
            })
            .map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&olga),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let olga_timeline = ui
        .subscribe::<p::Timeline>(Some(&olga), live_timeline(&room_id))
        .await;
    let readable = |r: &support::Replica| {
        let notes: Vec<_> = messages(&r.list)
            .into_iter()
            .filter(|(_, body)| {
                ["the creek rose overnight", "moss on the north side"].contains(body)
            })
            .map(|(item, _)| item.clone())
            .collect();
        (notes.len() == 2).then_some(notes)
    };
    let notes = tokio::time::timeout(PATIENCE, async {
        loop {
            if let Some(notes) = readable(ui.replica(olga_timeline)) {
                break notes;
            }
            ui.request::<p::TimelinePaginate>(
                Some(&olga),
                PaginateParams {
                    room_id: room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    dir: Direction::Back,
                    count: 20,
                },
            )
            .await;
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                ui.wait(olga_timeline, "the notes to be readable", readable),
            )
            .await;
        }
    })
    .await
    .expect("the notes written before the invite to be readable");
    for note in &notes {
        assert_eq!(note["keyForwarder"]["userId"], ivan.as_str(), "{note}");
    }

    // A message written once both are in the room is readable. It may use
    // the session the bundle carried: then its keys count as shared or as
    // Ivan's own depending on which reached Olga's device first.
    ui.request::<p::TimelineSend>(Some(&ivan), send("bring boots"))
        .await;
    ui.wait(olga_timeline, "the new message", |r| {
        messages(&r.list)
            .iter()
            .find(|(_, body)| *body == "bring boots")
            .map(|_| ())
    })
    .await;

    // Nothing is shared from a room whose history is now for members only,
    // even what was written while it was shared: the invitee is shown that
    // message by the homeserver, but cannot read it.
    let closed = ui
        .request::<p::RoomCreate>(
            Some(&ivan),
            CreateRoomParams {
                request: json!({
                    "name": "Closed notes",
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
    ui.wait(ivan_rooms, "the closed room", |r| {
        r.keyed
            .get(&closed)
            .filter(|room| room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let closed_timeline = ui
        .subscribe::<p::Timeline>(Some(&ivan), live_timeline(&closed))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&ivan),
        SendParams {
            room_id: closed.clone(),
            ..send("written while shared")
        },
    )
    .await;
    ui.wait(closed_timeline, "the message to be sent", |r| {
        messages(&r.list)
            .iter()
            .any(|(item, body)| *body == "written while shared" && item["eventId"].is_string())
            .then_some(())
    })
    .await;
    ui.request::<p::RoomSetState>(
        Some(&ivan),
        SetStateParams {
            room_id: closed.clone(),
            event_type: "m.room.history_visibility".to_owned(),
            state_key: String::new(),
            content: json!({ "history_visibility": "joined" }),
        },
    )
    .await;
    // The inviter's own client knows of the change before it invites.
    let closed_details = ui
        .subscribe::<p::RoomStream>(
            Some(&ivan),
            RoomParams {
                room_id: closed.clone(),
            },
        )
        .await;
    ui.wait(closed_details, "history for members only", |r| {
        (r.value["historyVisibility"] == "joined").then_some(())
    })
    .await;
    ui.request::<p::RoomInvite>(
        Some(&ivan),
        MemberActionParams {
            room_id: closed.clone(),
            user_id: olga.clone(),
            reason: None,
        },
    )
    .await;
    ui.wait(olga_rooms, "the second invite", |r| {
        r.keyed
            .get(&closed)
            .filter(|room| room["membership"] == "invited")
            .map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&olga),
        JoinParams {
            id_or_alias: closed.clone(),
            via: vec![],
        },
    )
    .await;
    let olga_closed = ui
        .subscribe::<p::Timeline>(Some(&olga), live_timeline(&closed))
        .await;
    let unreadable = |r: &support::Replica| {
        r.list
            .iter()
            .any(|item| item["body"]["t"] == "utd")
            .then_some(())
    };
    tokio::time::timeout(PATIENCE, async {
        loop {
            if unreadable(ui.replica(olga_closed)).is_some() {
                break;
            }
            ui.request::<p::TimelinePaginate>(
                Some(&olga),
                PaginateParams {
                    room_id: closed.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    dir: Direction::Back,
                    count: 20,
                },
            )
            .await;
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                ui.wait(olga_closed, "the message, unreadable", unreadable),
            )
            .await;
        }
    })
    .await
    .expect("the message written while shared to be shown");
    // Keys shared with an invite arrive within seconds, as above.
    tokio::time::sleep(std::time::Duration::from_secs(10)).await;
    assert!(
        messages(&ui.replica(olga_closed).list)
            .iter()
            .all(|(_, body)| *body != "written while shared")
    );

    // An invite whose keys could not be delivered stands and says so, and
    // sharing again delivers them.
    let late = ui
        .request::<p::RoomCreate>(
            Some(&ivan),
            CreateRoomParams {
                request: json!({
                    "name": "Late notes",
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
    ui.wait(ivan_rooms, "the late room", |r| {
        r.keyed
            .get(&late)
            .filter(|room| room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let late_timeline = ui
        .subscribe::<p::Timeline>(Some(&ivan), live_timeline(&late))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&ivan),
        SendParams {
            room_id: late.clone(),
            ..send("the bridge is out")
        },
    )
    .await;
    ui.wait(late_timeline, "the late note to be sent", |r| {
        messages(&r.list)
            .iter()
            .any(|(item, body)| *body == "the bridge is out" && item["eventId"].is_string())
            .then_some(())
    })
    .await;
    refuse_keys.store(true, std::sync::atomic::Ordering::SeqCst);
    let invited = ui
        .request::<p::RoomInvite>(
            Some(&ivan),
            MemberActionParams {
                room_id: late.clone(),
                user_id: olga.clone(),
                reason: None,
            },
        )
        .await;
    assert!(
        matches!(invited.history, Some(p::rooms::HistoryShare::Failed { .. })),
        "{invited:?}"
    );
    ui.wait(olga_rooms, "the invite whose keys were refused", |r| {
        r.keyed
            .get(&late)
            .filter(|room| room["membership"] == "invited")
            .map(|_| ())
    })
    .await;
    refuse_keys.store(false, std::sync::atomic::Ordering::SeqCst);
    let shared = ui
        .request::<p::RoomShareHistory>(
            Some(&ivan),
            MemberParams {
                room_id: late.clone(),
                user_id: olga.clone(),
            },
        )
        .await;
    assert!(
        matches!(shared, p::rooms::HistoryShare::Sent { devices } if devices >= 1),
        "{shared:?}"
    );
    // While the homeserver says Olga is invited, sharing again sends them
    // again: nothing binds a share to one attempt.
    let again = ui
        .request::<p::RoomShareHistory>(
            Some(&ivan),
            MemberParams {
                room_id: late.clone(),
                user_id: olga.clone(),
            },
        )
        .await;
    assert!(
        matches!(again, p::rooms::HistoryShare::Sent { devices } if devices >= 1),
        "{again:?}"
    );
    ui.request::<p::RoomJoin>(
        Some(&olga),
        JoinParams {
            id_or_alias: late.clone(),
            via: vec![],
        },
    )
    .await;
    let olga_late = ui
        .subscribe::<p::Timeline>(Some(&olga), live_timeline(&late))
        .await;
    let late_readable = |r: &support::Replica| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "the bridge is out")
            .then_some(())
    };
    tokio::time::timeout(PATIENCE, async {
        loop {
            if late_readable(ui.replica(olga_late)).is_some() {
                break;
            }
            ui.request::<p::TimelinePaginate>(
                Some(&olga),
                PaginateParams {
                    room_id: late.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    dir: Direction::Back,
                    count: 20,
                },
            )
            .await;
            let _ = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                ui.wait(olga_late, "the late note to be readable", late_readable),
            )
            .await;
        }
    })
    .await
    .expect("the note to be readable once its keys were shared again");

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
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
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": format!("entry {entry}") }),
                event_type: None,
                reply_to: None,
                txn_id: None,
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

/// The account's own name and picture follow a change made on another
/// device, without a restart.
///
/// Use a dedicated account because a profile change sends a member event
/// into every room the account has joined. The other tests of that account
/// take it in turn (`SIXTEENTH_ACCOUNT`).
#[tokio::test(flavor = "multi_thread")]
async fn the_profile_follows_a_change_made_elsewhere() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = accounts
        .get(15)
        .expect("this test needs a dedicated sixteenth account");
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let here_dir = data_dir("profile-here");
    let there_dir = data_dir("profile-there");
    let here_backend = start(&here_dir).await;
    let (there_backend, there_host) = start_with_host(&there_dir).await;
    let mut here = Ui::connect(&here_backend);
    let mut there = Ui::connect(&there_backend);
    let me = login(&mut here, &homeserver, account).await;
    assert_eq!(login(&mut there, &homeserver, account).await, me);

    // This device starts again on its stores, as after a restart.
    drop(here);
    here_backend.shutdown().await;
    let here_backend = start(&here_dir).await;
    let mut here = Ui::connect(&here_backend);

    // A room, so that the change has somewhere to show, made just before the
    // change: this device may first hear of the room with the new name.
    let summaries = here.subscribe::<p::Accounts>(None, Empty {}).await;
    there
        .request::<p::RoomCreate>(
            Some(&me),
            CreateRoomParams {
                request: json!({ "name": "Masthead" }),
            },
        )
        .await;

    // A new name on the other device.
    let name = format!("Profile {}", dirac_core::util::random_id());
    there
        .request::<p::ProfileSetDisplayName>(
            Some(&me),
            SetDisplayNameParams {
                display_name: name.clone(),
            },
        )
        .await;
    here.wait(summaries, "the name set elsewhere", |r| {
        (r.keyed.get(&me)?["displayName"] == name.as_str()).then_some(())
    })
    .await;

    // And a picture.
    there_host.put_file("face", b"not really a face".to_vec());
    let picture = there
        .request::<p::MediaUpload>(
            Some(&me),
            UploadParams {
                file: FileRef {
                    id: "face".to_owned(),
                },
                mime_type: "image/png".to_owned(),
                progress: None,
            },
        )
        .await;
    there
        .request::<p::ProfileSetAvatar>(
            Some(&me),
            SetAvatarParams {
                url: Some(picture.url.clone()),
            },
        )
        .await;
    here.wait(summaries, "the picture set elsewhere", |r| {
        let summary = r.keyed.get(&me)?;
        (summary["avatarUrl"] == picture.url.as_str() && summary["displayName"] == name.as_str())
            .then_some(())
    })
    .await;

    drop(here);
    drop(there);
    here_backend.shutdown().await;
    there_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&here_dir);
    let _ = std::fs::remove_dir_all(&there_dir);
}

/// The account's own profile is read when asked (`profile.refresh`, as the
/// Account settings ask when they open): in no room, a change made on
/// another device reaches this one only so, on a homeserver that does not
/// tell the sync of it.
#[tokio::test(flavor = "multi_thread")]
async fn a_roomless_account_reads_its_profile_when_asked() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = accounts
        .get(15)
        .expect("this test needs a dedicated sixteenth account");
    let _turn = SIXTEENTH_ACCOUNT.lock().await;
    let here_dir = data_dir("roomless-here");
    let there_dir = data_dir("roomless-there");
    let here_backend = start(&here_dir).await;
    let there_backend = start(&there_dir).await;
    let mut there = Ui::connect(&there_backend);
    let me = login(&mut there, &homeserver, account).await;

    // In no room: those earlier runs left it in are left and forgotten.
    let raw = |method: &str, path: String| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body: Some(json!({})),
    };
    let joined = there
        .request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                body: None,
                ..raw("GET", "/_matrix/client/v3/joined_rooms".to_owned())
            },
        )
        .await;
    for room_id in joined["joined_rooms"].as_array().into_iter().flatten() {
        let room_id = room_id.as_str().expect("a room ID");
        for step in ["leave", "forget"] {
            there
                .request::<p::RawRequest>(
                    Some(&me),
                    raw("POST", format!("/_matrix/client/v3/rooms/{room_id}/{step}")),
                )
                .await;
        }
    }

    let mut here = Ui::connect(&here_backend);
    assert_eq!(login(&mut here, &homeserver, account).await, me);
    let summaries = here.subscribe::<p::Accounts>(None, Empty {}).await;
    let name = format!("Roomless {}", dirac_core::util::random_id());
    there
        .request::<p::ProfileSetDisplayName>(
            Some(&me),
            SetDisplayNameParams {
                display_name: name.clone(),
            },
        )
        .await;
    here.request::<p::ProfileRefresh>(Some(&me), Empty {}).await;
    here.wait(summaries, "the name read when asked", |r| {
        (r.keyed.get(&me)?["displayName"] == name.as_str()).then_some(())
    })
    .await;

    drop(here);
    drop(there);
    here_backend.shutdown().await;
    there_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&here_dir);
    let _ = std::fs::remove_dir_all(&there_dir);
}

/// A direct chat names the person it is with: the member who has been in it
/// longest, also when `m.direct` lists somebody else for it.
#[tokio::test(flavor = "multi_thread")]
async fn a_direct_chat_names_the_member_it_is_with() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 6, "this test needs six accounts");
    let friend_dir = data_dir("partner-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[3]).await;
    let dir = data_dir("partner");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    // The unread suite writes its own complete m.direct on account 2.
    let me = login(&mut ui, &homeserver, &accounts[5]).await;
    let server = me.split_once(':').expect("a user ID has a server").1;
    let invited = match accounts[4].user.strip_prefix('@') {
        Some(_) => accounts[4].user.clone(),
        None => format!("@{}:{server}", accounts[4].user),
    };
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    // The friend starts a chat with this account and somebody who never
    // answers, and `m.direct` lists only that somebody for it.
    let chat = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({
                    "is_direct": true,
                    "invite": [me, invited],
                    "preset": "private_chat",
                }),
            },
        )
        .await
        .room_id;
    ui.wait(rooms, "the invitation", |r| r.keyed.get(&chat).map(|_| ()))
        .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: chat.clone(),
            via: Vec::new(),
        },
    )
    .await;
    ui.request::<p::AccountSetData>(
        Some(&me),
        p::rooms::SetAccountDataParams {
            event_type: "m.direct".to_owned(),
            content: json!({ invited.clone(): [chat.clone()] }),
            room_id: None,
        },
    )
    .await;
    // The direct list names the one who never joined (the SDK may add the
    // inviter beside it); the partner is the friend, who is in the chat.
    let mapped_target = json!(invited);
    ui.wait(
        rooms,
        "the joined member to be the direct chat's partner",
        |r| {
            let room = r.keyed.get(&chat)?;
            let targets = room["directTargets"].as_array()?;
            (room["isDirect"] == true
                && room["membership"] == "joined"
                && targets.contains(&mapped_target)
                && room["dmPartner"] == friend.as_str())
            .then_some(())
        },
    )
    .await;

    drop(ui);
    drop(there);
    backend.shutdown().await;
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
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

    // Asked for state the homeserver must confirm, the command asks it.
    let confirmed = ui
        .request::<p::RoomGetState>(
            Some(&grace),
            GetStateParams {
                room_id: room_id.clone(),
                event_type: PACK.to_owned(),
                state_key: None,
                complete: Some(true),
            },
        )
        .await;
    assert_eq!(confirmed.len(), 1, "{confirmed:?}");
    assert_eq!(confirmed[0]["state_key"], "cats");

    // So does the command that reads many rooms at once, which fails
    // rather than answer for a room the homeserver left out.
    let many = ui
        .request::<p::RoomGetStates>(
            Some(&grace),
            GetStatesParams {
                room_ids: vec![room_id.clone()],
                event_type: PACK.to_owned(),
            },
        )
        .await;
    assert_eq!(many.len(), 1, "{many:?}");
    assert_eq!(many[0].room_id, room_id);
    assert_eq!(many[0].events[0]["state_key"], "cats");
    let left_out = ui
        .try_request::<p::RoomGetStates>(
            Some(&grace),
            GetStatesParams {
                room_ids: vec![room_id.clone(), "!nowhere:example.org".to_owned()],
                event_type: "chat.dirac.test.other".to_owned(),
            },
        )
        .await;
    assert!(left_out.is_err(), "{left_out:?}");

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
                complete: None,
            },
        )
        .await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["state_key"], "cats");

    // A change made now reaches the stream. Frank's device knows of the
    // room he made once his own sync brings it, as for any room.
    let franks = ui.subscribe::<p::Rooms>(Some(&frank), Empty {}).await;
    ui.wait(franks, "the room to reach its maker's device", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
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

/// An upgraded room names the room it replaces, and the event it was
/// replaced at where the homeserver says which, so that the old room can be
/// opened there. The test homeservers no longer write that event (the spec
/// keeps it only for older clients), but rooms upgraded by older ones carry
/// it.
#[tokio::test(flavor = "multi_thread")]
async fn an_upgraded_room_points_at_where_the_old_one_ended() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 6, "this test needs six accounts");
    let dir = data_dir("upgrade");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;

    let old = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({ "name": "Workbench" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&frank), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&old).map(|_| ()))
        .await;
    let last_word = ui
        .request::<p::RawRequest>(
            Some(&frank),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{old}/send/m.room.message/test-raw-upgrade-{}",
                    dirac_core::util::random_id()
                ),
                query: None,
                body: Some(json!({ "msgtype": "m.text", "body": "the last word" })),
            },
        )
        .await["event_id"]
        .as_str()
        .expect("the message's event")
        .to_owned();

    // Upgraded to the homeserver's default version.
    let capabilities = raw_get(
        &mut ui,
        &frank,
        "/_matrix/client/v3/capabilities".to_owned(),
    )
    .await;
    let version = capabilities["capabilities"]["m.room_versions"]["default"]
        .as_str()
        .unwrap_or("10")
        .to_owned();
    let upgraded = ui
        .request::<p::RawRequest>(
            Some(&frank),
            RawRequestParams {
                method: "POST".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{old}/upgrade"),
                query: None,
                body: Some(json!({ "new_version": version })),
            },
        )
        .await;
    let new = upgraded["replacement_room"]
        .as_str()
        .expect("the new room")
        .to_owned();
    ui.wait(rooms, "the new room", |r| {
        (r.keyed.get(&new)?["membership"] == "joined").then_some(())
    })
    .await;

    // What the new room's creation event says, from the homeserver itself.
    let create = raw_get(
        &mut ui,
        &frank,
        format!("/_matrix/client/v3/rooms/{new}/state/m.room.create/"),
    )
    .await;
    assert_eq!(create["predecessor"]["room_id"], old.as_str(), "{create}");
    let written = create["predecessor"]["event_id"]
        .as_str()
        .map(str::to_owned);
    eprintln!("the homeserver names the old room's last event: {written:?}");
    if let Some(event_id) = &written {
        let event = raw_get(
            &mut ui,
            &frank,
            format!("/_matrix/client/v3/rooms/{old}/event/{event_id}"),
        )
        .await;
        assert_eq!(event["room_id"], old.as_str(), "{event}");
    }

    // The details of the new room say the same.
    let details = ui
        .subscribe::<p::RoomStream>(
            Some(&frank),
            RoomParams {
                room_id: new.clone(),
            },
        )
        .await;
    ui.wait(details, "the old room and its last event", |r| {
        (r.value["predecessor"] == old.as_str()
            && r.value["predecessorEventId"].as_str().map(str::to_owned) == written)
            .then_some(())
    })
    .await;

    // A room whose creation event names the old room's last event, as older
    // homeservers wrote it when they upgraded a room.
    let continued = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({
                    "name": "Workbench, continued",
                    "creation_content": {
                        "predecessor": { "room_id": old, "event_id": last_word },
                    },
                }),
            },
        )
        .await
        .room_id;
    ui.wait(rooms, "the continued room", |r| {
        r.keyed.get(&continued).map(|_| ())
    })
    .await;
    let details = ui
        .subscribe::<p::RoomStream>(
            Some(&frank),
            RoomParams {
                room_id: continued.clone(),
            },
        )
        .await;
    ui.wait(details, "the old room's last word", |r| {
        (r.value["predecessor"] == old.as_str()
            && r.value["predecessorEventId"] == last_word.as_str())
        .then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// How long reading the packs of many rooms takes, one request per room and
/// in batches, and whether it holds up opening a room. A measurement, not a
/// check: it runs only when `DIRAC_TEST_MANY_ROOMS` says how many rooms to
/// make, and prints what it found.
#[tokio::test(flavor = "multi_thread")]
async fn many_rooms_packs_are_read_quickly() {
    const PACK: &str = "im.ponies.room_emotes";
    let Some(count) = std::env::var("DIRAC_TEST_MANY_ROOMS")
        .ok()
        .and_then(|n| n.parse::<usize>().ok())
    else {
        eprintln!("skipped: DIRAC_TEST_MANY_ROOMS is not set");
        return;
    };
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("many-rooms");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let user = login(&mut ui, &homeserver, &accounts[0]).await;
    let made = std::time::Instant::now();
    let mut room_ids = Vec::new();
    for i in 0..count {
        let initial_state = if i % 10 == 0 {
            json!([{ "type": PACK, "state_key": "", "content": { "pack": { "display_name": format!("Pack {i}") }, "images": { "cat": { "url": format!("mxc://example.org/cat{i}") } } } }])
        } else {
            json!([])
        };
        let room = ui
            .request::<p::RawRequest>(
                Some(&user),
                RawRequestParams {
                    method: "POST".to_owned(),
                    path: "/_matrix/client/v3/createRoom".to_owned(),
                    query: None,
                    body: Some(
                        json!({ "name": format!("Room {i}"), "initial_state": initial_state }),
                    ),
                },
            )
            .await;
        room_ids.push(room["room_id"].as_str().unwrap().to_owned());
    }
    eprintln!("made {count} rooms in {:?}", made.elapsed());
    let rooms = ui.subscribe::<p::Rooms>(Some(&user), Empty {}).await;
    ui.wait(rooms, "every room in the list", |r| {
        (r.keyed.len() >= count).then_some(())
    })
    .await;

    // Opening a room alone, for comparison.
    async fn open(ui: &mut Ui, user: &str, room: &str) -> std::time::Duration {
        let started = std::time::Instant::now();
        let timeline = ui
            .subscribe::<p::Timeline>(Some(user), live_timeline(room))
            .await;
        ui.wait(timeline, "the room's first items", |r| {
            (!r.list.is_empty()).then_some(())
        })
        .await;
        started.elapsed()
    }
    let alone = open(&mut ui, &user, &room_ids[1]).await;

    // In batches, as the sweep reads them now, while a room opens.
    let mut reader = Ui::connect(&backend);
    let ids = room_ids.clone();
    let reading_user = user.clone();
    let batched = tokio::spawn(async move {
        let started = std::time::Instant::now();
        let states = reader
            .request::<p::RoomGetStates>(
                Some(&reading_user),
                GetStatesParams {
                    room_ids: ids,
                    event_type: PACK.to_owned(),
                },
            )
            .await;
        (started.elapsed(), states)
    });
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let during = open(&mut ui, &user, &room_ids[2]).await;
    let (batched, states) = batched.await.unwrap();
    assert_eq!(states.len(), count);
    let with_packs = states.iter().filter(|s| !s.events.is_empty()).count();
    assert_eq!(with_packs, count.div_ceil(10));

    // One request per room, as the sweep read them before.
    let started = std::time::Instant::now();
    for room_id in &room_ids {
        ui.request::<p::RoomGetState>(
            Some(&user),
            GetStateParams {
                room_id: room_id.clone(),
                event_type: "chat.dirac.test.other".to_owned(),
                state_key: None,
                complete: Some(true),
            },
        )
        .await;
    }
    let one_by_one = started.elapsed();
    eprintln!(
        "MEASURE rooms={count} batched={batched:?} requests={} one_by_one={one_by_one:?} open_alone={alone:?} open_during_batched={during:?}",
        count.div_ceil(50)
    );
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn power_level_tags_come_with_the_sync() {
    const TAGS: &str = "in.cinny.room.power_level_tags";
    const PACK: &str = "im.ponies.room_emotes";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let dir = data_dir("power-tags");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;
    // Grace's device talks to the homeserver through a proxy that counts the
    // state requests made apart from the sync.
    let proxy = SyncProxy::start(&homeserver).await;
    let grace = login(&mut ui, &proxy.url, &accounts[6]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({
                    "name": "Guild",
                    "preset": "public_chat",
                    // Any member may name the levels.
                    "power_level_content_override": { "state_default": 0 },
                    "initial_state": [{
                        "type": TAGS,
                        "state_key": "",
                        "content": { "100": { "name": "Keeper" } },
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

    // The names come with the room, and the stream has them.
    let tags = ui
        .subscribe::<p::RoomState>(
            Some(&grace),
            RoomStateParams {
                room_id: room_id.clone(),
                event_type: TAGS.to_owned(),
            },
        )
        .await;
    ui.wait(tags, "the names the room started with", |r| {
        (r.keyed.get("")?["content"]["100"]["name"] == "Keeper").then_some(())
    })
    .await;
    let events = ui
        .request::<p::RoomGetState>(
            Some(&grace),
            GetStateParams {
                room_id: room_id.clone(),
                event_type: TAGS.to_owned(),
                state_key: Some(String::new()),
                complete: None,
            },
        )
        .await;
    assert_eq!(events.len(), 1, "{events:?}");

    // A change made in the room follows.
    let franks = ui.subscribe::<p::Rooms>(Some(&frank), Empty {}).await;
    ui.wait(franks, "the room to reach its maker's device", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    ui.request::<p::RoomSetState>(
        Some(&frank),
        SetStateParams {
            room_id: room_id.clone(),
            event_type: TAGS.to_owned(),
            state_key: String::new(),
            content: json!({ "100": { "name": "Warden" } }),
        },
    )
    .await;
    ui.wait(tags, "the new name", |r| {
        (r.keyed.get("")?["content"]["100"]["name"] == "Warden").then_some(())
    })
    .await;

    // This device names the levels itself, and another member replaces the
    // names: the stream follows each, whatever this device's clock says.
    let set_names = async |ui: &mut Ui, account: &str, name: &str| {
        ui.request::<p::RoomSetState>(
            Some(account),
            SetStateParams {
                room_id: room_id.clone(),
                event_type: TAGS.to_owned(),
                state_key: String::new(),
                content: json!({ "100": { "name": name } }),
            },
        )
        .await
        .event_id
    };
    set_names(&mut ui, &grace, "Marshal").await;
    ui.wait(tags, "this device's own names", |r| {
        (r.keyed.get("")?["content"]["100"]["name"] == "Marshal").then_some(())
    })
    .await;
    set_names(&mut ui, &frank, "Steward").await;
    ui.wait(tags, "the names another member gave", |r| {
        (r.keyed.get("")?["content"]["100"]["name"] == "Steward").then_some(())
    })
    .await;

    // Names this device set and another member redacts are gone.
    let mine = set_names(&mut ui, &grace, "Sheriff").await;
    ui.wait(tags, "this device's names again", |r| {
        (r.keyed.get("")?["content"]["100"]["name"] == "Sheriff").then_some(())
    })
    .await;
    ui.request::<p::RawRequest>(
        Some(&frank),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!(
                "/_matrix/client/v3/rooms/{room_id}/redact/{mine}/tags-{}",
                std::process::id()
            ),
            query: None,
            body: Some(json!({ "reason": "wrong names" })),
        },
    )
    .await;
    ui.wait(tags, "the names to be redacted", |r| {
        let event = r.keyed.get("")?;
        (event["eventId"] == mine.as_str() && event["content"].get("100").is_none()).then_some(())
    })
    .await;
    assert_eq!(
        proxy.count(),
        0,
        "the names were asked for apart from the sync"
    );

    // A type the sync leaves out is still asked for, and the proxy sees it.
    ui.subscribe::<p::RoomState>(
        Some(&grace),
        RoomStateParams {
            room_id: room_id.clone(),
            event_type: PACK.to_owned(),
        },
    )
    .await;
    let deadline = tokio::time::Instant::now() + support::PATIENCE;
    while proxy.count() == 0 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for the state request for the packs"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_logout_does_not_wait_for_a_sync_that_hangs() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("logout-held-sync");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    // Every sync request of this device goes unanswered from the start.
    let proxy = SyncProxy::start(&homeserver).await;
    proxy.hold_syncs();
    let mxid = login(&mut ui, &proxy.url, &accounts[0]).await;
    let deadline = tokio::time::Instant::now() + support::PATIENCE;
    while proxy.held() < 2 {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for both syncs to be held"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    let started = std::time::Instant::now();
    ui.request::<p::AuthLogout>(Some(&mxid), Empty {}).await;
    let took = started.elapsed();
    assert!(
        took < std::time::Duration::from_secs(8),
        "the logout took {took:?}"
    );
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A backend started in the background, as Android starts one for a push
/// without a window, restores its accounts without a single sync request,
/// and syncs as soon as the host says the app is back.
#[tokio::test(flavor = "multi_thread")]
async fn a_backend_started_in_the_background_syncs_only_once_back() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let syncs = Arc::new(AtomicUsize::new(0));
    // Which sync each request was (its sliding sync connection), for the
    // failure message.
    let seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let proxy = {
        let (syncs, seen) = (syncs.clone(), seen.clone());
        Proxy::start(&homeserver, move |request| {
            if request.path.ends_with("/sync") {
                syncs.fetch_add(1, Ordering::SeqCst);
                let connection = request.body["conn_id"].as_str().unwrap_or("classic");
                seen.lock().unwrap().push(connection.to_owned());
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("started-in-background");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[14]).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);

    // Counted before the start, once what the first backend had on its way
    // has arrived: a sync that began and stopped again while the second
    // started counts.
    let mut settled = syncs.load(Ordering::SeqCst);
    let deadline = std::time::Instant::now() + PATIENCE;
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let now = syncs.load(Ordering::SeqCst);
        if now == settled || std::time::Instant::now() > deadline {
            break;
        }
        settled = now;
    }
    let before = syncs.load(Ordering::SeqCst);
    let earlier = seen.lock().unwrap().len();
    let host = Arc::new(DirHost::new(&dir, "Dirac test"));
    let backend = Backend::start_with_background(host, true)
        .await
        .expect("backend starts");
    // The host learns when the account is ready for a push.
    assert_eq!(backend.restored().await, (1, 1));
    let ui = Ui::connect(&backend);
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    assert_eq!(
        syncs.load(Ordering::SeqCst),
        before,
        "a sync request went out while in the background: {:?}",
        &seen.lock().unwrap()[earlier..]
    );

    backend.set_background(false);
    let deadline = std::time::Instant::now() + PATIENCE;
    while syncs.load(Ordering::SeqCst) == before {
        assert!(
            std::time::Instant::now() < deadline,
            "no sync once the app was back"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A room's queue stopped by a failure it tries again by itself starts at
/// once on a retry, though sync has not answered since it lost the
/// homeserver; without a retry, it tries again after its pause and one long
/// poll without an answer, and says meanwhile what it waits for.
#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_queue_goes_on_without_sync() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let sends_fail = Arc::new(AtomicBool::new(false));
    let syncs_fail = Arc::new(AtomicBool::new(false));
    let proxy = {
        let (sends_fail, syncs_fail) = (sends_fail.clone(), syncs_fail.clone());
        Proxy::start(&homeserver, move |seen| {
            let down = json!({ "errcode": "M_UNKNOWN", "error": "down for the test" });
            let sync = seen.path.ends_with("/sync");
            let send = seen.method == "PUT" && seen.path.contains("/send/");
            if (sync && syncs_fail.load(Ordering::SeqCst))
                || (send && sends_fail.load(Ordering::SeqCst))
            {
                Verdict::Answer(503, down)
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("queue-without-sync");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&me),
            CreateRoomParams {
                request: json!({ "name": "Outage" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let waits = ui
        .subscribe::<p::SendQueueWaitStream>(
            Some(&me),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    assert!(ui.replica(waits).value.is_null(), "nothing waits yet");
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let failed = |body: &'static str| {
        move |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| {
                    *text == body
                        && item["sendState"]["t"] == "failed"
                        && item["sendState"]["recoverable"] == true
                })
                .and_then(|(item, _)| item["id"].as_str().map(str::to_owned))
        }
    };
    let sent = |body: &'static str| {
        move |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| *text == body && item["eventId"].is_string())
                .map(|_| ())
        }
    };

    // The homeserver stops answering sync and taking messages.
    syncs_fail.store(true, Ordering::SeqCst);
    sends_fail.store(true, Ordering::SeqCst);
    ui.wait(session, "sync to lose the homeserver", |r| {
        matches!(r.value["sync"].as_str(), Some("error" | "offline")).then_some(())
    })
    .await;
    ui.request::<p::TimelineSend>(Some(&me), send("first"))
        .await;
    let item_id = ui
        .wait(timeline, "the first to fail for now", failed("first"))
        .await;
    ui.wait(waits, "the wait to be shown", |r| {
        r.value["until"].is_u64().then_some(())
    })
    .await;

    // It takes messages again; sync still gets no answer. A retry sends at
    // once, long before the pause and the wait for sync would end.
    sends_fail.store(false, Ordering::SeqCst);
    let retried = std::time::Instant::now();
    ui.request::<p::TimelineRetry>(
        Some(&me),
        ItemParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
        },
    )
    .await;
    ui.wait(timeline, "the first to be sent", sent("first"))
        .await;
    assert!(
        retried.elapsed() < std::time::Duration::from_secs(20),
        "the retry waited {:?}",
        retried.elapsed()
    );
    ui.wait(waits, "the wait to end", |r| {
        r.value.is_null().then_some(())
    })
    .await;

    // Without a retry, the queue waits out its pause, then waits for sync,
    // and says so, and then tries anyway.
    sends_fail.store(true, Ordering::SeqCst);
    ui.request::<p::TimelineSend>(Some(&me), send("second"))
        .await;
    ui.wait(timeline, "the second to fail for now", failed("second"))
        .await;
    ui.wait(waits, "the wait for the homeserver", |r| {
        (r.value["forHomeserver"] == true).then_some(())
    })
    .await;
    sends_fail.store(false, Ordering::SeqCst);
    ui.wait(
        timeline,
        "the second to be sent without a retry",
        sent("second"),
    )
    .await;
    // Every sync since the outage began got the proxy's 503.
    ui.wait(waits, "the wait to end", |r| {
        r.value.is_null().then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A room key sent to a device while it is away is read when the device
/// comes back, also when it has not searched the account's data for emoji
/// usage yet, and after a question about its membership of the room asked
/// before its encryption sync read anything. A classic sync without `since`
/// hands the device's waiting room keys to whoever asked, and Continuwuity
/// deletes them once it answered, so that the message stayed unreadable for
/// good. So no classic sync reaches Continuwuity at all, and the others get
/// only the unread counts' samples (`classic_sync`); the membership question
/// is none on any of them.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_key_sent_while_away_is_read_on_return() {
    use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The sixteenth account is this test's alone: no other device of it
    // can hand its device the key.
    assert!(accounts.len() >= 16, "this test needs sixteen accounts");
    let classic = |seen: &support::Seen<'_>| {
        seen.method == "GET"
            && seen.path.starts_with("/_matrix/client/")
            && seen.path.trim_end_matches('/').ends_with("/sync")
    };
    // 1: the device's first run. Its room list's sync never answers, so it
    // never finishes searching the account's data for emoji usage, as a
    // device stopped early or upgraded does; a classic sync fails.
    // 2: it comes back. Its encryption sync's first request is held, as
    // over a busy link, until the device has asked about its membership of
    // the room, so that anything else that would read its room keys comes
    // first.
    let phase = Arc::new(AtomicU8::new(1));
    let held = Arc::new(AtomicBool::new(false));
    let (release, released) = tokio::sync::watch::channel(false);
    let proxy = {
        let (phase, held) = (phase.clone(), held.clone());
        Proxy::start(&homeserver, move |seen| {
            let sliding = seen.method == "POST" && seen.path.ends_with("/sync");
            let connection = seen.body["conn_id"].as_str().unwrap_or_default();
            match phase.load(Ordering::SeqCst) {
                1 if sliding && connection == "room-list" => Verdict::Hang,
                1 if classic(seen) => Verdict::Answer(
                    503,
                    json!({ "errcode": "M_UNKNOWN", "error": "down for the test" }),
                ),
                2 if sliding
                    && connection == "encryption"
                    && !held.swap(true, Ordering::SeqCst) =>
                {
                    let mut released = released.clone();
                    Verdict::Wait(Box::pin(async move {
                        let _ = released.wait_for(|open| *open).await;
                        Verdict::Forward
                    }))
                }
                _ => Verdict::Forward,
            }
        })
        .await
    };
    let sender_dir = data_dir("away-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender = Ui::connect(&sender_backend);
    let alice = login(&mut sender, &homeserver, &accounts[6]).await;
    let dir = data_dir("away-recipient");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let bob = login(&mut ui, &proxy.url, &accounts[15]).await;
    let continuwuity =
        matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success());
    let whoami = ui
        .request::<p::RawRequest>(
            Some(&bob),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/account/whoami".to_owned(),
                query: None,
                body: None,
            },
        )
        .await;
    let device = r_str(&whoami, "device_id").to_owned();
    assert!(!device.is_empty(), "{whoami}");

    // Alice can encrypt for the device once its keys are on the homeserver.
    let deadline = std::time::Instant::now() + PATIENCE;
    loop {
        let keys = sender
            .request::<p::RawRequest>(
                Some(&alice),
                RawRequestParams {
                    method: "POST".to_owned(),
                    path: "/_matrix/client/v3/keys/query".to_owned(),
                    query: None,
                    body: Some(json!({ "device_keys": { bob.as_str(): [] } })),
                },
            )
            .await;
        if keys["device_keys"][bob.as_str()][device.as_str()].is_object() {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the device's keys never reached the homeserver: {keys}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    let room_id = sender
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({
                    "name": "Away",
                    "preset": "private_chat",
                    "invite": [bob.as_str()],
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
    let rooms = sender.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    sender
        .wait(rooms, "the encrypted room", |r| {
            r.keyed
                .get(&room_id)
                .filter(|room| room["encrypted"] == true)
                .map(|_| ())
        })
        .await;
    // Joined without the sync, which does not answer.
    ui.request::<p::RawRequest>(
        Some(&bob),
        RawRequestParams {
            method: "POST".to_owned(),
            path: format!("/_matrix/client/v3/join/{room_id}"),
            query: None,
            body: Some(json!({})),
        },
    )
    .await;
    let members = sender
        .subscribe::<p::Members>(
            Some(&alice),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    membership(&mut sender, members, &bob, "joined").await;

    // The device is away while Alice writes the room's first message, whose
    // key waits for it on the homeserver.
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let timeline = sender
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    const BODY: &str = "written while you were away";
    sender
        .request::<p::TimelineSend>(
            Some(&alice),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": BODY }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
    sender
        .wait(timeline, "the message to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, body)| *body == BODY && item["eventId"].is_string())
                .map(|_| ())
        })
        .await;

    // It comes back and reads the message.
    phase.store(2, Ordering::SeqCst);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account to be restored", |r| {
        r.keyed
            .get(&bob)
            .is_some_and(|s| s["phase"] == "ready")
            .then_some(())
    })
    .await;
    // Listed once the room list's sync answers, which it never did before.
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    // It asks about its membership of the room while the key waits, its
    // encryption sync held.
    let waited = std::time::Instant::now();
    while !held.load(Ordering::SeqCst) {
        assert!(
            waited.elapsed() < PATIENCE,
            "the encryption sync never asked for anything"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let reads_before = proxy.count_all(&["GET /_matrix/client/v3/rooms/", "/state/m.room.member/"]);
    ui.request::<p::RoomCheckMembership>(
        Some(&bob),
        RoomParams {
            room_id: room_id.clone(),
        },
    )
    .await;
    assert!(
        proxy.count_all(&["GET /_matrix/client/v3/rooms/", "/state/m.room.member/"]) > reads_before,
        "the question read the account's own member event"
    );
    release.send_replace(true);
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    ui.wait(
        timeline,
        "the message written while the device was away to be read",
        |r| {
            messages(&r.list)
                .iter()
                .any(|(_, body)| *body == BODY)
                .then_some(())
        },
    )
    .await;
    // Its search of the account's data for emoji usage is done.
    let recent = ui
        .subscribe::<p::RecentEmojiStream>(Some(&bob), Empty {})
        .await;
    ui.wait(recent, "the recent emoji", |r| {
        (!r.value.is_null()).then_some(())
    })
    .await;
    assert!(
        held.load(Ordering::SeqCst),
        "the encryption sync was never held"
    );
    let classics: Vec<String> = proxy
        .lines("GET ")
        .into_iter()
        .map(|(_, line)| line)
        .filter(|line| {
            let path = line
                .trim_start_matches("GET ")
                .split('?')
                .next()
                .unwrap_or_default();
            path.starts_with("/_matrix/client/") && path.trim_end_matches('/').ends_with("/sync")
        })
        // The unread counts' samples (`ledger::samples`) go only to a
        // homeserver that keeps the device's to-device messages for its own
        // sync (Synapse, Tuwunel; `classic_sync`); never to Continuwuity,
        // where none at all may go.
        .filter(|line| continuwuity || !line.contains("chat.dirac.sample."))
        .collect();
    assert_eq!(classics, Vec::<String>::new(), "classic sync requests");

    drop(ui);
    backend.shutdown().await;
    drop(sender);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// Clear Cache & Reload: the account drops what its stores keep that the
/// homeserver gives again and syncs from nothing, on the same device. An
/// encrypted room is still readable, what was written before as well as
/// after, and a message that could not go out before the clear goes out
/// after it.
#[tokio::test(flavor = "multi_thread")]
async fn a_cleared_cache_keeps_the_keys_and_what_waits_to_go_out() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Alice's messages go out through a proxy that can refuse them.
    let sends_fail = Arc::new(AtomicBool::new(false));
    let proxy = {
        let sends_fail = sends_fail.clone();
        Proxy::start(&homeserver, move |seen| {
            let send = seen.method == "PUT" && seen.path.contains("/send/");
            if send && sends_fail.load(Ordering::SeqCst) {
                Verdict::Answer(
                    503,
                    json!({ "errcode": "M_UNKNOWN", "error": "down for the test" }),
                )
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("clear-cache");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &proxy.url, &accounts[0]).await;
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({
                    "name": "Strongroom",
                    "invite": [bob.as_str()],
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
    let bob_rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    ui.wait(bob_rooms, "Bob's invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&bob),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    ui.wait(bob_rooms, "Bob in the room", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["membership"] == "joined" && room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let readable = |body: &'static str| {
        move |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .any(|(item, text)| *text == body && item["eventId"].is_string())
                .then_some(())
        }
    };
    let bob_timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    ui.request::<p::TimelineSend>(Some(&bob), send("before the clear"))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    ui.wait(
        timeline,
        "Alice to read Bob's message",
        readable("before the clear"),
    )
    .await;

    // A message of Alice's cannot go out, and waits in her queue.
    sends_fail.store(true, Ordering::SeqCst);
    ui.request::<p::TimelineSend>(Some(&alice), send("waited out the clear"))
        .await;
    ui.wait(timeline, "Alice's message to fail for now", |r| {
        messages(&r.list)
            .iter()
            .any(|(item, text)| {
                *text == "waited out the clear"
                    && item["sendState"]["t"] == "failed"
                    && item["sendState"]["recoverable"] == true
            })
            .then_some(())
    })
    .await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&alice), Empty {})
        .await;
    let device = ui.replica(session).value["deviceId"].clone();
    assert!(device.is_string(), "{}", ui.replica(session).value);

    // The clear answers once the account runs again. What showed of it
    // before has ended.
    ui.request::<p::AccountClearCache>(Some(&alice), Empty {})
        .await;
    for stream in [timeline, session] {
        let ended = ui.replica(stream).ended.clone();
        assert_eq!(
            ended.map(|error| error.code),
            Some(ErrorCode::Cancelled),
            "a stream of the account before the clear"
        );
    }

    // The same device, synced again from nothing.
    let session = ui
        .subscribe::<p::SessionStream>(Some(&alice), Empty {})
        .await;
    ui.wait(session, "the first sync after the clear", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    assert_eq!(ui.replica(session).value["deviceId"], device);
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(rooms, "the room again", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["encrypted"] == true)
            .map(|_| ())
    })
    .await;

    // What waited goes out once the homeserver takes it, encrypted for Bob.
    sends_fail.store(false, Ordering::SeqCst);
    ui.wait(
        bob_timeline,
        "Bob to read the message that waited",
        readable("waited out the clear"),
    )
    .await;

    // What Bob wrote before is read again from the homeserver, with the
    // room key the device kept.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    if readable("before the clear")(ui.replica(timeline)).is_none() {
        ui.request::<p::TimelinePaginate>(
            Some(&alice),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
    }
    ui.wait(
        timeline,
        "Alice to read the message from before the clear",
        readable("before the clear"),
    )
    .await;
    ui.wait(
        timeline,
        "Alice's message, sent",
        readable("waited out the clear"),
    )
    .await;

    // And what he writes now.
    ui.request::<p::TimelineSend>(Some(&bob), send("after the clear"))
        .await;
    ui.wait(
        timeline,
        "Alice to read Bob's new message",
        readable("after the clear"),
    )
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Clear Cache & Reload stops at the right places: refused while the
/// homeserver cannot be reached, with nothing cleared and the account
/// running; a message on its way when the clear starts goes out once, and
/// the clear waits for it; and a clear stopped part way, past the point where
/// it could be undone (the backend shut down while it ran, and marked as a
/// kill would leave it), is finished by the next start, the account running
/// again with its room, and sending.
#[tokio::test(flavor = "multi_thread")]
async fn a_clear_waits_for_a_send_and_is_finished_after_a_stop() {
    use std::{
        path::{Path, PathBuf},
        sync::atomic::{AtomicBool, Ordering},
        time::Duration,
    };

    /// The host's stored values whose key starts with `prefix`, as files
    /// (`DirHost` names each `values/<key, with _ for / and :>.json`).
    fn values(dir: &Path, prefix: &str) -> Vec<PathBuf> {
        fn walk(path: &Path, prefix: &str, found: &mut Vec<PathBuf>) {
            let Ok(entries) = std::fs::read_dir(path) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, prefix, found);
                } else if path.parent().and_then(Path::file_name) == Some("values".as_ref())
                    && entry.file_name().to_string_lossy().starts_with(prefix)
                {
                    found.push(path);
                }
            }
        }
        let mut found = Vec::new();
        walk(dir, prefix, &mut found);
        found
    }
    /// Whether the host records a clear to finish.
    fn clear_marked(dir: &Path) -> bool {
        !values(dir, "clearing_").is_empty()
    }
    /// Marks a clear to finish, as the backend does at its point of no
    /// return: a value beside the stored session.
    fn mark_clear(dir: &Path) {
        let sessions = values(dir, "session_");
        assert_eq!(sessions.len(), 1, "{sessions:?}");
        let name =
            sessions[0]
                .file_name()
                .unwrap()
                .to_string_lossy()
                .replacen("session_", "clearing_", 1);
        std::fs::write(sessions[0].with_file_name(name), "1").unwrap();
    }

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    const IN_FLIGHT: &str = "on its way during the clear";
    let hang_whoami = Arc::new(AtomicBool::new(false));
    let hold_send = Arc::new(AtomicBool::new(false));
    let proxy = {
        let (hang_whoami, hold_send) = (hang_whoami.clone(), hold_send.clone());
        Proxy::start(&homeserver, move |seen| {
            if seen.path.ends_with("/account/whoami") && hang_whoami.load(Ordering::SeqCst) {
                Verdict::Hang
            } else if seen.method == "PUT"
                && seen.path.contains("/send/")
                && hold_send.load(Ordering::SeqCst)
            {
                Verdict::Hold(Duration::from_secs(3))
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("clear-stops");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &proxy.url, &accounts[0]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "Courtyard" }),
            },
        )
        .await
        .room_id;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let sent = |body: &'static str| {
        move |r: &support::Replica| {
            let found: Vec<_> = messages(&r.list)
                .into_iter()
                .filter(|(_, text)| *text == body)
                .collect();
            (found.len() == 1 && found[0].0["eventId"].is_string()).then_some(())
        }
    };
    let the_room = |r: &support::Replica| r.keyed.get(&room_id).map(|_| ());
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(rooms, "the room", the_room).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    ui.request::<p::TimelineSend>(Some(&alice), send("before the clear"))
        .await;
    ui.wait(timeline, "the first message sent", sent("before the clear"))
        .await;

    // The homeserver does not answer: nothing is cleared, the account runs
    // on, and what it showed goes on.
    hang_whoami.store(true, Ordering::SeqCst);
    let refused = ui
        .try_request::<p::AccountClearCache>(Some(&alice), Empty {})
        .await
        .expect_err("a clear the homeserver could not be asked about");
    assert_eq!(refused.code, ErrorCode::Network, "{refused:?}");
    hang_whoami.store(false, Ordering::SeqCst);
    assert!(ui.replica(timeline).ended.is_none(), "the timeline ended");
    ui.request::<p::TimelineSend>(Some(&alice), send("after the refusal"))
        .await;
    ui.wait(
        timeline,
        "a message after the refusal",
        sent("after the refusal"),
    )
    .await;

    // A message on its way when the clear starts: the clear waits for it,
    // and it goes out once.
    let sends = |proxy: &Proxy| proxy.count("/send/");
    let before = sends(&proxy);
    hold_send.store(true, Ordering::SeqCst);
    ui.request::<p::TimelineSend>(Some(&alice), send(IN_FLIGHT))
        .await;
    tokio::time::timeout(Duration::from_secs(30), async {
        while sends(&proxy) == before {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the message on its way");
    ui.request::<p::AccountClearCache>(Some(&alice), Empty {})
        .await;
    hold_send.store(false, Ordering::SeqCst);
    // The room comes back with the first sync after the clear.
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(rooms, "the room after the clear", the_room).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    if sent(IN_FLIGHT)(ui.replica(timeline)).is_none() {
        ui.request::<p::TimelinePaginate>(
            Some(&alice),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
    }
    ui.wait(
        timeline,
        "the message that was on its way, once",
        sent(IN_FLIGHT),
    )
    .await;
    assert_eq!(
        sends(&proxy),
        before + 1,
        "the message went out more than once"
    );

    // Shut down while a clear runs, and left as a kill past the point of no
    // return leaves it: marked as a clear to finish, whatever it got to.
    // The next start finishes the clear before the account runs.
    let clear = async {
        let _ = tokio::time::timeout(
            Duration::from_secs(20),
            ui.try_request::<p::AccountClearCache>(Some(&alice), Empty {}),
        )
        .await;
    };
    let stop = async {
        tokio::time::sleep(Duration::from_millis(300)).await;
        backend.shutdown().await;
    };
    tokio::join!(clear, stop);
    drop(ui);
    drop(backend);
    if !clear_marked(&dir) {
        mark_clear(&dir);
    }
    assert!(clear_marked(&dir), "no clear to finish");

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account running again", |r| {
        (r.keyed.get(&alice)?["phase"] == "ready").then_some(())
    })
    .await;
    assert!(
        ui.replica(accounts_sub).keyed[&alice]
            .get("attention")
            .is_none_or(Value::is_null),
        "{}",
        ui.replica(accounts_sub).keyed[&alice]
    );
    assert!(!clear_marked(&dir), "the clear is still to finish");
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(rooms, "the room again", the_room).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    ui.request::<p::TimelineSend>(Some(&alice), send("after the restart"))
        .await;
    ui.wait(
        timeline,
        "a message after the restart",
        sent("after the restart"),
    )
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

/// A kick or a ban takes the room away from an account that has it open,
/// also on a homeserver whose sync never says so (Continuwuity): when the UI
/// checks the room on screen, when something the account does there is
/// refused, and, on Continuwuity, as soon as its room list's count of rooms
/// falls (`a_kick_or_a_ban_closes_the_room_at_once`).
#[tokio::test(flavor = "multi_thread")]
async fn a_removed_account_loses_the_room_it_has_open() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The first two presence accounts, which no test but the first presence
    // test uses: one at a time, each leaving nothing behind.
    assert!(
        accounts.len() >= 15,
        "this test needs the presence tests' accounts"
    );
    let _turn = FIRST_PRESENCE_ACCOUNTS.lock().await;
    let (boss_account, me_account) = (
        &accounts[PRESENCE_ACCOUNTS.start],
        &accounts[PRESENCE_ACCOUNTS.start + 1],
    );
    let mut clean = CleanUp::new(&homeserver, &[boss_account, me_account]);
    let dir = clean.dir("removed");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let boss = login(&mut ui, &homeserver, boss_account).await;
    let me = login(&mut ui, &homeserver, me_account).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    // Kicked or banned, found by the check of the room on screen (the room
    // idle) or by a message that the homeserver refuses.
    let cases = [
        ("Porch", "kick", "check"),
        ("Gate", "ban", "check"),
        ("Bench", "ban", "send"),
        ("Yard", "kick", "send"),
    ];
    let mut room_ids = Vec::new();
    for (name, _, _) in cases {
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&boss),
                CreateRoomParams {
                    request: json!({ "name": name, "preset": "private_chat", "invite": [me] }),
                },
            )
            .await
            .room_id;
        // Joined from the invitation, as a user would: a join that overtakes
        // the invitation on its way through the sync is turned back into an
        // invitation by it on Continuwuity, which never sends the join after.
        ui.wait(rooms, "the invitation", |r| {
            r.keyed.get(&room_id).map(|_| ())
        })
        .await;
        ui.request::<p::RoomJoin>(
            Some(&me),
            JoinParams {
                id_or_alias: room_id.clone(),
                via: vec![],
            },
        )
        .await;
        ui.wait(rooms, "the room joined", |r| {
            (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
        })
        .await;
        room_ids.push(room_id);
    }
    // Past the first comparison of every room with the homeserver's list,
    // which would find these too, and the next is minutes away.
    tokio::time::sleep(std::time::Duration::from_secs(25)).await;

    for ((name, how, found_by), room_id) in cases.iter().zip(&room_ids) {
        let open = ui
            .subscribe::<p::Timeline>(Some(&me), live_timeline(room_id))
            .await;
        let action = MemberActionParams {
            room_id: room_id.clone(),
            user_id: me.clone(),
            reason: Some("closing time".to_owned()),
        };
        if *how == "kick" {
            ui.request::<p::RoomKick>(Some(&boss), action).await;
        } else {
            ui.request::<p::RoomBan>(Some(&boss), action).await;
        }
        if *found_by == "check" {
            ui.request::<p::RoomCheckMembership>(
                Some(&me),
                RoomParams {
                    room_id: room_id.clone(),
                },
            )
            .await;
        } else {
            // Queued at once; the homeserver refuses it in the background.
            ui.request::<p::TimelineSend>(
                Some(&me),
                SendParams {
                    room_id: room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    content: json!({ "msgtype": "m.text", "body": "still here?" }),
                    event_type: None,
                    reply_to: None,
                    txn_id: None,
                },
            )
            .await;
        }
        // Then checked as the UI checks the room on screen, half a minute
        // after each answer, until the room is no longer joined.
        let what = format!("{name} to be no longer joined after the {how}");
        let not_joined = |r: &support::Replica| match r.keyed.get(room_id) {
            Some(room) if room["membership"] == "joined" => None,
            Some(room) => Some(room["membership"].as_str().unwrap_or("").to_owned()),
            None => Some("gone".to_owned()),
        };
        let mut found = None;
        for _ in 0..4 {
            let next = std::time::Duration::from_secs(31);
            if let Ok(membership) =
                tokio::time::timeout(next, ui.wait(rooms, &what, &not_joined)).await
            {
                found = Some(membership);
                break;
            }
            ui.request::<p::RoomCheckMembership>(
                Some(&me),
                RoomParams {
                    room_id: room_id.clone(),
                },
            )
            .await;
        }
        let membership = found.unwrap_or_else(|| panic!("timed out waiting for {what}"));
        assert!(
            ["left", "banned", "gone"].contains(&membership.as_str()),
            "{name}: {membership}"
        );
        ui.unsubscribe(open);
    }

    backend.shutdown().await;
}

/// Has `me` join a room `boss` makes and invites it to, from the
/// invitation, as a user would; gives the room's ID.
async fn joined_from_invitation(
    boss_ui: &mut Ui,
    ui: &mut Ui,
    (boss, me): (&str, &str),
    rooms: u32,
    request: Value,
) -> String {
    let mut request = request;
    request["invite"] = json!([me]);
    let room_id = boss_ui
        .request::<p::RoomCreate>(Some(boss), CreateRoomParams { request })
        .await
        .room_id;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    room_id
}

/// The account's own member event stored for a room, once the stream of the
/// room's member events has given what is stored.
async fn stored_own_member(ui: &mut Ui, account: &str, room_id: &str) -> Option<Value> {
    let members = ui
        .subscribe::<p::RoomState>(
            Some(account),
            RoomStateParams {
                room_id: room_id.to_owned(),
                event_type: "m.room.member".to_owned(),
            },
        )
        .await;
    let event = ui.replica(members).keyed.get(account).cloned();
    ui.unsubscribe(members);
    event
}

/// A kick or a ban closes the room as soon as the homeserver has the account
/// out of it, as the classic sync of v1.9.3 did, also on a homeserver whose
/// sliding sync never says so (Continuwuity takes the room out of the room
/// list's count instead), and also when it happened while the app was
/// closed. Nothing here checks the room as the UI does. Who removed the
/// account, and why, is kept where the homeserver shows it: everywhere on
/// Synapse and Tuwunel, and on Continuwuity for a room whose history a former
/// member may read; nowhere else on Continuwuity, where nothing tells a ban
/// from a leave.
#[tokio::test(flavor = "multi_thread")]
async fn a_kick_or_a_ban_closes_the_room_at_once() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= 15,
        "this test needs the presence tests' accounts"
    );
    let _turn = FIRST_PRESENCE_ACCOUNTS.lock().await;
    let (boss_account, me_account) = (
        &accounts[PRESENCE_ACCOUNTS.start],
        &accounts[PRESENCE_ACCOUNTS.start + 1],
    );
    let mut clean = CleanUp::new(&homeserver, &[boss_account, me_account]);
    let (boss_dir, me_dir) = (clean.dir("closes-boss"), clean.dir("closes-me"));
    let boss_backend = start(&boss_dir).await;
    let mut boss_ui = Ui::connect(&boss_backend);
    let boss = login(&mut boss_ui, &homeserver, boss_account).await;
    let me_backend = start(&me_dir).await;
    let mut ui = Ui::connect(&me_backend);
    let me = login(&mut ui, &homeserver, me_account).await;
    let signed_in = std::time::Instant::now();
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let continuwuity =
        matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success());
    let pair = (boss.as_str(), me.as_str());

    // How the account was removed, why, and whose history it may read after.
    let cases = [
        ("Porch", "kick", None, "shared"),
        ("Gate", "ban", Some("closing time"), "shared"),
        ("Attic", "ban", Some("no attic for you"), "joined"),
        ("Shed", "kick", Some("tidying up"), "invited"),
    ];
    let mut room_ids = Vec::new();
    for (name, _, _, history) in cases {
        let request = json!({
            "name": name,
            "preset": "private_chat",
            "initial_state": [{
                "type": "m.room.history_visibility",
                "state_key": "",
                "content": { "history_visibility": history },
            }],
        });
        room_ids.push(joined_from_invitation(&mut boss_ui, &mut ui, pair, rooms, request).await);
    }
    let cellar = joined_from_invitation(
        &mut boss_ui,
        &mut ui,
        pair,
        rooms,
        json!({ "name": "Cellar", "preset": "private_chat" }),
    )
    .await;
    // Past the first comparison of every room with the homeserver's list,
    // which would find these too, and the next is minutes away: only the
    // homeserver's word can close a room now.
    while let Some(left) = std::time::Duration::from_secs(25).checked_sub(signed_in.elapsed()) {
        ui.pump(left).await;
    }

    let gone = |room_id: &str| {
        let room_id = room_id.to_owned();
        move |r: &support::Replica| match r.keyed.get(&room_id) {
            Some(room) if room["membership"] == "joined" => None,
            Some(room) => Some(room["membership"].as_str().unwrap_or("").to_owned()),
            None => Some("gone".to_owned()),
        }
    };
    for ((name, how, reason, history), room_id) in cases.iter().zip(&room_ids) {
        let action = MemberActionParams {
            room_id: room_id.clone(),
            user_id: me.clone(),
            reason: reason.map(str::to_owned),
        };
        let removed_at = std::time::Instant::now();
        if *how == "kick" {
            boss_ui.request::<p::RoomKick>(Some(&boss), action).await;
        } else {
            boss_ui.request::<p::RoomBan>(Some(&boss), action).await;
        }
        let what = format!("{name} closed after the {how}");
        let membership = ui.wait(rooms, &what, gone(room_id)).await;
        let took = removed_at.elapsed();
        eprintln!("{name}: closed {took:?} after the {how} ({membership})");
        assert!(
            took < std::time::Duration::from_secs(10),
            "{name} took {took:?} to close after the {how}"
        );
        assert!(
            ["left", "banned", "gone"].contains(&membership.as_str()),
            "{name}: {membership}"
        );

        // Who removed the account, and why, where the homeserver shows it.
        let own = stored_own_member(&mut ui, &me, room_id).await;
        let shown = !continuwuity || *history != "shared";
        if shown {
            let own = own.unwrap_or_else(|| panic!("{name}: no member event of the account's"));
            let wanted = if *how == "kick" { "leave" } else { "ban" };
            assert_eq!(own["content"]["membership"], wanted, "{name}: {own}");
            assert_eq!(own["sender"], boss.as_str(), "{name}: {own}");
            assert_eq!(own["content"]["reason"].as_str(), *reason, "{name}: {own}");
        } else {
            // Nothing tells a ban from a leave: no event says either, and
            // none says the account is still in the room.
            assert!(
                own.as_ref()
                    .is_none_or(|own| own["content"]["membership"] != "join"),
                "{name}: {own:?}"
            );
        }
    }

    // Unbanned and invited again: the invitation shows, and the room is
    // joined from it.
    let gate = &room_ids[1];
    let me_in_gate = || MemberActionParams {
        room_id: gate.clone(),
        user_id: me.clone(),
        reason: None,
    };
    boss_ui
        .request::<p::RoomUnban>(Some(&boss), me_in_gate())
        .await;
    boss_ui
        .request::<p::RoomInvite>(Some(&boss), me_in_gate())
        .await;
    ui.wait(rooms, "the gate's new invitation", |r| {
        (r.keyed.get(gate)?["membership"] == "invited").then_some(())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: gate.clone(),
            via: vec![],
        },
    )
    .await;
    ui.wait(rooms, "the gate joined again", |r| {
        (r.keyed.get(gate)?["membership"] == "joined").then_some(())
    })
    .await;

    // Kicked while the app was closed: closed as soon as the app is back.
    ui.unsubscribe(rooms);
    drop(ui);
    me_backend.shutdown().await;
    boss_ui
        .request::<p::RoomKick>(
            Some(&boss),
            MemberActionParams {
                room_id: cellar.clone(),
                user_id: me.clone(),
                reason: Some("while you were out".to_owned()),
            },
        )
        .await;
    let started_at = std::time::Instant::now();
    let me_backend = start(&me_dir).await;
    let mut ui = Ui::connect(&me_backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account restored", |r| {
        r.keyed
            .get(&me)
            .filter(|s| s["phase"] == "ready")
            .map(|_| ())
    })
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let membership = ui
        .wait(rooms, "the cellar closed after a restart", gone(&cellar))
        .await;
    let took = started_at.elapsed();
    eprintln!("Cellar: closed {took:?} after the app started again ({membership})");
    assert!(
        took < std::time::Duration::from_secs(15),
        "the cellar took {took:?} to close after the app started again"
    );
    if !continuwuity {
        let own = stored_own_member(&mut ui, &me, &cellar)
            .await
            .expect("the kick");
        assert_eq!(own["content"]["membership"], "leave", "{own}");
        assert_eq!(own["content"]["reason"], "while you were out", "{own}");
    }

    drop(ui);
    me_backend.shutdown().await;
    drop(boss_ui);
    boss_backend.shutdown().await;
}

/// Held for the whole of a test that signs Frank and Grace (accounts 5 and 6)
/// in to make rooms and invite: two at once on Continuwuity left the vault's
/// message unread on Frank's side now and then.
static FRANK_AND_GRACE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[tokio::test(flavor = "multi_thread")]
async fn the_member_list_follows_moderation() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let _frank_and_grace = FRANK_AND_GRACE.lock().await;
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
    ui.wait(grace_rooms, "Grace in the gatehouse", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["membership"] == "joined")
            .map(|_| ())
    })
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
    // sync is through, in rooms set to notify. It says who wrote, and where.
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.room = p::notifications::MessageLevel::NotifySilent;
    rules.defaults.encrypted_room = p::notifications::MessageLevel::NotifySilent;
    ui.request::<p::NotificationsSetRules>(Some(&frank), rules)
        .await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&frank), Empty {})
        .await;
    ui.wait(session, "Frank's first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let notifications = ui
        .subscribe::<p::Notifications>(
            Some(&frank),
            p::notifications::NotificationsParams::default(),
        )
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
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": "anyone at the gate?" }),
            event_type: None,
            reply_to: None,
            txn_id: None,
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
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": "the code is 4-2" }),
            event_type: None,
            reply_to: None,
            txn_id: None,
        },
    )
    .await;
    ui.wait(notifications, "the notification from the vault", |r| {
        let notification = &r.value;
        // What it says, unless the timeline would warn about the sender's
        // device: then nothing of it.
        let says = if notification["shield"].is_null() {
            notification["content"]["body"] == "the code is 4-2"
        } else {
            notification["content"] == json!({})
        };
        (notification["roomId"] == vault_id.as_str()
            && notification["type"] == "m.room.message"
            && says)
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
        // Only this test's two rooms: the accounts are shared with other
        // tests, whose rooms may be listed too.
        let ours: Vec<_> = listed
            .notifications
            .iter()
            .filter(|n| n.room_id == room_id || n.room_id == vault_id)
            .collect();
        let bodies: Vec<&str> = ours
            .iter()
            .filter_map(|n| n.event["content"]["body"].as_str())
            .collect();
        assert!(bodies.contains(&"anyone at the gate?"), "{bodies:?}");
        assert!(bodies.contains(&"the code is 4-2"), "{bodies:?}");
        assert!(
            ours.iter()
                .all(|n| n.event["sender"] == grace.as_str() && n.sender_name.is_some()),
            "{ours:?}"
        );
    }

    // Each step shows in the list, whether or not the homeserver sends the
    // member's state along with the event.
    let action = |reason: Option<&str>| MemberActionParams {
        room_id: room_id.clone(),
        user_id: grace.clone(),
        reason: reason.map(str::to_owned),
    };
    // Who set each membership, when it was not the member, and when it was
    // set, for the list's Kicked filter and its date orders.
    let joined_at = {
        let list = ui.replica(members);
        let grace_joined = &list.keyed[&grace];
        assert!(grace_joined.get("changedBy").is_none(), "{grace_joined}");
        assert!(list.keyed[&frank].get("changedBy").is_none());
        grace_joined["membershipTs"]
            .as_u64()
            .expect("the time Grace joined")
    };
    // A new name keeps the membership and replaces the member event: the
    // list follows it, and so does its time, also where the homeserver shows
    // it in the timeline alone. Her name is put back after.
    let renamed = format!("Grace {}", dirac_core::util::random_id());
    let before = ui.replica(members).keyed[&grace]["displayName"].clone();
    ui.request::<p::ProfileSetDisplayName>(
        Some(&grace),
        SetDisplayNameParams {
            display_name: renamed.clone(),
        },
    )
    .await;
    let renamed_at = ui
        .wait(members, "Grace's new name and its time", |r| {
            let grace = r.keyed.get(&grace)?;
            let at = grace["membershipTs"].as_u64()?;
            (grace["displayName"] == renamed.as_str()
                && grace["membership"] == "joined"
                && at > joined_at)
                .then_some(at)
        })
        .await;
    ui.request::<p::ProfileSetDisplayName>(
        Some(&grace),
        SetDisplayNameParams {
            display_name: before.as_str().map(str::to_owned).unwrap_or_else(|| {
                grace
                    .trim_start_matches('@')
                    .split(':')
                    .next()
                    .unwrap()
                    .to_owned()
            }),
        },
    )
    .await;
    let joined_at = ui
        .wait(members, "Grace's name back", |r| {
            let grace = r.keyed.get(&grace)?;
            let at = grace["membershipTs"].as_u64()?;
            (grace["displayName"] != renamed.as_str() && at >= renamed_at).then_some(at)
        })
        .await;
    ui.request::<p::RoomKick>(Some(&frank), action(Some("left the gate open")))
        .await;
    membership(&mut ui, members, &grace, "left").await;
    let kicked = ui.replica(members).keyed[&grace].clone();
    assert_eq!(kicked["changedBy"], frank.as_str(), "{kicked}");
    let kicked_at = kicked["membershipTs"]
        .as_u64()
        .expect("the time of the kick");
    assert!(
        kicked_at >= joined_at,
        "kicked at {kicked_at}, joined at {joined_at}"
    );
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
                complete: None,
            },
        )
        .await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["sender"], frank.as_str());
    assert_eq!(events[0]["content"]["reason"], "all is forgiven");
    assert_eq!(
        ui.replica(members).keyed[&grace]["changedBy"],
        frank.as_str()
    );

    // Grace turns the invitation down herself: she left, nobody removed her.
    ui.request::<p::RoomLeave>(
        Some(&grace),
        RoomParams {
            room_id: room_id.clone(),
        },
    )
    .await;
    ui.wait(members, "Grace to have left by herself", |r| {
        let grace = r.keyed.get(&grace)?;
        (grace["membership"] == "left" && grace.get("changedBy").is_none()).then_some(())
    })
    .await;
    assert!(ui.replica(members).keyed[&grace]["membershipTs"].as_u64() > Some(kicked_at));

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_joined_from_its_invitation_takes_a_message_at_once() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The accounts of `the_member_list_follows_moderation`, which leave no
    // room either; not both at once.
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let _frank_and_grace = FRANK_AND_GRACE.lock().await;
    let dir = data_dir("accept-and-send");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;
    let grace = login(&mut ui, &homeserver, &accounts[6]).await;
    let grace_rooms = ui.subscribe::<p::Rooms>(Some(&grace), Empty {}).await;
    let frank_rooms = ui.subscribe::<p::Rooms>(Some(&frank), Empty {}).await;

    let create = |name: &str| CreateRoomParams {
        request: json!({ "name": name, "invite": [grace.as_str()] }),
    };
    let join = |room_id: &str| JoinParams {
        id_or_alias: room_id.to_owned(),
        via: vec![],
    };
    let send = |room_id: &str, body: &str| SendParams {
        room_id: room_id.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let joined = |room_id: &str| {
        let room_id = room_id.to_owned();
        move |r: &support::Replica| {
            r.keyed
                .get(&room_id)
                .filter(|room| room["membership"] == "joined")
                .map(|_| ())
        }
    };

    // Accepted the moment the invitation shows, and written to at once,
    // several times over: a sync answer the homeserver put together before
    // the join still carries the invitation, and must not take the room back
    // from joined when it arrives after it.
    for round in 0..3 {
        let room_id = ui
            .request::<p::RoomCreate>(Some(&frank), create(&format!("Porch {round}")))
            .await
            .room_id;
        ui.wait(grace_rooms, "the invitation to the porch", |r| {
            r.keyed.get(&room_id).map(|_| ())
        })
        .await;
        ui.request::<p::RoomJoin>(Some(&grace), join(&room_id))
            .await;
        let timeline = ui
            .subscribe::<p::Timeline>(Some(&grace), live_timeline(&room_id))
            .await;
        ui.request::<p::TimelineSend>(Some(&grace), send(&room_id, "on my way"))
            .await;
        ui.wait(grace_rooms, "Grace on the porch", joined(&room_id))
            .await;
        ui.unsubscribe(timeline);
    }

    // Joined before the invitation has come through the sync: the
    // invitation, older than the join, may arrive after it, and must not
    // turn the room back into one (on Continuwuity, which sends no join
    // after it, that stuck).
    let room_id = ui
        .request::<p::RoomCreate>(Some(&frank), create("Back door"))
        .await
        .room_id;
    ui.request::<p::RoomJoin>(Some(&grace), join(&room_id))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&room_id))
        .await;
    // Frank's message comes through Grace's sync after anything older, the
    // invitation included; the room is joined then. He writes once a sync
    // has brought the room to him.
    ui.wait(frank_rooms, "the back door on Frank's side", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::TimelineSend>(Some(&frank), send(&room_id, "come in"))
        .await;
    ui.wait(timeline, "Frank's answer", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "come in")
            .then_some(())
    })
    .await;
    assert_eq!(
        ui.replica(grace_rooms).keyed[&room_id]["membership"],
        "joined"
    );
    ui.request::<p::TimelineSend>(Some(&grace), send(&room_id, "thanks"))
        .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The connection of the sliding sync that asks about one room's membership.
const MEMBERSHIP_QUESTION: &str = "chat.dirac.membership";

/// The room ID in a client-server API path, such as `/rooms/{roomId}/...`
/// or `/join/{roomId}`, decoded.
fn room_in_path(path: &str) -> Option<String> {
    path.split('/').find_map(|segment| {
        let mut bytes = Vec::new();
        let mut rest = segment.as_bytes();
        while let Some((&first, tail)) = rest.split_first() {
            if first == b'%'
                && let Some(byte) = tail
                    .get(..2)
                    .and_then(|hex| std::str::from_utf8(hex).ok())
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok())
            {
                bytes.push(byte);
                rest = &tail[2..];
            } else {
                bytes.push(first);
                rest = tail;
            }
        }
        String::from_utf8(bytes)
            .ok()
            .filter(|id| id.starts_with('!'))
    })
}

/// Where the read of the account's own member event puts it, if the read
/// decides the question: joined, left or banned ("leave"), or a failure. A
/// read the homeserver does not show (`403`, `404`), and an invitation or a
/// knock, leave it to the sliding sync.
fn question_read_place(status: u16, body: &Value) -> Option<String> {
    match (status, body["content"]["membership"].as_str()) {
        (200, Some("join")) => Some("join".to_owned()),
        (200, Some("leave" | "ban")) => Some("leave".to_owned()),
        (200 | 403 | 404, _) => None,
        _ => Some("none".to_owned()),
    }
}

/// Where the sliding sync of one room puts the account: "join", "invite",
/// "knock", "leave", or "none" for a room it does not serve.
fn question_subscription_place(status: u16, body: &Value, user_id: &str) -> String {
    let Some((_, entry)) = body["rooms"]
        .as_object()
        .and_then(|rooms| rooms.iter().next())
    else {
        return "none".to_owned();
    };
    if status != 200 {
        return "none".to_owned();
    }
    let own = |events: &Value| {
        events.as_array().and_then(|events| {
            events
                .iter()
                .rev()
                .find(|event| event["type"] == "m.room.member" && event["state_key"] == user_id)
                .and_then(|event| event["content"]["membership"].as_str().map(str::to_owned))
        })
    };
    if let Some(stripped) = entry.get("invite_state") {
        return if own(stripped).as_deref() == Some("knock") {
            "knock"
        } else {
            "invite"
        }
        .to_owned();
    }
    match own(&entry["timeline"])
        .or_else(|| own(&entry["required_state"]))
        .as_deref()
    {
        Some("leave" | "ban") => "leave",
        Some("invite") => "invite",
        Some("knock") => "knock",
        _ => "join",
    }
    .to_owned()
}

/// What the proxy in front of Grace's homeserver does with her room-list
/// sync answers in `the_homeserver_settles_a_membership_the_sync_contradicts`.
#[derive(Default)]
struct RoomListRule {
    /// The room the rule looks for.
    room: std::sync::Mutex<String>,
    /// How many questions about each room were asked (by room ID).
    questions: std::sync::Mutex<std::collections::HashMap<String, usize>>,
    /// The rooms whose next read of Grace's own member event is her join's,
    /// which reads it once answered, and no question.
    joined_reads: std::sync::Mutex<std::collections::HashSet<String>>,
    /// Grace's user ID.
    user_id: std::sync::Mutex<String>,
    /// Holds the next answer that carries the room's invitation (`true`) or
    /// the room at all (`false`).
    for_invitation: std::sync::atomic::AtomicBool,
    /// Replaces the room in the next answer that carries it with the copy of
    /// its invitation an earlier answer carried.
    resend_invitation: std::sync::atomic::AtomicBool,
    invitations: std::sync::Mutex<std::collections::HashMap<String, Value>>,
    /// A room left out of every answer, so that only a question can tell
    /// its membership.
    hidden: std::sync::Mutex<Option<String>>,
    /// Joins reach the homeserver, but their answers are lost on the way
    /// back.
    lose_joins: std::sync::atomic::AtomicBool,
    /// Every request of Grace's is answered as by a homeserver that is down.
    down: std::sync::atomic::AtomicBool,
    /// What the answers held for a disputed membership carried of the
    /// account's own membership: "invite_state", "required_state" or
    /// "timeline".
    evidence: std::sync::Mutex<Vec<&'static str>>,
    /// Where each answer to a question about the room put it: "join",
    /// "invite", "knock", "leave" or "none".
    answers: std::sync::Mutex<Vec<String>>,
    /// Puts the copy of the room's invitation an earlier answer carried into
    /// the next answer, whatever it carries.
    inject_invitation: std::sync::atomic::AtomicBool,
    /// How many room-list requests Grace sent, and how many she had sent
    /// when an answer took the injected invitation: the client sends the
    /// next one once it applied that answer.
    lists: std::sync::atomic::AtomicUsize,
    injected_at: std::sync::atomic::AtomicUsize,
}

/// Where a room-list answer's entry for a room carries the account's own
/// membership.
fn own_membership_evidence(entry: &Value, user_id: &str) -> Vec<&'static str> {
    let own = |events: &Value| {
        events.as_array().is_some_and(|events| {
            events
                .iter()
                .any(|event| event["type"] == "m.room.member" && event["state_key"] == user_id)
        })
    };
    let mut found = Vec::new();
    if entry.get("invite_state").is_some() {
        found.push("invite_state");
    }
    if own(&entry["required_state"]) {
        found.push("required_state");
    }
    if own(&entry["timeline"]) {
        found.push("timeline");
    }
    found
}

/// Joins a room so that the sync answer that brings the join is put
/// together before the join's answer reaches the client, whichever the
/// homeserver would send first: the join's answer is held until the room-list
/// answer carrying the room is, which stays held when this returns. Gives
/// that answer.
async fn join_crossed(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    joins: &Arc<Hold>,
    syncs: &Arc<Hold>,
) -> Value {
    syncs.arm();
    joins.arm();
    let joining = ui.start::<p::RoomJoin>(
        Some(account),
        JoinParams {
            id_or_alias: room_id.to_owned(),
            via: vec![],
        },
    );
    joins.caught().await;
    let held = syncs.caught().await;
    joins.release();
    ui.answer::<p::RoomJoin>(joining)
        .await
        .expect("the join went through");
    held
}

/// Has an unencrypted room's messages go into the account's search index.
async fn pick_for_search(ui: &mut Ui, account: &str, room_id: &str) {
    ui.request::<p::SearchPickRoom>(
        Some(account),
        p::search::PickRoomParams {
            room_id: room_id.to_owned(),
            picked: true,
        },
    )
    .await;
}

/// Waits until the account's own member event stored for a room says
/// `membership`.
async fn own_member_is(ui: &mut Ui, account: &str, room_id: &str, membership: &'static str) {
    let members = ui
        .subscribe::<p::RoomState>(
            Some(account),
            RoomStateParams {
                room_id: room_id.to_owned(),
                event_type: "m.room.member".to_owned(),
            },
        )
        .await;
    let account = account.to_owned();
    ui.wait(members, "the account's own member event", |r| {
        r.keyed
            .get(&account)
            .filter(|event| event["content"]["membership"] == membership)
            .map(|_| ())
    })
    .await;
    ui.unsubscribe(members);
}

/// The part of a room ID that shows in a request's query, however it is
/// encoded: after the `!`, up to the server name if the ID has one (room
/// version 12 IDs have none).
fn localpart(room_id: &str) -> &str {
    let id = room_id.strip_prefix('!').expect("a room ID");
    id.split(':').next().unwrap_or(id)
}

/// Each case holds an answer, or a request, at the proxy in front of Grace's
/// homeserver while she or Frank acts, and lets it go after: the order of
/// events is the test's, never a matter of timing.
#[tokio::test(flavor = "multi_thread")]
async fn the_homeserver_settles_a_membership_the_sync_contradicts() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let _frank_and_grace = FRANK_AND_GRACE.lock().await;
    let syncs = Hold::new("syncs");
    let quiet = Hold::new("quiet");
    let joins = Hold::new("joins");
    let leaves = Hold::new("leaves");
    let asks = Hold::new("asks");
    let answered = Arc::new(AtomicUsize::new(0));
    let rule = Arc::new(RoomListRule::default());
    let proxy = {
        let (syncs, quiet, joins, leaves, asks) = (
            syncs.clone(),
            quiet.clone(),
            joins.clone(),
            leaves.clone(),
            asks.clone(),
        );
        let (answered, rule) = (answered.clone(), rule.clone());
        Proxy::start(&homeserver, move |seen| {
            if rule.down.load(SeqCst) {
                return Verdict::Answer(
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "down for the test" }),
                );
            }
            // The question about one room's membership: the read of Grace's
            // own member event, then, unless that read decides it, the
            // sliding sync of the room alone on a connection of its own.
            let read = seen.method == "GET" && seen.path.contains("/state/m.room.member/");
            let subscription = seen.method == "POST"
                && seen.path.ends_with("simplified_msc3575/sync")
                && seen.body["conn_id"] == MEMBERSHIP_QUESTION;
            if read {
                let room = room_in_path(seen.path).unwrap_or_default();
                if rule.joined_reads.lock().unwrap().remove(&room) {
                    return Verdict::Forward;
                }
                *rule.questions.lock().unwrap().entry(room).or_default() += 1;
            }
            if read || subscription {
                let asked_about = {
                    let room = rule.room.lock().unwrap();
                    let about = if read {
                        seen.path.contains(localpart(&room))
                    } else {
                        seen.body["room_subscriptions"].get(room.as_str()).is_some()
                    };
                    (!room.is_empty() && about).then(|| room.clone())
                };
                let (asks, answered, rule) = (asks.clone(), answered.clone(), rule.clone());
                return Verdict::Later(Box::new(move |status, body| {
                    Box::pin(async move {
                        let user_id = rule.user_id.lock().unwrap().clone();
                        // Where the answer puts the account, if it decides
                        // the question; a read not shown leaves it to the
                        // sliding sync.
                        let place = if read {
                            question_read_place(status, &body)
                        } else {
                            Some(question_subscription_place(status, &body, &user_id))
                        };
                        let Some(place) = place else {
                            return (status, body);
                        };
                        // A late answer about the room an earlier case looked
                        // for is not one about the room this case looks for.
                        let room = rule.room.lock().unwrap().clone();
                        let about = asked_about.is_some_and(|asked| asked == room);
                        if about {
                            rule.answers
                                .lock()
                                .unwrap()
                                .push(format!("{status} {place}"));
                        }
                        if about && asks.take() {
                            asks.held(body.clone()).await;
                        }
                        answered.fetch_add(1, SeqCst);
                        (status, body)
                    })
                }));
            }
            if seen.method == "POST" && seen.path.contains("/join") {
                if rule.lose_joins.load(SeqCst) {
                    return Verdict::Edit(Box::new(|_, _| {
                        (
                            400,
                            json!({ "errcode": "M_UNKNOWN", "error": "lost on the way" }),
                        )
                    }));
                }
                if let Some(room) = room_in_path(seen.path) {
                    rule.joined_reads.lock().unwrap().insert(room);
                }
                return joins.answer(|_| true);
            }
            if seen.method == "POST" && seen.path.ends_with("/leave") {
                return leaves.answer(|_| true);
            }
            if !(seen.method == "POST"
                && seen.path.ends_with("simplified_msc3575/sync")
                && seen.body["conn_id"] == "room-list")
            {
                return Verdict::Forward;
            }
            rule.lists.fetch_add(1, SeqCst);
            // The same request sent again (the same connection, from the
            // same position) while an answer to it is held takes that
            // answer.
            let request = format!(
                "{} {}",
                seen.body["conn_id"],
                seen.query
                    .split('&')
                    .find(|part| part.starts_with("pos="))
                    .unwrap_or("no position")
            );
            if let Some(verdict) = syncs.resent(&request) {
                return verdict;
            }
            if quiet.take() {
                let quiet = quiet.clone();
                return Verdict::Wait(Box::pin(async move {
                    quiet.held(Value::Null).await;
                    Verdict::Forward
                }));
            }
            let (syncs, rule) = (syncs.clone(), rule.clone());
            Verdict::Later(Box::new(move |status, mut body| {
                Box::pin(async move {
                    if let Some(hidden) = rule.hidden.lock().unwrap().clone()
                        // Not `body["rooms"]`: on an answer without rooms
                        // (Tuwunel leaves the key out), that would put a null
                        // there, which no client can read.
                        && let Some(rooms) = body.get_mut("rooms").and_then(Value::as_object_mut)
                    {
                        rooms.remove(&hidden);
                    }
                    if let Some(rooms) = body["rooms"].as_object() {
                        let mut invitations = rule.invitations.lock().unwrap();
                        for (room_id, entry) in rooms {
                            if entry.get("invite_state").is_some() {
                                invitations.insert(room_id.clone(), entry.clone());
                            }
                        }
                    }
                    let room = rule.room.lock().unwrap().clone();
                    if rule.inject_invitation.swap(false, SeqCst) {
                        let copy = rule.invitations.lock().unwrap().get(&room).cloned();
                        body["rooms"][&room] = copy.expect("an invitation to inject");
                        rule.injected_at.store(rule.lists.load(SeqCst), SeqCst);
                    }
                    let entry = body["rooms"].get(&room).cloned();
                    if entry
                        .as_ref()
                        .is_some_and(|entry| entry.get("invite_state").is_none())
                        && rule.resend_invitation.swap(false, SeqCst)
                    {
                        let copy = rule.invitations.lock().unwrap().get(&room).cloned();
                        body["rooms"][&room] = copy.expect("an invitation to resend");
                    }
                    let wanted = match &entry {
                        None => false,
                        Some(entry) => {
                            !rule.for_invitation.load(SeqCst) || entry.get("invite_state").is_some()
                        }
                    };
                    if wanted && syncs.take() {
                        let entry = &body["rooms"][&room];
                        let user_id = rule.user_id.lock().unwrap().clone();
                        rule.evidence
                            .lock()
                            .unwrap()
                            .extend(own_membership_evidence(entry, &user_id));
                        return syncs.hold_answer(Some(request), status, body).await;
                    }
                    (status, body)
                })
            }))
        })
        .await
    };
    let look_for = |room_id: &str, invitation: bool| {
        *rule.room.lock().unwrap() = room_id.to_owned();
        rule.for_invitation.store(invitation, SeqCst);
    };

    let dir = data_dir("membership-doubt");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;
    let grace = login(&mut ui, &proxy.url, &accounts[6]).await;
    *rule.user_id.lock().unwrap() = grace.clone();
    // An answer held for a case carries Grace's invitation to the room,
    // whether the homeserver sent it or the rule put it in again; a resend
    // the answer did not need is not left for a later one.
    let carries_invitation = |held: &Value, room_id: &str| {
        rule.resend_invitation.store(false, SeqCst);
        let evidence = own_membership_evidence(&held["rooms"][room_id], &grace);
        assert!(
            evidence.contains(&"invite_state"),
            "the held answer carries the invitation: {evidence:?}"
        );
    };
    stored_index_choice(&mut ui, &grace, true).await;
    let grace_rooms = ui.subscribe::<p::Rooms>(Some(&grace), Empty {}).await;
    let frank_rooms = ui.subscribe::<p::Rooms>(Some(&frank), Empty {}).await;
    let continuwuity =
        matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success());

    let create = |name: &str, invite: bool| CreateRoomParams {
        request: if invite {
            json!({ "name": name, "invite": [grace.as_str()] })
        } else {
            json!({ "name": name })
        },
    };
    let join = |room_id: &str| JoinParams {
        id_or_alias: room_id.to_owned(),
        via: vec![],
    };
    let send = |room_id: &str, body: &str| SendParams {
        room_id: room_id.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let grace_as = |room_id: &str| MemberActionParams {
        room_id: room_id.to_owned(),
        user_id: grace.clone(),
        reason: None,
    };
    let shown_as = |room_id: &str, membership: &'static str| {
        let room_id = room_id.to_owned();
        move |r: &support::Replica| {
            r.keyed
                .get(&room_id)
                .filter(|room| room["membership"] == membership)
                .map(|_| ())
        }
    };
    // Each question begins with the read of Grace's own member event (her
    // join reads it too, once, which the proxy leaves out); no classic sync
    // is ever sent.
    let asked = |room_id: &str| {
        rule.questions
            .lock()
            .unwrap()
            .get(room_id)
            .copied()
            .unwrap_or(0)
    };
    let asked_in_all = || rule.questions.lock().unwrap().values().sum::<usize>();
    let classic_syncs = || proxy.count("GET /_matrix/client/v3/sync?");

    eprintln!("case 1");
    // 1. The invitation's first delivery is held while Grace joins from the
    // room's ID, and arrives after the join's answer. The room shows as
    // joined while the homeserver is asked, and a message written then goes
    // out.
    let porch = ui
        .request::<p::RoomCreate>(Some(&frank), create("Porch", false))
        .await
        .room_id;
    // Frank acts in each room once a sync has brought it to him.
    ui.wait(frank_rooms, "the porch on Frank's side", |r| {
        r.keyed.get(&porch).map(|_| ())
    })
    .await;
    let frank_porch = ui
        .subscribe::<p::Timeline>(Some(&frank), live_timeline(&porch))
        .await;
    look_for(&porch, true);
    syncs.arm();
    ui.request::<p::RoomInvite>(Some(&frank), grace_as(&porch))
        .await;
    carries_invitation(&syncs.caught().await, &porch);
    ui.request::<p::RoomJoin>(Some(&grace), join(&porch)).await;
    let before = asked(&porch);
    asks.arm();
    syncs.release();
    asks.caught().await;
    assert_eq!(asked(&porch), before + 1, "the porch was asked about once");
    // The held answer brought the porch to Grace's list.
    let shown = ui
        .wait(grace_rooms, "the porch in Grace's list", |r| {
            r.keyed.get(&porch).map(|room| room["membership"].clone())
        })
        .await;
    assert_eq!(shown, "joined", "joined while the homeserver is asked");
    // Picked for search: an unencrypted room's messages go in only so.
    pick_for_search(&mut ui, &grace, &porch).await;
    ui.request::<p::TimelineSend>(Some(&grace), send(&porch, "on my way"))
        .await;
    // It reaches Frank while the question is still held.
    ui.wait(frank_porch, "Grace's message on the porch", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "on my way")
            .then_some(())
    })
    .await;
    asks.release();
    ui.unsubscribe(frank_porch);
    let porch_timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&porch))
        .await;
    ui.request::<p::TimelineSend>(Some(&frank), send(&porch, "come in"))
        .await;
    ui.wait(porch_timeline, "Frank's answer on the porch", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "come in")
            .then_some(())
    })
    .await;
    assert_eq!(
        ui.replica(grace_rooms).keyed[&porch]["membership"],
        "joined"
    );
    // The porch stays in Grace's search, with what was said there.
    let found = indexed_bodies(&mut ui, &grace, &porch, "come in").await;
    assert!(
        found.iter().any(|body| body == "on my way"),
        "the porch's messages are searchable: {found:?}"
    );
    // The account's own member event stored for the porch is the join.
    own_member_is(&mut ui, &grace, &porch, "join").await;

    eprintln!("case 2");
    // 2. The invitation was shown, and Grace joins; the sync answer after the
    // join's answer carries the invitation again in place of the join, as
    // one the homeserver put together before the join would.
    let hall = ui
        .request::<p::RoomCreate>(Some(&frank), create("Hall", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the hall",
        shown_as(&hall, "invited"),
    )
    .await;
    ui.wait(frank_rooms, "the hall on Frank's side", |r| {
        r.keyed.get(&hall).map(|_| ())
    })
    .await;
    let frank_hall = ui
        .subscribe::<p::Timeline>(Some(&frank), live_timeline(&hall))
        .await;
    look_for(&hall, false);
    rule.resend_invitation.store(true, SeqCst);
    let held = join_crossed(&mut ui, &grace, &hall, &joins, &syncs).await;
    carries_invitation(&held, &hall);
    // Grace opens the hall at once: the SDK gives up the request whose
    // answer is held and sends it again at the same position, which takes
    // that answer. It still crosses the join.
    let hall_timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&hall))
        .await;
    let deadline = tokio::time::Instant::now() + PATIENCE;
    while !syncs.was_resent() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the room-list request was not sent again"
        );
        ui.pump(std::time::Duration::from_millis(100)).await;
    }
    let before = asked(&hall);
    asks.arm();
    syncs.release();
    asks.caught().await;
    assert_eq!(asked(&hall), before + 1, "the hall was asked about once");
    // The list shows the hall joined once an answer carried it; the one
    // held, with the invitation, is the first.
    ui.wait(grace_rooms, "the hall joined", shown_as(&hall, "joined"))
        .await;
    ui.request::<p::TimelineSend>(Some(&grace), send(&hall, "here"))
        .await;
    ui.wait(frank_hall, "Grace's message in the hall", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "here")
            .then_some(())
    })
    .await;
    asks.release();
    ui.unsubscribe(frank_hall);
    ui.request::<p::TimelineSend>(Some(&frank), send(&hall, "welcome"))
        .await;
    ui.wait(hall_timeline, "Frank's welcome in the hall", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "welcome")
            .then_some(())
    })
    .await;
    assert_eq!(ui.replica(grace_rooms).keyed[&hall]["membership"], "joined");
    ui.unsubscribe(hall_timeline);

    let message_arrives = |body: &'static str| {
        move |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .any(|(_, said)| *said == body)
                .then_some(())
        }
    };

    eprintln!("case 1b");
    // 1b. The other way round: the invitation's first delivery is let go
    // before the answer to Grace's join, which then finds the room an
    // invitation. No sync request reaches the homeserver until the join's
    // answer is in, so that only the homeserver's answer to the question
    // can say joined.
    let gate = ui
        .request::<p::RoomCreate>(Some(&frank), create("Gate", false))
        .await
        .room_id;
    ui.wait(frank_rooms, "the gate on Frank's side", |r| {
        r.keyed.get(&gate).map(|_| ())
    })
    .await;
    look_for(&gate, true);
    syncs.arm();
    ui.request::<p::RoomInvite>(Some(&frank), grace_as(&gate))
        .await;
    carries_invitation(&syncs.caught().await, &gate);
    joins.arm();
    let joining = ui.start::<p::RoomJoin>(Some(&grace), join(&gate));
    joins.caught().await;
    quiet.arm();
    syncs.release();
    ui.wait(
        grace_rooms,
        "the gate's invitation",
        shown_as(&gate, "invited"),
    )
    .await;
    quiet.caught().await;
    let before = asked(&gate);
    asks.arm();
    joins.release();
    ui.answer::<p::RoomJoin>(joining)
        .await
        .expect("the join went through");
    // Joined as soon as the join is answered, and usable, while the
    // homeserver is still asked.
    ui.wait(
        grace_rooms,
        "the gate joined while asked",
        shown_as(&gate, "joined"),
    )
    .await;
    asks.caught().await;
    quiet.release();
    let frank_gate = ui
        .subscribe::<p::Timeline>(Some(&frank), live_timeline(&gate))
        .await;
    ui.request::<p::TimelineSend>(Some(&grace), send(&gate, "through the gate"))
        .await;
    ui.wait(
        frank_gate,
        "Grace's message at the gate",
        message_arrives("through the gate"),
    )
    .await;
    assert_eq!(asked(&gate), before + 1, "the gate was asked about once");
    asks.release();
    ui.unsubscribe(frank_gate);

    eprintln!("case 1c");
    // 1c. Grace declines an invitation, and the sync brings the invitation
    // again before the decline's answer: the invitation is gone from her
    // list as soon as the decline is answered, also while the homeserver is
    // asked, and the room is forgotten as a decline asks.
    let stoop = ui
        .request::<p::RoomCreate>(Some(&frank), create("Stoop", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the stoop",
        shown_as(&stoop, "invited"),
    )
    .await;
    look_for(&stoop, true);
    leaves.arm();
    let declining = ui.start::<p::RoomLeave>(
        Some(&grace),
        RoomParams {
            room_id: stoop.clone(),
        },
    );
    leaves.caught().await;
    rule.inject_invitation.store(true, SeqCst);
    ui.request::<p::TimelineSend>(Some(&frank), send(&porch, "anyone home"))
        .await;
    let deadline = tokio::time::Instant::now() + PATIENCE;
    while rule.inject_invitation.load(SeqCst)
        || rule.lists.load(SeqCst) <= rule.injected_at.load(SeqCst)
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "no answer brought the stoop's invitation again"
        );
        ui.pump(std::time::Duration::from_millis(100)).await;
    }
    assert_eq!(
        ui.replica(grace_rooms).keyed[&stoop]["membership"],
        "invited"
    );
    asks.arm();
    leaves.release();
    ui.answer::<p::RoomLeave>(declining)
        .await
        .expect("the decline went through");
    ui.wait(grace_rooms, "the stoop's invitation gone", |r| {
        r.keyed
            .get(&stoop)
            .is_none_or(|room| room["membership"] != "invited")
            .then_some(())
    })
    .await;
    asks.take();
    asks.release();
    // Forgotten, whether or not the homeserver was asked first.
    ui.wait(grace_rooms, "the stoop forgotten", |r| {
        (!r.keyed.contains_key(&stoop)).then_some(())
    })
    .await;

    eprintln!("case 2b");
    // 2b. The question's answer is held while Frank kicks Grace and invites
    // her again: the newer invitation the sync brings stands, and the answer
    // given before it is dropped and the room asked about again.
    let shed = ui
        .request::<p::RoomCreate>(Some(&frank), create("Shed", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the shed",
        shown_as(&shed, "invited"),
    )
    .await;
    ui.wait(frank_rooms, "the shed on Frank's side", |r| {
        r.keyed.get(&shed).map(|_| ())
    })
    .await;
    look_for(&shed, false);
    rule.resend_invitation.store(true, SeqCst);
    syncs.arm();
    let held = join_crossed(&mut ui, &grace, &shed, &joins, &syncs).await;
    carries_invitation(&held, &shed);
    let before = asked(&shed);
    asks.arm();
    syncs.release();
    asks.caught().await;
    ui.request::<p::RoomKick>(Some(&frank), grace_as(&shed))
        .await;
    ui.request::<p::RoomInvite>(Some(&frank), grace_as(&shed))
        .await;
    ui.wait(
        grace_rooms,
        "the shed's new invitation",
        shown_as(&shed, "invited"),
    )
    .await;
    asks.release();
    let mut waited = 0;
    while asked(&shed) < before + 2 {
        assert!(waited < 120, "the shed was not asked about again");
        ui.pump(std::time::Duration::from_millis(250)).await;
        waited += 1;
    }
    ui.pump(std::time::Duration::from_secs(1)).await;
    assert_eq!(
        ui.replica(grace_rooms)
            .keyed
            .get(&shed)
            .map(|room| room["membership"].clone()),
        Some(json!("invited")),
        "the answer given before the new invitation was dropped; answers: {:?}",
        rule.answers.lock().unwrap()
    );

    eprintln!("case 4b");
    // 4b. The sync brings Grace's join before the join's answer: the answer
    // changes nothing, and nothing is asked.
    let loft = ui
        .request::<p::RoomCreate>(Some(&frank), create("Loft", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the loft",
        shown_as(&loft, "invited"),
    )
    .await;
    ui.wait(frank_rooms, "the loft on Frank's side", |r| {
        r.keyed.get(&loft).map(|_| ())
    })
    .await;
    let before = asked(&loft);
    joins.arm();
    let joining = ui.start::<p::RoomJoin>(Some(&grace), join(&loft));
    joins.caught().await;
    if continuwuity {
        // Its sync can leave out a join that a room-list request sent during
        // the join crossed, for good: that request's answer has a position
        // past the join without it (seen on 62c8f0029 too, where the first
        // comparison with the joined rooms happened to fall here). Shown
        // joined by the sync if it brings it, else by the join's answer.
        let by_sync = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            ui.wait(
                grace_rooms,
                "the loft joined by the sync",
                shown_as(&loft, "joined"),
            ),
        )
        .await
        .is_ok();
        eprintln!("Continuwuity: the loft joined by the sync before the answer: {by_sync}");
    } else {
        ui.wait(
            grace_rooms,
            "the loft joined by the sync",
            shown_as(&loft, "joined"),
        )
        .await;
    }
    joins.release();
    ui.answer::<p::RoomJoin>(joining)
        .await
        .expect("the join went through");
    ui.wait(grace_rooms, "the loft joined", shown_as(&loft, "joined"))
        .await;
    let frank_loft = ui
        .subscribe::<p::Timeline>(Some(&frank), live_timeline(&loft))
        .await;
    ui.request::<p::TimelineSend>(Some(&grace), send(&loft, "up here"))
        .await;
    ui.wait(
        frank_loft,
        "Grace's message in the loft",
        message_arrives("up here"),
    )
    .await;
    ui.unsubscribe(frank_loft);
    if continuwuity {
        // Its sync answers after a join can still carry the invitation; such
        // an answer crossing the join is asked about.
        eprintln!(
            "questions about the loft on Continuwuity: {}",
            asked(&loft) - before
        );
    } else {
        assert_eq!(asked(&loft), before, "nothing was asked about the loft");
    }

    eprintln!("case 5b");
    // 5b. A kick after the sync has passed the join is news: shown at once,
    // with nothing asked. Continuwuity's sync never tells of a kick, but its
    // room list's count falls in the same moment: the loft is asked about
    // then, with nothing else to set it off.
    let before = asked(&loft);
    let kicked_at = std::time::Instant::now();
    ui.request::<p::RoomKick>(Some(&frank), grace_as(&loft))
        .await;
    ui.wait(grace_rooms, "the loft left after the kick", |r| {
        r.keyed
            .get(&loft)
            .is_none_or(|room| room["membership"] != "joined")
            .then_some(())
    })
    .await;
    let took = kicked_at.elapsed();
    eprintln!("the loft left {took:?} after the kick");
    // On Continuwuity the count comes with the next room-list answer. That
    // is at once after a kick, except for a connection that never had the
    // loft's join (4b): Continuwuity then wakes it for nothing in the loft,
    // and the answer comes when its long poll ends, 30 seconds on.
    let bound = std::time::Duration::from_secs(if continuwuity { 40 } else { 10 });
    assert!(
        took < bound,
        "the loft took {took:?} to close after the kick"
    );
    if continuwuity {
        assert!(
            asked(&loft) > before,
            "the loft was asked about after the kick"
        );
    } else {
        assert_eq!(asked(&loft), before, "nothing was asked about the kick");
    }

    eprintln!("case 3");
    // 3. Kicked and invited again with the same invitation, while no sync
    // request of Grace's has reached the homeserver: her next answer shows
    // the invitation alone, never the kick, and it is shown.
    look_for(&hall, false);
    quiet.arm();
    ui.request::<p::TimelineSend>(Some(&frank), send(&hall, "one moment"))
        .await;
    quiet.caught().await;
    ui.request::<p::RoomKick>(Some(&frank), grace_as(&hall))
        .await;
    ui.request::<p::RoomInvite>(Some(&frank), grace_as(&hall))
        .await;
    quiet.release();
    ui.wait(
        grace_rooms,
        "the hall's new invitation",
        shown_as(&hall, "invited"),
    )
    .await;

    eprintln!("case 4");
    // 4. Kicked and invited again while the answer to Grace's join is held:
    // the homeserver took the join, and the invitation after it is what
    // stands.
    let yard = ui
        .request::<p::RoomCreate>(Some(&frank), create("Yard", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the yard",
        shown_as(&yard, "invited"),
    )
    .await;
    ui.wait(frank_rooms, "the yard on Frank's side", |r| {
        r.keyed.get(&yard).map(|_| ())
    })
    .await;
    joins.arm();
    let joining = ui.start::<p::RoomJoin>(Some(&grace), join(&yard));
    joins.caught().await;
    ui.request::<p::RoomKick>(Some(&frank), grace_as(&yard))
        .await;
    ui.request::<p::RoomInvite>(Some(&frank), grace_as(&yard))
        .await;
    joins.release();
    ui.answer::<p::RoomJoin>(joining)
        .await
        .expect("the join went through");
    ui.wait(
        grace_rooms,
        "the yard an invitation again",
        shown_as(&yard, "invited"),
    )
    .await;

    eprintln!("case 5");
    // 5. The sync answer carrying Grace's join is held while she leaves
    // again: it arrives after the leave's answer, and the room stays left.
    // What else it brought of the room is kept: her join in the timeline.
    let attic = ui
        .request::<p::RoomCreate>(Some(&frank), create("Attic", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the attic",
        shown_as(&attic, "invited"),
    )
    .await;
    look_for(&attic, false);
    syncs.arm();
    ui.request::<p::RoomJoin>(Some(&grace), join(&attic)).await;
    let held = syncs.caught().await;
    let own_join = |events: &Value| {
        events.as_array().is_some_and(|events| {
            events.iter().any(|e| {
                e["type"] == "m.room.member"
                    && e["state_key"] == grace.as_str()
                    && e["content"]["membership"] == "join"
            })
        })
    };
    assert!(
        own_join(&held["rooms"][&attic]["timeline"]),
        "the held answer has Grace's join in its timeline"
    );
    ui.request::<p::RoomLeave>(
        Some(&grace),
        RoomParams {
            room_id: attic.clone(),
        },
    )
    .await;
    let before = (asked_in_all(), answered.load(SeqCst), asked(&attic));
    syncs.release();
    // Two messages on the porch come through Grace's sync after the held
    // answer, and after any question it raised was answered.
    for ping in ["knock", "knock again"] {
        ui.request::<p::TimelineSend>(Some(&frank), send(&porch, ping))
            .await;
        ui.wait(porch_timeline, "Frank's knock on the porch", |r| {
            messages(&r.list)
                .iter()
                .any(|(_, body)| *body == ping)
                .then_some(())
        })
        .await;
        let mut waited = 0;
        while answered.load(SeqCst) - before.1 < asked_in_all() - before.0 {
            assert!(waited < 240, "a question was never answered");
            ui.pump(std::time::Duration::from_millis(250)).await;
            waited += 1;
        }
        assert!(
            ui.replica(grace_rooms)
                .keyed
                .get(&attic)
                .is_none_or(|room| room["membership"] != "joined"),
            "the attic came back after the leave"
        );
    }
    eprintln!(
        "questions about the attic after its held answer: {}",
        asked(&attic) - before.2
    );
    // What the held answer brought of the attic is there, though its
    // membership was not taken in: Grace's join in the timeline, paged back
    // to as the view does when it is not full: the sync after the held
    // answer may skip part of the room's history, and leave the join behind
    // that gap. The account's own member event
    // stored is the leave, from the homeserver's answer.
    let joined_item = |list: &[Value]| {
        list.iter().any(|item| {
            item["body"]["t"] == "membership"
                && item["body"]["userId"] == grace.as_str()
                && item["body"]["content"]["membership"] == "join"
        })
    };
    let fetched = || proxy.count_all(&["/messages", localpart(&attic)]);
    let fetched_before = fetched();
    let attic_timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&attic))
        .await;
    if !joined_item(&ui.replica(attic_timeline).list) {
        ui.request::<p::TimelinePaginate>(
            Some(&grace),
            PaginateParams {
                room_id: attic.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
    }
    ui.wait(
        attic_timeline,
        "Grace's join in the attic's timeline",
        |r| joined_item(&r.list).then_some(()),
    )
    .await;
    ui.unsubscribe(attic_timeline);
    eprintln!(
        "the attic's history fetched once open: {} times",
        fetched() - fetched_before
    );
    // The stored own member is the homeserver's leave where the held answer
    // disputed the membership, which it does with her join in its
    // `required_state`. Continuwuity sends the join only in the timeline,
    // which says nothing of the membership: nothing is disputed there, and
    // nothing asked.
    if own_join(&held["rooms"][&attic]["required_state"]) {
        assert!(
            asked(&attic) > before.2,
            "the attic's disputed membership was asked about"
        );
        own_member_is(&mut ui, &grace, &attic, "leave").await;
    } else {
        eprintln!("the attic's held answer had Grace's join only in its timeline");
        assert_eq!(
            asked(&attic),
            before.2,
            "nothing was asked about the attic's timeline"
        );
    }

    eprintln!("case 8");
    // 8. Closed while the question about a room in doubt is held: started
    // again, the room is still in doubt, asked about, and settled.
    let porch2 = ui
        .request::<p::RoomCreate>(Some(&frank), create("Hallway", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the hallway",
        shown_as(&porch2, "invited"),
    )
    .await;
    look_for(&porch2, false);
    rule.resend_invitation.store(true, SeqCst);
    let held = join_crossed(&mut ui, &grace, &porch2, &joins, &syncs).await;
    carries_invitation(&held, &porch2);
    // From here on only a question tells the hallway's membership: a later
    // sync answer showing the join would settle it as news.
    *rule.hidden.lock().unwrap() = Some(porch2.clone());
    asks.arm();
    syncs.release();
    asks.caught().await;
    let before = asked(&porch2);
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    asks.release();
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let grace_rooms = ui.subscribe::<p::Rooms>(Some(&grace), Empty {}).await;
    // Shown as the join left it all along; asked about once started again.
    let mut waited = 0;
    while asked(&porch2) == before {
        assert!(
            waited < 120,
            "the hallway was not asked about after the restart"
        );
        ui.pump(std::time::Duration::from_millis(250)).await;
        waited += 1;
    }
    ui.wait(
        grace_rooms,
        "the hallway joined after the restart",
        shown_as(&porch2, "joined"),
    )
    .await;
    *rule.hidden.lock().unwrap() = None;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&porch2))
        .await;
    ui.request::<p::TimelineSend>(Some(&grace), send(&porch2, "back again"))
        .await;
    ui.wait(
        timeline,
        "Grace's message in the hallway",
        message_arrives("back again"),
    )
    .await;
    ui.unsubscribe(timeline);
    // Only the homeserver's answer told of the join: its member event is
    // what is stored, and the hallway is searchable.
    own_member_is(&mut ui, &grace, &porch2, "join").await;
    pick_for_search(&mut ui, &grace, &porch2).await;
    let found = indexed_bodies(&mut ui, &grace, &porch2, "back again").await;
    assert_eq!(found, ["back again"], "the hallway is searchable");

    eprintln!("case 9");
    // 9. A join whose answer was lost, in a store that still shows the
    // invitation, and a sync that never tells; Dirac starts again while the
    // homeserver cannot be reached. The invitation stays as stored until the
    // homeserver is back, and is asked about then and shown joined.
    let cellar = ui
        .request::<p::RoomCreate>(Some(&frank), create("Cellar", true))
        .await
        .room_id;
    ui.wait(
        grace_rooms,
        "the invitation to the cellar",
        shown_as(&cellar, "invited"),
    )
    .await;
    *rule.hidden.lock().unwrap() = Some(cellar.clone());
    rule.lose_joins.store(true, SeqCst);
    let lost = ui.start::<p::RoomJoin>(Some(&grace), join(&cellar));
    ui.answer::<p::RoomJoin>(lost)
        .await
        .expect_err("the join's answer was lost");
    rule.lose_joins.store(false, SeqCst);
    assert_eq!(
        ui.replica(grace_rooms).keyed[&cellar]["membership"],
        "invited"
    );
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    rule.down.store(true, SeqCst);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let grace_rooms = ui.subscribe::<p::Rooms>(Some(&grace), Empty {}).await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&grace), Empty {})
        .await;
    ui.wait(session, "Grace's sync to lose the homeserver", |r| {
        (r.value["sync"] == "offline").then_some(())
    })
    .await;
    assert_eq!(
        ui.replica(grace_rooms).keyed[&cellar]["membership"],
        "invited",
        "shown as stored while the homeserver is away"
    );
    let before = asked(&cellar);
    rule.down.store(false, SeqCst);
    ui.wait(session, "Grace's sync back", |r| {
        (r.value["sync"] == "running").then_some(())
    })
    .await;
    ui.unsubscribe(session);
    ui.wait(
        grace_rooms,
        "the cellar joined once the homeserver is back",
        shown_as(&cellar, "joined"),
    )
    .await;
    assert!(asked(&cellar) > before, "the cellar was asked about");
    *rule.hidden.lock().unwrap() = None;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&cellar))
        .await;
    ui.request::<p::TimelineSend>(Some(&grace), send(&cellar, "down here"))
        .await;
    ui.wait(
        timeline,
        "Grace's message in the cellar",
        message_arrives("down here"),
    )
    .await;
    ui.unsubscribe(timeline);

    let evidence = rule.evidence.lock().unwrap().clone();
    eprintln!("own membership in the held answers: {evidence:?}");
    assert!(
        !evidence.is_empty(),
        "no held answer carried the account's own membership"
    );
    // Every question went without a classic sync, which on Continuwuity
    // takes what is queued for the device. (On Synapse and Tuwunel the
    // unread counts sample rooms with one, which they answer without taking
    // anything; see `ledger/samples.rs`.)
    let about_rooms: usize = [
        &porch, &hall, &gate, &stoop, &shed, &loft, &yard, &attic, &porch2, &cellar,
    ]
    .iter()
    .map(|room_id| proxy.count_all(&["GET /_matrix/client/v3/sync?", localpart(room_id)]))
    .sum();
    if continuwuity {
        assert_eq!(about_rooms, 0, "classic syncs about the test's rooms");
    }
    eprintln!("classic syncs about the test's rooms: {about_rooms}");
    eprintln!("classic syncs about no room: {}", classic_syncs());

    for room_id in [&hall, &yard, &gate, &shed, &porch2, &cellar] {
        let leaving = ui.start::<p::RoomLeave>(
            Some(&grace),
            RoomParams {
                room_id: room_id.clone(),
            },
        );
        let _ = ui.answer::<p::RoomLeave>(leaving).await;
    }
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
    // The account of `spaces_list_their_children`, which neither looks at
    // the rooms made here nor does anything with encryption.
    assert!(accounts.len() >= 3, "this test needs a third account");
    let dir = data_dir("threads");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let heidi = login(&mut ui, &homeserver, &accounts[2]).await;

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
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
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

    // A notice of one's own can be edited like any other message.
    ui.request::<p::TimelineSend>(
        Some(&heidi),
        SendParams {
            content: json!({ "msgtype": "m.notice", "body": "the yard opens at nine" }),
            ..send(Focus::Live, "")
        },
    )
    .await;
    let notice_id = ui
        .wait(room_timeline, "the notice, sent and editable", |r| {
            let (notice, _) = messages(&r.list)
                .into_iter()
                .find(|(_, body)| *body == "the yard opens at nine")?;
            (notice["eventId"].is_string() && notice["editable"] == true)
                .then(|| notice["id"].as_str().unwrap().to_owned())
        })
        .await;
    ui.request::<p::TimelineEdit>(
        Some(&heidi),
        EditParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: notice_id,
            content: json!({ "msgtype": "m.notice", "body": "the yard opens at ten" }),
            mentions: None,
            edit_id: None,
        },
    )
    .await;
    ui.wait(room_timeline, "the edited notice", |r| {
        r.list
            .iter()
            .any(|item| {
                item["body"]["content"]["body"] == "the yard opens at ten"
                    && item["body"]["content"]["msgtype"] == "m.notice"
                    && item["edited"] == true
            })
            .then_some(())
    })
    .await;

    // Clients without thread support show a reply sent into the thread as an
    // answer to the thread's last message, not to a reaction or an edit that
    // came after it.
    let boat_event = messages(&ui.replica(thread_timeline).list)
        .into_iter()
        .find(|(_, body)| *body == "a boat")
        .map(|(item, _)| item["eventId"].as_str().unwrap().to_owned())
        .expect("the boat in the thread");
    // Sent past the timeline, so that they come back by sync like anyone
    // else's, not as answers to the timeline's own sends.
    for (kind, txn, content) in [
        (
            "m.reaction",
            "boat-reaction",
            json!({ "m.relates_to": {
                "rel_type": "m.annotation", "event_id": boat_event, "key": "👍",
            } }),
        ),
        (
            "m.room.message",
            "boat-edit",
            json!({
                "msgtype": "m.text",
                "body": "* a big boat",
                "m.new_content": { "msgtype": "m.text", "body": "a big boat" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": boat_event },
            }),
        ),
    ] {
        ui.request::<p::RawRequest>(
            Some(&heidi),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/send/{kind}/test-raw-{txn}"),
                query: None,
                body: Some(content),
            },
        )
        .await;
    }
    ui.wait(thread_timeline, "the boat, edited and reacted to", |r| {
        r.list
            .iter()
            .any(|item| {
                item["eventId"] == boat_event.as_str()
                    && item["edited"] == true
                    && item["reactions"].as_array().is_some_and(|r| !r.is_empty())
            })
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineSend>(Some(&heidi), send(thread.clone(), "with sails"))
        .await;
    let sails = ui
        .wait(thread_timeline, "the sails, sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "with sails")
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        })
        .await;
    let sent = ui
        .request::<p::RawRequest>(
            Some(&heidi),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/event/{sails}"),
                query: None,
                body: None,
            },
        )
        .await;
    let relation = &sent["content"]["m.relates_to"];
    assert_eq!(relation["rel_type"], "m.thread", "{sent}");
    assert_eq!(relation["event_id"], root_id.as_str(), "{sent}");
    assert_eq!(
        relation["m.in_reply_to"]["event_id"],
        boat_event.as_str(),
        "the fallback answers the thread's last message: {sent}"
    );
    assert_eq!(relation["is_falling_back"], true, "{sent}");

    // v1.9.3's rule: the newest sent event that is in this thread and that the
    // timeline shows. An event the timeline hides (here a type it does not
    // know) and a reply that was removed are passed over; the removed one
    // deliberately, so that old clients do not quote a hole.
    let raw = |method: &str, path: String, body: Option<Value>| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body,
    };
    ui.request::<p::RawRequest>(
        Some(&heidi),
        raw(
            "PUT",
            format!(
                "/_matrix/client/v3/rooms/{room_id}/send/com.example.plank/test-raw-hidden-plank"
            ),
            Some(json!({ "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": root_id,
                "is_falling_back": true,
                "m.in_reply_to": { "event_id": sails },
            } })),
        ),
    )
    .await;
    ui.request::<p::RawRequest>(
        Some(&heidi),
        raw(
            "PUT",
            format!("/_matrix/client/v3/rooms/{room_id}/redact/{sails}/sails-removed"),
            Some(json!({})),
        ),
    )
    .await;
    // A removed reply loses its thread relation: the thread's timeline shows
    // it removed, or no longer at all.
    ui.wait(thread_timeline, "the sails removed", |r| {
        (!r.list
            .iter()
            .any(|item| item["eventId"] == sails.as_str() && item["body"]["t"] != "redacted"))
        .then_some(())
    })
    .await;
    /// The event of the message `body` once the timeline shows it sent, as
    /// the homeserver has it.
    async fn sent_in(ui: &mut Ui, heidi: &str, room_id: &str, timeline: u32, body: &str) -> Value {
        let id = ui
            .wait(timeline, body, |r| {
                messages(&r.list)
                    .iter()
                    .find(|(_, b)| *b == body)
                    .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
            })
            .await;
        ui.request::<p::RawRequest>(
            Some(heidi),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/event/{id}"),
                query: None,
                body: None,
            },
        )
        .await
    }
    ui.request::<p::TimelineSend>(Some(&heidi), send(thread.clone(), "with oars"))
        .await;
    let oars = sent_in(&mut ui, &heidi, &room_id, thread_timeline, "with oars").await;
    assert_eq!(
        oars["content"]["m.relates_to"]["m.in_reply_to"]["event_id"],
        boat_event.as_str(),
        "neither the hidden event nor the removed reply: {oars}"
    );

    // A reply this device cannot decrypt is shown, so it is the fallback: its
    // thread relation is read in the clear, as v1.9.3 read it.
    let cipher = ui
        .request::<p::RawRequest>(
            Some(&heidi),
            raw(
                "PUT",
                format!(
                    "/_matrix/client/v3/rooms/{room_id}/send/m.room.encrypted/test-raw-cipher-reply"
                ),
                Some(json!({
                    "algorithm": "m.megolm.v1.aes-sha2",
                    "sender_key": "bm90LWEtcmVhbC1rZXktanVzdC1hLXRlc3Q",
                    "device_id": "INVENTED",
                    "session_id": "bm8tc3VjaC1zZXNzaW9uLWZvci10aGlzLXRlc3Q",
                    "ciphertext": "AwgAEnB0aGlzIGlzIG5vdCBjaXBoZXJ0ZXh0",
                    "m.relates_to": {
                        "rel_type": "m.thread",
                        "event_id": root_id,
                        "is_falling_back": true,
                        "m.in_reply_to": { "event_id": oars["event_id"] },
                    },
                })),
            ),
        )
        .await;
    let cipher = cipher["event_id"].as_str().expect("an event ID").to_owned();
    ui.wait(thread_timeline, "the reply that cannot be decrypted", |r| {
        r.list
            .iter()
            .any(|item| item["eventId"] == cipher.as_str() && item["body"]["t"] == "utd")
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineSend>(Some(&heidi), send(thread.clone(), "with a compass"))
        .await;
    let compass = sent_in(&mut ui, &heidi, &room_id, thread_timeline, "with a compass").await;
    assert_eq!(
        compass["content"]["m.relates_to"]["m.in_reply_to"]["event_id"],
        cipher.as_str(),
        "the reply that cannot be decrypted: {compass}"
    );

    // A thread without a reply yet: the fallback is its root.
    ui.request::<p::TimelineSend>(Some(&heidi), send(Focus::Live, "or a raft?"))
        .await;
    let raft = ui
        .wait(room_timeline, "the second question", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "or a raft?")
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        })
        .await;
    let raft_thread = Focus::Thread {
        root_id: raft.clone(),
    };
    let raft_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&heidi),
            TimelineParams {
                room_id: room_id.clone(),
                focus: raft_thread.clone(),
                show_hidden: false,
            },
        )
        .await;
    ui.request::<p::TimelineSend>(Some(&heidi), send(raft_thread, "logs, tied"))
        .await;
    let logs = sent_in(&mut ui, &heidi, &room_id, raft_timeline, "logs, tied").await;
    let relation = &logs["content"]["m.relates_to"];
    assert_eq!(relation["event_id"], raft.as_str(), "{logs}");
    assert_eq!(
        relation["m.in_reply_to"]["event_id"],
        raft.as_str(),
        "{logs}"
    );
    assert_eq!(relation["is_falling_back"], true, "{logs}");

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// An edit answers with what the homeserver said. One it refuses is
/// answered as an error, never shows on its message and holds nothing back;
/// one it takes is answered with its event ID and shows once it comes back.
#[tokio::test(flavor = "multi_thread")]
async fn an_edit_answers_with_what_the_homeserver_said() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The account of `an_edited_message_keeps_what_it_said_before`, in a
    // room of its own.
    assert!(accounts.len() >= 3, "this test needs a third account");
    let refuse_edits = Arc::new(std::sync::atomic::AtomicBool::new(false));
    // The edits that reached the proxy, by what they say, and the messages
    // it holds back for a while, once it holds them.
    let edits_seen = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let held = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    const HELD: &str = "(held) the slides are in the shared folder";
    const HELD_THEN_DELETED: &str = "(held) the slides are attached";
    let proxy = {
        let refuse_edits = refuse_edits.clone();
        let edits_seen = edits_seen.clone();
        let held = held.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.method != "PUT" || !seen.path.contains("/send/m.room.message/") {
                return Verdict::Forward;
            }
            if let Some(new) = seen.body.get("m.new_content") {
                edits_seen
                    .lock()
                    .unwrap()
                    .push(new["body"].as_str().unwrap_or_default().to_owned());
                if refuse_edits.load(std::sync::atomic::Ordering::SeqCst) {
                    return Verdict::Answer(
                        403,
                        json!({ "errcode": "M_FORBIDDEN", "error": "refused by the test" }),
                    );
                }
            } else if let Some(body) = seen.body["body"]
                .as_str()
                .filter(|body| body.starts_with("(held) "))
            {
                held.lock().unwrap().push(body.to_owned());
                return Verdict::Hold(std::time::Duration::from_secs(8));
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("edit-answer");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let kim = login(&mut ui, &proxy.url, &accounts[2]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Corrections" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&kim), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&kim), live_timeline(&room_id))
        .await;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let sent = |body: &'static str| {
        move |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| *text == body && item["eventId"].is_string())
                .map(|(item, _)| item["id"].as_str().unwrap().to_owned())
        }
    };
    let says =
        |r: &support::Replica, body: &str| messages(&r.list).iter().any(|(_, text)| *text == body);
    ui.request::<p::TimelineSend>(Some(&kim), send("the meeting is at noon"))
        .await;
    let item_id = ui
        .wait(
            timeline,
            "the message to be sent",
            sent("the meeting is at noon"),
        )
        .await;
    let edit = |body: &str| EditParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: item_id.clone(),
        content: json!({ "msgtype": "m.text", "body": body }),
        mentions: None,
        edit_id: None,
    };

    // Refused: an error, and the message never says what the edit said.
    refuse_edits.store(true, std::sync::atomic::Ordering::SeqCst);
    let id = ui.start::<p::TimelineEdit>(Some(&kim), edit("the meeting is at one"));
    let mut shown = false;
    ui.until("the refused edit's answer", |ui| {
        shown |= says(ui.replica(timeline), "the meeting is at one");
        ui.answered(id).then_some(())
    })
    .await;
    let refused = ui.answer::<p::TimelineEdit>(id).await;
    assert!(
        refused.is_err(),
        "the refused edit was answered as sent: {refused:?}"
    );
    assert!(!shown, "the refused edit showed on its message");
    assert!(says(ui.replica(timeline), "the meeting is at noon"));

    // Nothing waits behind it.
    ui.request::<p::TimelineSend>(Some(&kim), send("bring the slides"))
        .await;
    ui.wait(
        timeline,
        "the next message to go out",
        sent("bring the slides"),
    )
    .await;

    // Taken: answered with its event ID, and shown once it comes back.
    refuse_edits.store(false, std::sync::atomic::Ordering::SeqCst);
    let taken = ui
        .request::<p::TimelineEdit>(Some(&kim), edit("the meeting is at one"))
        .await;
    assert!(
        taken
            .event_id
            .as_deref()
            .is_some_and(|id| id.starts_with('$')),
        "{taken:?}"
    );
    ui.wait(timeline, "the edit to show", |r| {
        says(r, "the meeting is at one").then_some(())
    })
    .await;

    // An edit of a message whose request is on its way waits for its event
    // ID, past the send queue, which leaves the message alone: held there,
    // and canceled, it is answered as canceled, and never sent, also once
    // that message is.
    let room = matrix_sdk::ruma::OwnedRoomId::try_from(room_id.as_str()).unwrap();
    let on_its_way = |body: &'static str| {
        move |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| *text == body && !item["eventId"].is_string())
                .map(|(item, _)| item["id"].as_str().unwrap().to_owned())
        }
    };
    let reached = async |held: dirac_core::test_hooks::Held| {
        tokio::time::timeout(std::time::Duration::from_secs(60), held.reached)
            .await
            .expect("the edit to be left to wait by the send queue")
            .unwrap();
        held.go_on
    };
    ui.request::<p::TimelineSend>(Some(&kim), send(HELD)).await;
    ui.until("the message to be on its way", |_| {
        held.lock()
            .unwrap()
            .iter()
            .any(|body| body == HELD)
            .then_some(())
    })
    .await;
    let waiting = ui
        .wait(timeline, "the message's local echo", on_its_way(HELD))
        .await;
    let hold = dirac_core::test_hooks::hold_edit_left_to_wait(&room);
    let id = ui.start::<p::TimelineEdit>(
        Some(&kim),
        EditParams {
            item_id: waiting,
            edit_id: Some("cancelled-while-waiting".to_owned()),
            ..edit("(edit) the slides are on the wiki")
        },
    );
    let go_on = reached(hold).await;
    ui.request::<p::TimelineCancelEdit>(
        Some(&kim),
        CancelEditParams {
            edit_id: "cancelled-while-waiting".to_owned(),
        },
    )
    .await;
    let _ = go_on.send(());
    let cancelled = ui.answer::<p::TimelineEdit>(id).await;
    assert!(
        matches!(&cancelled, Err(error) if error.code == ErrorCode::Cancelled),
        "{cancelled:?}"
    );
    ui.wait(timeline, "the held message to be sent", sent(HELD))
        .await;
    // An edit that went anyway would follow its event ID at once.
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    assert!(
        !edits_seen
            .lock()
            .unwrap()
            .iter()
            .any(|body| body == "(edit) the slides are on the wiki"),
        "the cancelled edit was sent"
    );
    assert!(!says(
        ui.replica(timeline),
        "(edit) the slides are on the wiki"
    ));

    // Held there while its message is sent and then deleted, it is refused
    // once it goes on, and nothing is sent.
    ui.request::<p::TimelineSend>(Some(&kim), send(HELD_THEN_DELETED))
        .await;
    ui.until("the second message to be on its way", |_| {
        held.lock()
            .unwrap()
            .iter()
            .any(|body| body == HELD_THEN_DELETED)
            .then_some(())
    })
    .await;
    let waiting = ui
        .wait(
            timeline,
            "the second message's local echo",
            on_its_way(HELD_THEN_DELETED),
        )
        .await;
    let hold = dirac_core::test_hooks::hold_edit_left_to_wait(&room);
    let id = ui.start::<p::TimelineEdit>(
        Some(&kim),
        EditParams {
            item_id: waiting,
            ..edit("(edit) the slides are attached now")
        },
    );
    let go_on = reached(hold).await;
    let sent_id = ui
        .wait(
            timeline,
            "the second message to be sent",
            sent(HELD_THEN_DELETED),
        )
        .await;
    ui.request::<p::TimelineRedact>(
        Some(&kim),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: sent_id.clone(),
            reason: None,
        },
    )
    .await;
    ui.wait(timeline, "the second message deleted", |r| {
        r.list
            .iter()
            .any(|item| item["id"] == sent_id.as_str() && item["body"]["t"] == "redacted")
            .then_some(())
    })
    .await;
    let _ = go_on.send(());
    let refused = ui.answer::<p::TimelineEdit>(id).await;
    assert!(
        matches!(&refused, Err(error) if error.code == ErrorCode::BadRequest),
        "{refused:?}"
    );
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    assert!(
        !edits_seen
            .lock()
            .unwrap()
            .iter()
            .any(|body| body == "(edit) the slides are attached now"),
        "the edit of a message deleted while it waited was sent"
    );

    // A deleted message is not edited: refused, and nothing is sent.
    ui.request::<p::TimelineSend>(Some(&kim), send("wrong room, sorry"))
        .await;
    let deleted = ui
        .wait(
            timeline,
            "the message to be sent",
            sent("wrong room, sorry"),
        )
        .await;
    ui.request::<p::TimelineRedact>(
        Some(&kim),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: deleted.clone(),
            reason: None,
        },
    )
    .await;
    ui.wait(timeline, "the message deleted", |r| {
        r.list
            .iter()
            .any(|item| item["id"] == deleted.as_str() && item["body"]["t"] == "redacted")
            .then_some(())
    })
    .await;
    let refused = ui
        .try_request::<p::TimelineEdit>(
            Some(&kim),
            EditParams {
                item_id: deleted,
                ..edit("right room")
            },
        )
        .await;
    assert!(
        matches!(&refused, Err(error) if error.code == ErrorCode::BadRequest),
        "{refused:?}"
    );
    assert!(
        !edits_seen
            .lock()
            .unwrap()
            .iter()
            .any(|body| body == "right room"),
        "the edit of a deleted message was sent"
    );

    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// An edited message says what it said before its latest edit, oldest
/// first, and a sender whose name another member could have is flagged.
#[tokio::test(flavor = "multi_thread")]
async fn an_edited_message_keeps_what_it_said_before() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // An account no other test signs in to: the rooms and devices of the
    // tests that share one slow its sync, and the 60 messages below then
    // outlast the waits.
    assert!(accounts.len() >= 13, "this test needs a thirteenth account");
    let dir = data_dir("drafts");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let kim = login(&mut ui, &homeserver, &accounts[12]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Drafts" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&kim), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&kim), live_timeline(&room_id))
        .await;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    ui.request::<p::TimelineSend>(Some(&kim), send("first draft"))
        .await;
    let item_id = ui
        .wait(timeline, "the message to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, body)| *body == "first draft" && item["eventId"].is_string())
                .map(|(item, _)| item["id"].as_str().unwrap().to_owned())
        })
        .await;
    // Whether the account's own name could be anyone's depends on what other
    // runs left on these shared test accounts, so only a name that looks like
    // a user ID is checked, below.
    for (item, _) in messages(&ui.replica(timeline).list) {
        assert!(item["previousContents"] == json!([]), "{item}");
    }
    // More messages between the message and its edits than a timeline
    // focused on the message loads around it, so that one never holds the
    // edits themselves.
    for n in 0..60 {
        ui.request::<p::TimelineSend>(Some(&kim), send(&format!("in between {n}")))
            .await;
    }
    // Sent one after another, they take a while when every live test shares
    // the homeserver.
    ui.until_within(
        std::time::Duration::from_secs(180),
        "the messages in between to be sent",
        |ui| {
            messages(&ui.replica(timeline).list)
                .iter()
                .any(|(item, body)| *body == "in between 59" && item["eventId"].is_string())
                .then_some(())
        },
    )
    .await;
    let bodies = |item: &Value| -> Vec<String> {
        item["previousContents"]
            .as_array()
            .map(|contents| {
                contents
                    .iter()
                    .map(|content| content["body"].as_str().unwrap_or_default().to_owned())
                    .collect()
            })
            .unwrap_or_default()
    };
    for (body, before) in [
        ("second draft", vec!["first draft"]),
        ("final draft", vec!["first draft", "second draft"]),
    ] {
        ui.request::<p::TimelineEdit>(
            Some(&kim),
            EditParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: item_id.clone(),
                content: json!({ "msgtype": "m.text", "body": body }),
                mentions: None,
                edit_id: None,
            },
        )
        .await;
        let shown = ui
            .wait(timeline, "the edit with what came before", |r| {
                messages(&r.list)
                    .iter()
                    .find(|(item, text)| *text == body && bodies(item) == before)
                    .map(|(item, _)| (*item).clone())
            })
            .await;
        assert_eq!(shown["edited"], true, "{shown}");
    }
    let edit = |body: &str| EditParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: item_id.clone(),
        content: json!({ "msgtype": "m.text", "body": body }),
        mentions: None,
        edit_id: None,
    };
    let raw = |method: &str, path: String, body: Option<Value>| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body,
    };
    let message_id = messages(&ui.replica(timeline).list)
        .iter()
        .find(|(item, _)| item["id"] == item_id.as_str())
        .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        .expect("the message's event ID");

    // An event of another type that claims to replace the message is not
    // one of its versions.
    ui.request::<p::RawRequest>(
        Some(&kim),
        raw(
            "PUT",
            format!(
                "/_matrix/client/v3/rooms/{room_id}/send/org.example.note/test-raw-not-an-edit"
            ),
            Some(json!({
                "body": "* not an edit",
                "m.new_content": { "msgtype": "m.text", "body": "not an edit" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": message_id },
            })),
        ),
    )
    .await;
    // Sent after it, a message in the timeline means the room's event cache
    // has the other event too.
    ui.request::<p::TimelineSend>(Some(&kim), send("one more thing"))
        .await;
    ui.wait(timeline, "the message after the other event", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, body)| *body == "one more thing" && item["eventId"].is_string())
            .map(|_| ())
    })
    .await;
    ui.request::<p::TimelineEdit>(Some(&kim), edit("last draft"))
        .await;
    ui.wait(timeline, "the versions without the other event", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, text)| {
                *text == "last draft"
                    && bodies(item) == ["first draft", "second draft", "final draft"]
            })
            .map(|_| ())
    })
    .await;

    // A timeline focused on the message, which loads none of its edits but
    // the latest one bundled with it, finds the earlier ones in the room's
    // event cache.
    let focused = ui
        .subscribe::<p::Timeline>(
            Some(&kim),
            TimelineParams {
                room_id: room_id.clone(),
                focus: Focus::Event {
                    event_id: message_id.clone(),
                },
                show_hidden: false,
            },
        )
        .await;
    // A homeserver that bundles a message's latest edit with it (Synapse)
    // shows the message edited; one that does not (Tuwunel, Continuwuity)
    // shows what it first said, with no versions to show, since the focused
    // timeline holds none of its edits.
    let focused_text = ui
        .wait(focused, "the message in the focused timeline", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, _)| item["eventId"] == message_id.as_str())
                .map(|(_, text)| text.to_string())
        })
        .await;
    let bundled = focused_text == "last draft";
    if bundled {
        ui.wait(focused, "the versions in the focused timeline", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| {
                    *text == "last draft"
                        && bodies(item) == ["first draft", "second draft", "final draft"]
                })
                .map(|_| ())
        })
        .await;
    } else {
        assert_eq!(focused_text, "first draft");
        eprintln!("this homeserver bundles no edit with the focused message");
    }

    // A version deleted since is not shown any more, in either timeline:
    // the focused one has no item that changes with it.
    let versions = ui
        .request::<p::RawRequest>(
            Some(&kim),
            raw(
                "GET",
                format!("/_matrix/client/v1/rooms/{room_id}/relations/{message_id}/m.replace"),
                None,
            ),
        )
        .await;
    let second = versions["chunk"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|event| event["content"]["m.new_content"]["body"] == "second draft")
        .and_then(|event| event["event_id"].as_str())
        .expect("the second draft's edit")
        .to_owned();
    ui.request::<p::RawRequest>(
        Some(&kim),
        raw(
            "PUT",
            format!("/_matrix/client/v3/rooms/{room_id}/redact/{second}/second-draft-gone"),
            Some(json!({})),
        ),
    )
    .await;
    let without_deleted = |r: &support::Replica| {
        messages(&r.list)
            .iter()
            .find(|(item, text)| {
                *text == "last draft" && bodies(item) == ["first draft", "final draft"]
            })
            .map(|_| ())
    };
    ui.wait(
        timeline,
        "the versions without the deleted one",
        without_deleted,
    )
    .await;
    if bundled {
        ui.wait(
            focused,
            "the focused timeline's versions without the deleted one",
            without_deleted,
        )
        .await;
    }

    // A version deleted just after a focused timeline read the versions is
    // not shown either: the timeline listened for deletions before it read.
    if bundled {
        let final_draft = versions["chunk"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|event| event["content"]["m.new_content"]["body"] == "final draft")
            .and_then(|event| event["event_id"].as_str())
            .expect("the final draft's edit")
            .to_owned();
        let held = dirac_core::test_hooks::hold_after_versions_read(
            &matrix_sdk::ruma::OwnedRoomId::try_from(room_id.as_str()).unwrap(),
        );
        let again = ui
            .subscribe::<p::Timeline>(
                Some(&kim),
                TimelineParams {
                    room_id: room_id.clone(),
                    focus: Focus::Event {
                        event_id: message_id.clone(),
                    },
                    show_hidden: false,
                },
            )
            .await;
        tokio::time::timeout(std::time::Duration::from_secs(60), held.reached)
            .await
            .expect("the focused timeline to read the versions")
            .unwrap();
        ui.request::<p::RawRequest>(
            Some(&kim),
            raw(
                "PUT",
                format!("/_matrix/client/v3/rooms/{room_id}/redact/{final_draft}/final-draft-gone"),
                Some(json!({})),
            ),
        )
        .await;
        let only_first = |r: &support::Replica| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| *text == "last draft" && bodies(item) == ["first draft"])
                .map(|_| ())
        };
        // The room's event cache has the deletion before the timeline goes on.
        ui.wait(timeline, "the versions without the final draft", only_first)
            .await;
        let _ = held.go_on.send(());
        ui.wait(
            again,
            "the focused timeline's versions without the final draft",
            only_first,
        )
        .await;
    }

    // A room name that looks like a user ID could be anyone's.
    ui.request::<p::RoomSetState>(
        Some(&kim),
        SetStateParams {
            room_id: room_id.clone(),
            event_type: "m.room.member".to_owned(),
            state_key: kim.clone(),
            content: json!({ "membership": "join", "displayname": "@someone:example.org" }),
        },
    )
    .await;
    ui.request::<p::TimelineSend>(Some(&kim), send("who am I"))
        .await;
    ui.wait(timeline, "the sender's name flagged", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, body)| *body == "who am I" && item["senderNameAmbiguous"] == true)
            .map(|_| ())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The poll of a timeline replica that asks `question`, with its item.
fn poll_item<'a>(list: &'a [Value], question: &str) -> Option<&'a Value> {
    list.iter().find(|item| {
        item["kind"] == "event"
            && item["body"]["t"] == "poll"
            && item["body"]["poll"]["question"] == question
    })
}

/// The ends of a poll that a timeline replica shows, as (sender, item).
fn poll_ends<'a>(list: &'a [Value], poll_event_id: &str) -> Vec<(&'a str, &'a Value)> {
    list.iter()
        .filter(|item| {
            item["body"]["t"] == "pollEnd" && item["body"]["pollEventId"] == poll_event_id
        })
        .map(|item| (item["sender"].as_str().unwrap_or_default(), item))
        .collect()
}

/// A poll whose votes are undisclosed tells nobody how anyone voted while it
/// is open, and once it ended only how many chose each answer. Its maker may
/// change it until the first vote, which the backend checks itself.
///
/// The accounts of `state_the_sync_leaves_out_is_fetched`, in a room of
/// their own.
#[tokio::test(flavor = "multi_thread")]
async fn an_undisclosed_poll_shows_no_vote_until_it_ends() {
    use std::sync::atomic::{AtomicBool, Ordering};

    const POLL: &str = "org.matrix.msc3381.poll";
    const QUESTION: &str = "Where shall we meet?";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    // Frank's ends go through a link that can refuse them.
    let ends_fail = Arc::new(AtomicBool::new(false));
    let proxy = {
        let ends_fail = ends_fail.clone();
        Proxy::start(&homeserver, move |seen| {
            let end = seen.method == "PUT" && seen.path.contains(&format!("/send/{POLL}.end/"));
            if end && ends_fail.load(Ordering::SeqCst) {
                let down = json!({ "errcode": "M_UNKNOWN", "error": "down for the test" });
                Verdict::Answer(503, down)
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("undisclosed-poll");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &proxy.url, &accounts[5]).await;
    let grace = login(&mut ui, &homeserver, &accounts[6]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({ "name": "Secret ballot", "preset": "public_chat" }),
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
    for account in [&frank, &grace] {
        let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
        ui.wait(rooms, "the room to be joined", |r| {
            (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
        })
        .await;
    }
    let franks = ui
        .subscribe::<p::Timeline>(Some(&frank), live_timeline(&room_id))
        .await;
    let graces = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&room_id))
        .await;
    let send = |event_type: &str, content: Value| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content,
        event_type: Some(event_type.to_owned()),
        reply_to: None,
        txn_id: None,
    };
    let reference = |event_id: &str| json!({ "rel_type": "m.reference", "event_id": event_id });
    let start_block = |question: &str| {
        json!({
            "question": { "org.matrix.msc1767.text": question },
            "kind": format!("{POLL}.undisclosed"),
            "max_selections": 1,
            "answers": [
                { "id": "park", "org.matrix.msc1767.text": "The park" },
                { "id": "pier", "org.matrix.msc1767.text": "The pier" },
            ],
        })
    };

    ui.request::<p::TimelineSend>(
        Some(&frank),
        send(
            &format!("{POLL}.start"),
            json!({
                format!("{POLL}.start"): start_block("Where to meet?"),
                "org.matrix.msc1767.text": "Where to meet?",
            }),
        ),
    )
    .await;
    // Every vote known and none cast: Frank may change his poll.
    let poll_id = ui
        .wait(franks, "the poll, open to change", |r| {
            let item = poll_item(&r.list, "Where to meet?")?;
            let poll = &item["body"]["poll"];
            (poll["kind"] == "undisclosed" && poll["editable"] == true)
                .then(|| item["eventId"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    let edit = || {
        send(
            &format!("{POLL}.start"),
            json!({
                "m.new_content": {
                    format!("{POLL}.start"): start_block(QUESTION),
                    "org.matrix.msc1767.text": QUESTION,
                },
                "m.relates_to": { "rel_type": "m.replace", "event_id": poll_id },
                format!("{POLL}.start"): start_block(QUESTION),
                "org.matrix.msc1767.text": format!("* {QUESTION}"),
            }),
        )
    };
    ui.request::<p::TimelineSend>(Some(&frank), edit()).await;
    ui.wait(graces, "the poll as changed", |r| {
        poll_item(&r.list, QUESTION).map(|_| ())
    })
    .await;

    // Grace's vote, sent as any app sends it, by its ID.
    let vote = ui
        .try_request::<p::RawRequest>(
            Some(&grace),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/send/{POLL}.response/test-raw-undisclosed-vote"
                ),
                query: None,
                body: Some(json!({
                    "m.relates_to": reference(&poll_id),
                    format!("{POLL}.response"): { "answers": ["pier"] },
                })),
            },
        )
        .await
        .expect("the vote is sent")["event_id"]
        .as_str()
        .unwrap()
        .to_owned();
    // Grace sees her own choice, and Frank that his poll can't change any
    // more; neither sees a vote.
    ui.wait(graces, "Grace's own choice", |r| {
        (poll_item(&r.list, QUESTION)?["body"]["poll"]["ownAnswers"] == json!(["pier"]))
            .then_some(())
    })
    .await;
    ui.wait(franks, "the poll closed to change", |r| {
        (poll_item(&r.list, QUESTION)?["body"]["poll"]["editable"] == false).then_some(())
    })
    .await;
    for timeline in [franks, graces] {
        let poll = &poll_item(&ui.replica(timeline).list, QUESTION).unwrap()["body"]["poll"];
        assert_eq!(
            poll["votes"],
            json!([]),
            "no vote shows while it is open: {poll}"
        );
        assert_eq!(poll["voterCount"], 0, "{poll}");
        assert!(
            !poll.to_string().contains(grace.as_str()),
            "nobody's choice shows: {poll}"
        );
    }

    // Nor does the vote on its own, as a pinned vote would show it: only to
    // Grace.
    let vote_alone = || p::timeline::EventParams {
        room_id: room_id.clone(),
        event_id: vote.clone(),
        fresh: false,
    };
    let refused = ui
        .try_request::<p::EventRaw>(Some(&frank), vote_alone())
        .await;
    let error = refused.expect_err("someone else's vote is not given out");
    assert_eq!(error.code, ErrorCode::NotFound, "{error:?}");
    let own = ui.request::<p::EventRaw>(Some(&grace), vote_alone()).await;
    assert_eq!(own["sender"], grace.as_str(), "{own}");

    // A change now is refused by the backend itself.
    let refused = ui
        .try_request::<p::TimelineSend>(Some(&frank), edit())
        .await;
    let error = refused.expect_err("a change after a vote is refused");
    assert_eq!(error.code, ErrorCode::Conflict, "{error:?}");

    // An end the homeserver doesn't have closes nothing: it may yet be
    // canceled, and the poll is open for everyone else.
    ends_fail.store(true, Ordering::SeqCst);
    ui.request::<p::TimelineSend>(
        Some(&frank),
        send(
            &format!("{POLL}.end"),
            json!({
                "m.relates_to": reference(&poll_id),
                format!("{POLL}.end"): {},
                "org.matrix.msc1767.text": "ended",
                "body": "ended",
            }),
        ),
    )
    .await;
    let end_item = ui
        .wait(franks, "Frank's end to fail for now", |r| {
            let end = poll_ends(&r.list, &poll_id)
                .into_iter()
                .find(|(sender, _)| *sender == frank.as_str())?;
            (end.1["sendState"]["t"] == "failed")
                .then(|| end.1["id"].as_str().map(str::to_owned))
                .flatten()
        })
        .await;
    let poll = &poll_item(&ui.replica(franks).list, QUESTION).unwrap()["body"]["poll"];
    assert!(poll["endTs"].is_null(), "still open: {poll}");
    assert_eq!(poll["votes"], json!([]), "no vote shows: {poll}");
    assert_eq!(poll["voterCount"], 0, "{poll}");
    assert!(!poll.to_string().contains(grace.as_str()), "{poll}");

    // Once it ended, how many chose each answer shows, and still not who.
    // The queue may have tried again by itself already.
    ends_fail.store(false, Ordering::SeqCst);
    let _ = ui
        .try_request::<p::TimelineRetry>(
            Some(&frank),
            ItemParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                item_id: end_item,
            },
        )
        .await;
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        let poll = ui
            .wait(timeline, &format!("the result in {whose} timeline"), |r| {
                let poll = &poll_item(&r.list, QUESTION)?["body"]["poll"];
                poll["endTs"].is_u64().then(|| poll.clone())
            })
            .await;
        assert_eq!(poll["voterCount"], 1, "{poll}");
        assert_eq!(
            poll["votes"],
            json!([
                { "answerId": "park", "count": 0, "voters": [] },
                { "answerId": "pier", "count": 1, "voters": [] },
            ]),
            "{poll}"
        );
        assert!(
            !poll.to_string().contains(grace.as_str()),
            "nobody's choice shows: {poll}"
        );
    }
}

/// A poll ends where its end was sent, and only by whoever made it or may
/// remove it: an end from anyone else leaves it open.
///
/// The accounts of `state_the_sync_leaves_out_is_fetched`, in a room of
/// their own.
#[tokio::test(flavor = "multi_thread")]
async fn a_poll_ends_only_by_who_may_end_it() {
    const POLL: &str = "org.matrix.msc3381.poll";
    const QUESTION: &str = "Which way to the harbor?";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let dir = data_dir("polls");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let frank = login(&mut ui, &homeserver, &accounts[5]).await;
    let grace = login(&mut ui, &homeserver, &accounts[6]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&frank),
            CreateRoomParams {
                request: json!({ "name": "Harbor vote", "preset": "public_chat" }),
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
    // Both have the room from the sync before its timeline opens.
    for account in [&frank, &grace] {
        let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
        ui.wait(rooms, "the room to be joined", |r| {
            (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
        })
        .await;
    }
    let franks = ui
        .subscribe::<p::Timeline>(Some(&frank), live_timeline(&room_id))
        .await;
    let graces = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&room_id))
        .await;
    let send = |event_type: &str, content: Value| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content,
        event_type: Some(event_type.to_owned()),
        reply_to: None,
        txn_id: None,
    };
    let reference = |event_id: &str| json!({ "rel_type": "m.reference", "event_id": event_id });

    ui.request::<p::TimelineSend>(
        Some(&frank),
        send(
            &format!("{POLL}.start"),
            json!({
                format!("{POLL}.start"): {
                    "question": { "org.matrix.msc1767.text": QUESTION },
                    "kind": format!("{POLL}.disclosed"),
                    "max_selections": 1,
                    "answers": [
                        { "id": "north", "org.matrix.msc1767.text": "North" },
                        { "id": "south", "org.matrix.msc1767.text": "South" },
                    ],
                },
                "org.matrix.msc1767.text": QUESTION,
            }),
        ),
    )
    .await;
    let poll_id = ui
        .wait(graces, "the poll", |r| {
            poll_item(&r.list, QUESTION)?["eventId"]
                .as_str()
                .map(str::to_owned)
        })
        .await;

    // Grace may not end Frank's poll: her end shows nothing and closes
    // nothing, and her vote after it counts.
    let end = |event_id: &str| {
        json!({
            "m.relates_to": reference(event_id),
            format!("{POLL}.end"): {},
            "org.matrix.msc1767.text": "ended",
            "body": "ended",
        })
    };
    ui.request::<p::TimelineSend>(Some(&grace), send(&format!("{POLL}.end"), end(&poll_id)))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&grace),
        send(
            &format!("{POLL}.response"),
            json!({
                "m.relates_to": reference(&poll_id),
                format!("{POLL}.response"): { "answers": ["south"] },
            }),
        ),
    )
    .await;
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        ui.wait(
            timeline,
            &format!("Grace's end and vote in {whose} timeline"),
            |r| {
                let poll = &poll_item(&r.list, QUESTION)?["body"]["poll"];
                let voted = poll["votes"]
                    .as_array()?
                    .iter()
                    .any(|votes| votes["answerId"] == "south" && votes["voters"] == json!([grace]));
                let ends = poll_ends(&r.list, &poll_id);
                (voted && ends.len() == 1 && ends[0].0 == grace).then_some(())
            },
        )
        .await;
        let poll = &poll_item(&ui.replica(timeline).list, QUESTION).unwrap()["body"]["poll"];
        assert!(
            poll.get("endTs").is_none(),
            "Grace's end does not close the poll: {poll}"
        );
        assert!(poll.get("endedBy").is_none(), "{poll}");
    }

    // Frank ends it: it is closed from his end on, which is where it shows.
    ui.request::<p::TimelineSend>(Some(&frank), send(&format!("{POLL}.end"), end(&poll_id)))
        .await;
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        ui.wait(timeline, &format!("Frank's end in {whose} timeline"), |r| {
            let poll = &poll_item(&r.list, QUESTION)?["body"]["poll"];
            let ends = poll_ends(&r.list, &poll_id);
            (poll["endedBy"] == frank.as_str()
                && poll["endTs"].is_u64()
                && ends
                    .iter()
                    .any(|(sender, item)| *sender == frank && item["eventId"].is_string()))
            .then_some(())
        })
        .await;
    }
    let franks_end = poll_ends(&ui.replica(franks).list, &poll_id)
        .into_iter()
        .find(|(sender, _)| *sender == frank)
        .unwrap()
        .1
        .clone();

    // A vote after the end does not count.
    ui.request::<p::TimelineSend>(
        Some(&grace),
        send(
            &format!("{POLL}.response"),
            json!({
                "m.relates_to": reference(&poll_id),
                format!("{POLL}.response"): { "answers": ["north"] },
            }),
        ),
    )
    .await;
    ui.request::<p::TimelineSend>(
        Some(&grace),
        SendParams {
            content: json!({ "msgtype": "m.text", "body": "too late?" }),
            event_type: None,
            ..send("m.room.message", json!({}))
        },
    )
    .await;
    ui.wait(franks, "Grace's message after her late vote", |r| {
        messages(&r.list)
            .iter()
            .any(|(item, body)| *body == "too late?" && item["eventId"].is_string())
            .then_some(())
    })
    .await;
    let poll = &poll_item(&ui.replica(franks).list, QUESTION).unwrap()["body"]["poll"];
    let voters = |answer: &str| {
        poll["votes"]
            .as_array()
            .and_then(|votes| votes.iter().find(|votes| votes["answerId"] == answer))
            .map_or(json!([]), |votes| votes["voters"].clone())
    };
    assert_eq!(
        voters("south"),
        json!([grace]),
        "the late vote is left out: {poll}"
    );
    assert_eq!(
        voters("north"),
        json!([]),
        "the late vote is left out: {poll}"
    );

    // Removing the end removes where it shows and opens the poll again, so
    // Grace's vote after it counts: what a timeline built after the removal
    // shows too, where the end no longer relates to the poll.
    ui.request::<p::TimelineRedact>(
        Some(&frank),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: franks_end["id"].as_str().unwrap().to_owned(),
            reason: None,
        },
    )
    .await;
    let end_id = franks_end["eventId"].as_str().unwrap().to_owned();
    let poll_of =
        |list: &[Value]| poll_item(list, QUESTION).map(|item| item["body"]["poll"].clone());
    let open = |poll: &Value| poll.get("endTs").is_none() && poll.get("endedBy").is_none();
    let north_counted = |poll: &Value| {
        poll["votes"].as_array().is_some_and(|votes| {
            votes
                .iter()
                .any(|votes| votes["answerId"] == "north" && votes["voters"] == json!([grace]))
        })
    };
    let reopened = |list: &[Value]| {
        let poll = poll_of(list)?;
        (open(&poll) && north_counted(&poll)).then_some(())
    };
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        ui.wait(
            timeline,
            &format!("the end removed in {whose} timeline"),
            |r| {
                let item = r.list.iter().find(|item| item["eventId"] == end_id)?;
                (item["body"]["t"] == "redacted").then_some(())
            },
        )
        .await;
        ui.wait(
            timeline,
            &format!("the poll open again in {whose} timeline"),
            |r| open(&poll_of(&r.list)?).then_some(()),
        )
        .await;
        ui.wait(
            timeline,
            &format!("Grace's late vote counted in {whose} timeline"),
            |r| north_counted(&poll_of(&r.list)?).then_some(()),
        )
        .await;
    }

    // Whether an end counts is decided once, by the power levels of the
    // moment: Grace's end from before she was a moderator keeps not counting
    // once she is one, and the end she sends as one keeps counting once she
    // is no longer one, as in v1.9.3.
    async fn set_power(ui: &mut Ui, room_id: &str, by: &str, user: &str, power: Option<u64>) {
        let events = ui
            .request::<p::RoomGetState>(
                Some(by),
                GetStateParams {
                    room_id: room_id.to_owned(),
                    event_type: "m.room.power_levels".to_owned(),
                    state_key: Some(String::new()),
                    complete: None,
                },
            )
            .await;
        let mut content = events[0]["content"].clone();
        match power {
            Some(power) => content["users"][user] = json!(power),
            None => {
                if let Some(users) = content["users"].as_object_mut() {
                    users.remove(user);
                }
            }
        }
        ui.request::<p::RoomSetState>(
            Some(by),
            SetStateParams {
                room_id: room_id.to_owned(),
                event_type: "m.room.power_levels".to_owned(),
                state_key: String::new(),
                content,
            },
        )
        .await;
    }
    // A message after each change shows that both accounts have it.
    async fn say(ui: &mut Ui, timelines: [u32; 2], room_id: &str, by: &str, text: &str) {
        ui.request::<p::TimelineSend>(
            Some(by),
            SendParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": text }),
                event_type: Some("m.room.message".to_owned()),
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
        for timeline in timelines {
            ui.wait(timeline, text, |r| {
                r.list
                    .iter()
                    .any(|item| item["body"]["content"]["body"] == text)
                    .then_some(())
            })
            .await;
        }
    }
    set_power(&mut ui, &room_id, &frank, &grace, Some(50)).await;
    say(
        &mut ui,
        [franks, graces],
        &room_id,
        &frank,
        "Grace moderates now",
    )
    .await;
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        let poll = poll_of(&ui.replica(timeline).list).unwrap();
        assert!(
            open(&poll),
            "a promotion closes nothing, in {whose} timeline: {poll}"
        );
    }
    ui.request::<p::TimelineSend>(Some(&grace), send(&format!("{POLL}.end"), end(&poll_id)))
        .await;
    let mut graces_end = String::new();
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        graces_end = ui
            .wait(
                timeline,
                &format!("the poll ended by Grace's new end in {whose} timeline"),
                |r| {
                    let poll = poll_of(&r.list)?;
                    let ends = poll_ends(&r.list, &poll_id);
                    let (_, newest) = ends.iter().filter(|(sender, _)| *sender == grace).nth(1)?;
                    let newest = newest["eventId"].as_str()?;
                    (poll["endedBy"] == grace.as_str()
                        && poll["endEventId"] == newest
                        && north_counted(&poll))
                    .then(|| newest.to_owned())
                },
            )
            .await;
    }
    set_power(&mut ui, &room_id, &frank, &grace, None).await;
    say(
        &mut ui,
        [franks, graces],
        &room_id,
        &frank,
        "Grace no longer moderates",
    )
    .await;
    for (timeline, whose) in [(franks, "Frank's"), (graces, "Grace's")] {
        let poll = poll_of(&ui.replica(timeline).list).unwrap();
        assert_eq!(
            poll["endEventId"],
            graces_end.as_str(),
            "a demotion opens nothing, in {whose} timeline: {poll}"
        );
    }

    // After a restart, a timeline built from the store agrees.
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
    let graces = ui
        .subscribe::<p::Timeline>(Some(&grace), live_timeline(&room_id))
        .await;
    ui.wait(graces, "the poll open after a restart", |r| {
        reopened(&r.list)
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sends a text message and waits until the sender's timeline has its event
/// ID.
async fn send_text(
    ui: &mut Ui,
    account: &str,
    timeline: u32,
    room_id: &str,
    content: Value,
    reply_to: Option<&str>,
) -> String {
    let body = content["body"].as_str().unwrap_or_default().to_owned();
    ui.request::<p::TimelineSend>(
        Some(account),
        SendParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            content,
            event_type: None,
            reply_to: reply_to.map(str::to_owned),
            txn_id: None,
        },
    )
    .await;
    ui.wait(timeline, "the message to be sent", |r| {
        messages(&r.list)
            .iter()
            .rev()
            .find(|(_, b)| *b == body)
            .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
    })
    .await
}

/// Sends an edit and waits until the sender's timeline shows it on the
/// message it edits.
async fn send_edit(
    ui: &mut Ui,
    account: &str,
    timeline: u32,
    room_id: &str,
    target: &str,
    content: Value,
) {
    let body = content["m.new_content"]["body"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    ui.request::<p::TimelineSend>(
        Some(account),
        SendParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            content,
            event_type: None,
            reply_to: None,
            txn_id: None,
        },
    )
    .await;
    ui.wait(timeline, "the edit to show", |r| {
        messages(&r.list)
            .iter()
            .any(|(item, b)| item["eventId"] == target && *b == body)
            .then_some(())
    })
    .await
}

/// The bodies of mentions, as they read now.
fn mention_bodies(items: &[p::timeline::EventItem]) -> Vec<String> {
    items
        .iter()
        .map(|item| match &item.body {
            p::timeline::EventBody::Message { content, .. } => {
                content["body"].as_str().unwrap_or_default().to_owned()
            }
            other => format!("{other:?}"),
        })
        .collect()
}

/// What a look found, read as the menu reads it: each message as it is
/// now, and none that no longer mentions the user.
async fn read_mentions(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    ids: impl IntoIterator<Item = String>,
    names: bool,
) -> Vec<p::timeline::EventItem> {
    let mut items = Vec::new();
    for event_id in ids {
        let read = ui
            .request::<p::RoomMention>(
                Some(account),
                p::timeline::MentionParams {
                    room_id: room_id.to_owned(),
                    event_id,
                    names,
                },
            )
            .await;
        items.extend(read.item);
    }
    items
}

fn found_ids(page: &p::timeline::Mentions) -> Vec<String> {
    page.found.iter().map(|f| f.event_id.clone()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn recent_mentions_are_found_in_the_history() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Accounts whose other tests count neither devices nor notifications:
    // this one adds a device to each, and notifications to both.
    assert!(accounts.len() >= 10, "this test needs a tenth account");
    let dir = data_dir("mentions");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let ivan = login(&mut ui, &homeserver, &accounts[6]).await;
    let judy = login(&mut ui, &homeserver, &accounts[9]).await;
    let judy_local = judy
        .trim_start_matches('@')
        .split(':')
        .next()
        .unwrap()
        .to_owned();

    // An encrypted room: what is looked through is decrypted.
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&ivan),
            CreateRoomParams {
                request: json!({
                    "name": "Signal box",
                    "invite": [judy.as_str()],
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
    let judy_rooms = ui.subscribe::<p::Rooms>(Some(&judy), Empty {}).await;
    ui.wait(judy_rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&judy),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let ivan_rooms = ui.subscribe::<p::Rooms>(Some(&ivan), Empty {}).await;
    ui.wait(ivan_rooms, "the room on Ivan's side", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    let members = ui
        .subscribe::<p::Members>(
            Some(&ivan),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    membership(&mut ui, members, &judy, "joined").await;
    let ivan_timeline = ui
        .subscribe::<p::Timeline>(Some(&ivan), live_timeline(&room_id))
        .await;
    let judy_timeline = ui
        .subscribe::<p::Timeline>(Some(&judy), live_timeline(&room_id))
        .await;

    let pill = |text: &str| {
        json!({
            "msgtype": "m.text",
            "body": format!("{judy_local}: {text}"),
            "format": "org.matrix.custom.html",
            "formatted_body": format!(
                "<a href=\"https://matrix.to/#/{judy}\">{judy_local}</a>: {text}"
            ),
            "m.mentions": { "user_ids": [judy.as_str()] },
        })
    };
    let plain = |text: &str| json!({ "msgtype": "m.text", "body": text, "m.mentions": {} });
    let edit = |target: &str, new_content: Value| {
        let body = format!("* {}", new_content["body"].as_str().unwrap());
        json!({
            "msgtype": "m.text",
            "body": body,
            "m.new_content": new_content,
            "m.mentions": new_content["m.mentions"].clone(),
            "m.relates_to": { "rel_type": "m.replace", "event_id": target },
        })
    };

    let greeting = send_text(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        plain("hello everyone"),
        None,
    )
    .await;
    let answer = send_text(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        pill("the points need oiling"),
        Some(&greeting),
    )
    .await;
    send_text(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        plain(&format!("ask {judy_local} about the levers")),
        None,
    )
    .await;
    // A message that mentions her only once it is edited, and one that no
    // longer does after its edit.
    let draft = send_text(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        plain("draft"),
        None,
    )
    .await;
    send_edit(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        &draft,
        edit(&draft, pill("the signal is green")),
    )
    .await;
    let retracted = send_text(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        pill("wrong person"),
        None,
    )
    .await;
    send_edit(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        &retracted,
        edit(&retracted, plain("never mind")),
    )
    .await;
    for n in 1..=8 {
        send_text(
            &mut ui,
            &ivan,
            ivan_timeline,
            &room_id,
            plain(&format!("filler {n}")),
            None,
        )
        .await;
    }
    // Her own mention of herself does not count.
    send_text(
        &mut ui,
        &judy,
        judy_timeline,
        &room_id,
        pill("note to self"),
        None,
    )
    .await;
    ui.wait(
        judy_timeline,
        "the history to be readable on Judy's side",
        |r| {
            messages(&r.list)
                .iter()
                .any(|(_, body)| *body == "filler 8")
                .then_some(())
        },
    )
    .await;

    let page = |names: bool, from: Option<String>, until: Option<String>, limit: u32| {
        p::timeline::MentionsParams {
            room_id: room_id.clone(),
            names,
            from,
            until,
            limit,
            scan: None,
        }
    };

    // The whole history at once: the mentions by ID, newest first, as they
    // read now.
    let all = ui
        .request::<p::RoomMentions>(Some(&judy), page(false, None, None, 1000))
        .await;
    let signal = format!("{judy_local}: the signal is green");
    let points = format!("{judy_local}: the points need oiling");
    let all_read = read_mentions(&mut ui, &judy, &room_id, found_ids(&all), false).await;
    assert_eq!(mention_bodies(&all_read), [signal.clone(), points.clone()]);
    assert_eq!(all.undecryptable, 0, "every message was read");
    assert!(all.end.is_none(), "one page held the whole history");
    assert!(!all.reached);
    let edited = &all_read[0];
    assert!(edited.edited, "the edit is shown");
    assert_eq!(edited.event_id.as_deref(), Some(draft.as_str()));
    assert_eq!(edited.sender, ivan);
    // The mention that answers another message says which.
    let replied = &all_read[1];
    assert_eq!(replied.event_id.as_deref(), Some(answer.as_str()));
    let reply = replied.in_reply_to.as_ref().expect("the answer replies");
    assert_eq!(reply.event_id, greeting);
    match &reply.event {
        p::timeline::Embedded::Ready { event } => match &event.body {
            p::timeline::EventBody::Message { content, .. } => {
                assert_eq!(content["body"], "hello everyone")
            }
            other => panic!("the greeting: {other:?}"),
        },
        other => panic!("the replied-to message: {other:?}"),
    }

    // With names, the message that only names her counts too.
    let named = ui
        .request::<p::RoomMentions>(Some(&judy), page(true, None, None, 1000))
        .await;
    let named_read = read_mentions(&mut ui, &judy, &room_id, found_ids(&named), true).await;
    assert_eq!(
        mention_bodies(&named_read),
        [
            signal.clone(),
            format!("ask {judy_local} about the levers"),
            points.clone(),
        ]
    );

    // Page by page, the same history is looked through to its start.
    let mut from = None;
    let mut scanned = 0;
    let mut found = Vec::new();
    let mut pages = 0;
    loop {
        let part = ui
            .request::<p::RoomMentions>(Some(&judy), page(false, from.clone(), None, 4))
            .await;
        pages += 1;
        scanned += part.scanned;
        found.extend(found_ids(&part));
        if part.end.is_none() {
            break;
        }
        assert!(pages < 100, "the history ends");
        from = part.end;
    }
    assert!(pages > 3, "the history took several pages");
    assert_eq!(scanned, all.scanned, "every event was looked at once");
    // Read as the menu reads them, whatever order the pages came in: an
    // edit and its message on different pages count as the message reads
    // now.
    let shown: Vec<String> = read_mentions(&mut ui, &judy, &room_id, found.clone(), false)
        .await
        .into_iter()
        .filter_map(|item| item.event_id)
        .collect();
    assert!(shown.contains(&answer), "{shown:?}");
    assert!(shown.contains(&draft), "{shown:?}");
    assert!(!shown.contains(&retracted), "{shown:?}");

    // Looking again from the newest event stops where the last look began,
    // and what came since is all it reads.
    let newest = all.newest.clone().expect("the page had events");
    let again = ui
        .request::<p::RoomMentions>(Some(&judy), page(false, None, Some(newest.clone()), 1000))
        .await;
    assert!(again.reached);
    assert_eq!(again.scanned, 0);
    assert!(again.end.is_none());
    let later = send_text(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        pill("one more thing"),
        None,
    )
    .await;
    ui.wait(judy_timeline, "the new mention on Judy's side", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| body.ends_with("one more thing"))
            .then_some(())
    })
    .await;
    let since = ui
        .request::<p::RoomMentions>(Some(&judy), page(false, None, Some(newest.clone()), 1000))
        .await;
    assert!(since.reached);
    assert_eq!(since.scanned, 1);
    assert_eq!(since.newest.as_deref(), Some(later.as_str()));
    let since_read = read_mentions(&mut ui, &judy, &room_id, found_ids(&since), false).await;
    assert_eq!(
        mention_bodies(&since_read),
        [format!("{judy_local}: one more thing")]
    );

    // What the events this device holds say, without asking the homeserver:
    // the menu shows them at once when it opens.
    let loaded = ui
        .request::<p::RoomMentionsLoaded>(Some(&judy), page(false, None, None, 1000))
        .await;
    let loaded_ids = found_ids(&loaded);
    for id in [&later, &draft, &answer] {
        assert!(loaded_ids.contains(id), "{loaded_ids:?}");
    }
    assert!(!loaded_ids.contains(&retracted), "{loaded_ids:?}");
    assert_eq!(loaded.scanned, 0, "it says nothing of how far a scan got");

    // The menu follows what changes: the events deleted or edited from now
    // on are named.
    let changes = ui
        .subscribe::<p::EventChangesStream>(
            Some(&judy),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    ui.wait(changes, "the first changes snapshot", |r| {
        (r.snapshots > 0).then_some(())
    })
    .await;

    // After a look, a mention is deleted, another is edited not to mention
    // her, and an older message is edited to. Looking again at what came
    // since says so.
    ui.try_request::<p::RawRequest>(
        Some(&ivan),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{room_id}/redact/{answer}/mentions-redact"),
            query: None,
            body: Some(json!({})),
        },
    )
    .await
    .expect("the mention is deleted");
    let welcome = format!("{judy_local}: hello and welcome");
    send_edit(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        &greeting,
        edit(&greeting, pill("hello and welcome")),
    )
    .await;
    send_edit(
        &mut ui,
        &ivan,
        ivan_timeline,
        &room_id,
        &draft,
        edit(&draft, plain("no signal after all")),
    )
    .await;
    ui.wait(judy_timeline, "the changes on Judy's side", |r| {
        let bodies = messages(&r.list);
        let deleted = r
            .list
            .iter()
            .any(|item| item["eventId"] == answer.as_str() && item["body"]["t"] == "redacted");
        (deleted
            && bodies.iter().any(|(_, body)| *body == welcome)
            && bodies
                .iter()
                .any(|(_, body)| *body == "no signal after all"))
        .then_some(())
    })
    .await;
    // The deletion and both edits name the messages they change.
    let named_changes = ui
        .wait(changes, "the changed events named", |r| {
            let named: Vec<String> = r.value["recent"]
                .as_array()?
                .iter()
                .filter_map(|change| change["eventId"].as_str().map(str::to_owned))
                .collect();
            [&answer, &greeting, &draft]
                .iter()
                .all(|id| named.contains(id))
                .then_some(named)
        })
        .await;
    assert!(!named_changes.contains(&later), "{named_changes:?}");
    let changed = ui
        .request::<p::RoomMentions>(Some(&judy), page(false, None, Some(later.clone()), 1000))
        .await;
    assert!(changed.reached);
    assert_eq!(found_ids(&changed), std::slice::from_ref(&greeting));
    let changed_read = read_mentions(&mut ui, &judy, &room_id, found_ids(&changed), false).await;
    assert_eq!(
        mention_bodies(&changed_read),
        std::slice::from_ref(&welcome)
    );
    assert!(changed_read[0].edited);
    // What was found before and reads differently now is named, and reads
    // as no mention at all.
    for id in [&answer, &draft, &greeting] {
        assert!(
            changed.changed.contains(id),
            "{id} in {:?}",
            changed.changed
        );
    }
    assert!(
        read_mentions(
            &mut ui,
            &judy,
            &room_id,
            [answer.clone(), draft.clone()],
            false
        )
        .await
        .is_empty()
    );

    // An edit that is deleted leaves the message as it read before it.
    let second_edit = ui
        .try_request::<p::RawRequest>(
            Some(&ivan),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-mentions-second-edit"
                ),
                query: None,
                body: Some(edit(&greeting, pill("hello and welcome back"))),
            },
        )
        .await
        .expect("the second edit is sent");
    let second_edit = second_edit["event_id"].as_str().unwrap().to_owned();
    let back = format!("{judy_local}: hello and welcome back");
    let mut reread = Vec::new();
    for _ in 0..60 {
        reread = mention_bodies(
            &read_mentions(&mut ui, &judy, &room_id, [greeting.clone()], false).await,
        );
        if reread == [back.clone()] {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    assert_eq!(reread, [back], "the second edit reached her");
    ui.try_request::<p::RawRequest>(
        Some(&ivan),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!(
                "/_matrix/client/v3/rooms/{room_id}/redact/{second_edit}/mentions-redact-edit"
            ),
            query: None,
            body: Some(json!({})),
        },
    )
    .await
    .expect("the second edit is deleted");
    // Once the deletion reached her, the message reads as before the edit.
    for _ in 0..60 {
        reread = mention_bodies(
            &read_mentions(&mut ui, &judy, &room_id, [greeting.clone()], false).await,
        );
        if reread == [welcome.clone()] {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    assert_eq!(reread, [welcome]);

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_time_finds_the_first_event_sent_from_then() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // An account whose other tests count no devices.
    assert!(accounts.len() >= 7, "this test needs seven accounts");
    let dir = data_dir("event-at");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let ivan = login(&mut ui, &homeserver, &accounts[6]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&ivan),
            CreateRoomParams {
                request: json!({ "name": "Timetable" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&ivan), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&ivan), live_timeline(&room_id))
        .await;
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
    send_text(&mut ui, &ivan, timeline, &room_id, text("early"), None).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let first = send_text(&mut ui, &ivan, timeline, &room_id, text("first"), None).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let second = send_text(&mut ui, &ivan, timeline, &room_id, text("second"), None).await;
    // Reactions have no place of their own in the timeline: one between two
    // messages, and one at the very end.
    let react = |target: &str, txn: &str| RawRequestParams {
        method: "PUT".to_owned(),
        path: format!("/_matrix/client/v3/rooms/{room_id}/send/m.reaction/test-raw-{txn}"),
        query: None,
        body: Some(json!({
            "m.relates_to": { "rel_type": "m.annotation", "event_id": target, "key": "👍" },
        })),
    };
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let between = ui
        .try_request::<p::RawRequest>(Some(&ivan), react(&first, "event-at-1"))
        .await
        .expect("a reaction")["event_id"]
        .as_str()
        .unwrap()
        .to_owned();
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let third = send_text(&mut ui, &ivan, timeline, &room_id, text("third"), None).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    let last = ui
        .try_request::<p::RawRequest>(Some(&ivan), react(&second, "event-at-2"))
        .await
        .expect("a reaction")["event_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let mut sent_at = async |id: &str| {
        raw_get(
            &mut ui,
            &ivan,
            format!("/_matrix/client/v3/rooms/{room_id}/event/{id}"),
        )
        .await["origin_server_ts"]
            .as_u64()
            .expect("the reaction")
    };
    let reacted = sent_at(&between).await;
    let reacted_last = sent_at(&last).await;
    // When the homeserver says it was sent: a local echo has this device's
    // clock.
    let sent = raw_get(
        &mut ui,
        &ivan,
        format!("/_matrix/client/v3/rooms/{room_id}/event/{first}"),
    )
    .await["origin_server_ts"]
        .as_u64()
        .expect("the first message");
    let at = |ts: u64| EventAtParams {
        room_id: room_id.clone(),
        ts,
        rows: None,
    };

    // The time a message was sent finds that message.
    let found = ui.request::<p::RoomEventAt>(Some(&ivan), at(sent)).await;
    assert_eq!(found.event_id, first);

    // The time the room was created finds its first event.
    let create = ui
        .request::<p::RoomGetState>(
            Some(&ivan),
            GetStateParams {
                room_id: room_id.clone(),
                event_type: "m.room.create".to_owned(),
                state_key: Some(String::new()),
                complete: None,
            },
        )
        .await;
    let created = create[0]["origin_server_ts"].as_u64().unwrap();
    // The timeline shows no row for the event that created the room: the
    // beginning is the first one it shows, Ivan joining it.
    let beginning = ui.request::<p::RoomEventAt>(Some(&ivan), at(created)).await;
    let joined = raw_get(
        &mut ui,
        &ivan,
        format!(
            "/_matrix/client/v3/rooms/{room_id}/event/{}",
            beginning.event_id
        ),
    )
    .await;
    assert_eq!(joined["type"], "m.room.member", "the room's beginning");
    assert_eq!(joined["content"]["membership"], "join");
    // With hidden events shown, it is the event that created the room.
    let hidden = ui
        .request::<p::RoomEventAt>(
            Some(&ivan),
            EventAtParams {
                rows: Some(p::rooms::RowRule {
                    show_hidden: true,
                    ..Default::default()
                }),
                ..at(created)
            },
        )
        .await;
    assert_eq!(
        hidden.event_id,
        create[0]["event_id"].as_str().unwrap(),
        "the room's beginning, with hidden events shown"
    );

    // The time of a reaction finds the message after it. At the end, where
    // only a reaction follows the time, nothing is found, as after the last
    // message, rather than a place earlier than the time.
    let after = ui.request::<p::RoomEventAt>(Some(&ivan), at(reacted)).await;
    assert_eq!(after.event_id, third);

    // A deleted message has no row either: its time finds the next one.
    let second_sent = raw_get(
        &mut ui,
        &ivan,
        format!("/_matrix/client/v3/rooms/{room_id}/event/{second}"),
    )
    .await["origin_server_ts"]
        .as_u64()
        .expect("the second message");
    ui.try_request::<p::RawRequest>(
        Some(&ivan),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{room_id}/redact/{second}/event-at-3"),
            query: None,
            body: Some(json!({})),
        },
    )
    .await
    .expect("a deletion");
    let mut redacted = false;
    for _ in 0..50 {
        let event = raw_get(
            &mut ui,
            &ivan,
            format!("/_matrix/client/v3/rooms/{room_id}/event/{second}"),
        )
        .await;
        if event.pointer("/unsigned/redacted_because").is_some() {
            redacted = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    assert!(redacted, "the second message is deleted");
    let past_deleted = ui
        .request::<p::RoomEventAt>(Some(&ivan), at(second_sent))
        .await;
    assert_eq!(past_deleted.event_id, third, "past a deleted message");
    let end = ui
        .try_request::<p::RoomEventAt>(Some(&ivan), at(reacted_last))
        .await
        .expect_err("only a reaction after the time");
    assert_eq!(
        end.matrix.as_ref().map(|m| m.errcode.as_str()),
        Some("M_NOT_FOUND"),
        "{end}"
    );

    // After the last message there is nothing, and the homeserver says so.
    let error = ui
        .try_request::<p::RoomEventAt>(Some(&ivan), at(sent + 3_600_000))
        .await
        .expect_err("an event after the last");
    assert_eq!(
        error.matrix.as_ref().map(|m| m.errcode.as_str()),
        Some("M_NOT_FOUND"),
        "{error}"
    );
    assert!(!error.message.is_empty());

    // One message on its own, as a list the timeline did not load shows it:
    // as it reads after its latest edit.
    let item_of = |event_id: &str| p::timeline::EventParams {
        room_id: room_id.clone(),
        event_id: event_id.to_owned(),
        fresh: false,
    };
    let body_of = |item: &p::timeline::EventItem| match &item.body {
        p::timeline::EventBody::Message { content, .. } => {
            content["body"].as_str().unwrap_or_default().to_owned()
        }
        other => format!("{other:?}"),
    };
    let alone = ui
        .request::<p::EventItemGet>(Some(&ivan), item_of(&first))
        .await;
    assert_eq!(alone.event_id.as_deref(), Some(first.as_str()));
    assert_eq!(body_of(&alone), "first");
    assert!(!alone.edited);
    // The first message, as the second was deleted above.
    send_edit(
        &mut ui,
        &ivan,
        timeline,
        &room_id,
        &first,
        json!({
            "msgtype": "m.text",
            "body": "* first, revised",
            "m.new_content": { "msgtype": "m.text", "body": "first, revised" },
            "m.relates_to": { "rel_type": "m.replace", "event_id": first },
        }),
    )
    .await;
    let revised = ui
        .request::<p::EventItemGet>(Some(&ivan), item_of(&first))
        .await;
    assert_eq!(body_of(&revised), "first, revised");
    assert!(revised.edited);

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The body text of the summary of an event, as the `threads` stream gives it.
fn summary_text(event: &Value) -> Option<&str> {
    event["body"]["content"]["body"].as_str()
}

/// The unread replies each thread shows, by root, from a `threads` replica.
fn thread_unread(threads: &Replica) -> BTreeMap<String, u64> {
    threads
        .keyed
        .iter()
        .map(|(root, thread)| {
            (
                root.clone(),
                thread["unread"]["messages"].as_u64().unwrap_or_default(),
            )
        })
        .collect()
}

/// Sends a message and waits for the homeserver to have it; gives its event
/// ID and its timeline item's ID.
async fn say_in(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    focus: Focus,
    body: &str,
) -> (String, String) {
    let timeline = ui
        .subscribe::<p::Timeline>(
            Some(account),
            TimelineParams {
                room_id: room_id.to_owned(),
                focus: focus.clone(),
                show_hidden: false,
            },
        )
        .await;
    ui.request::<p::TimelineSend>(
        Some(account),
        SendParams {
            room_id: room_id.to_owned(),
            focus,
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": body }),
            event_type: None,
            reply_to: None,
            txn_id: None,
        },
    )
    .await;
    let sent = ui
        .wait(timeline, "the message to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, text)| *text == body)
                .and_then(|(item, _)| {
                    Some((
                        item["eventId"].as_str()?.to_owned(),
                        item["id"].as_str()?.to_owned(),
                    ))
                })
        })
        .await;
    ui.unsubscribe(timeline);
    sent
}

/// Creates a private room and waits for the account's room list to have it.
async fn new_room(ui: &mut Ui, account: &str, name: &str) -> String {
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(account),
            CreateRoomParams {
                request: json!({ "name": name, "preset": "private_chat" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.unsubscribe(rooms);
    room_id
}

/// The list shows the threads the device holds without waiting for the
/// homeserver: neither for its list of threads, which may never come (the
/// SDK asks a failing homeserver again for minutes on desktop and Android),
/// nor for a thread's replies, asked for when every reply the device knows
/// of was removed. A thread whose replies could not be asked for keeps its
/// row, and is asked for again at the next sync.
#[tokio::test(flavor = "multi_thread")]
async fn the_thread_list_does_not_wait_long_for_the_homeserver() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let refuse_relations = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let refusing = refuse_relations.clone();
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.path.ends_with("/threads") {
            Verdict::Hang
        } else if seen.path.contains("/relations/")
            && refusing.load(std::sync::atomic::Ordering::SeqCst)
        {
            Verdict::Answer(403, json!({ "errcode": "M_FORBIDDEN", "error": "not now" }))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("thread-list-slow");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let room_id = new_room(&mut ui, &me, "Slow").await;
    let thread = |root_id: &str| Focus::Thread {
        root_id: root_id.to_owned(),
    };
    let (root, _) = say_in(&mut ui, &me, &room_id, Focus::Live, "a slow question").await;
    let (_, answer) = say_in(&mut ui, &me, &room_id, thread(&root), "a quick answer").await;

    let started = std::time::Instant::now();
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&me),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    ui.wait(threads, "the threads the device holds", |r| {
        (summary_text(&r.keyed.get(&root)?["latest"]) == Some("a quick answer")).then_some(())
    })
    .await;
    let took = started.elapsed();
    assert!(
        took < std::time::Duration::from_secs(10),
        "the list took {took:?}"
    );
    // The homeserver's list is asked for all the same; it never answers.
    let asking = std::time::Instant::now();
    while proxy.count("/threads") == 0 {
        assert!(
            asking.elapsed() < std::time::Duration::from_secs(30),
            "the list was not asked for"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }

    // The only reply is removed while the homeserver refuses to give the
    // thread's replies: the thread stays, its reply shown as removed.
    refuse_relations.store(true, std::sync::atomic::Ordering::SeqCst);
    ui.request::<p::TimelineRedact>(
        Some(&me),
        RedactParams {
            room_id: room_id.clone(),
            focus: thread(&root),
            show_hidden: false,
            item_id: answer,
            reason: None,
        },
    )
    .await;
    ui.wait(threads, "the removed reply, shown as removed", |r| {
        (r.keyed.get(&root)?["latest"]["body"]["t"] == "redacted").then_some(())
    })
    .await;
    // The list keeps following the room meanwhile.
    let (other, _) = say_in(&mut ui, &me, &room_id, Focus::Live, "another question").await;
    say_in(&mut ui, &me, &room_id, thread(&other), "another answer").await;
    ui.wait(threads, "a thread that came meanwhile", |r| {
        (summary_text(&r.keyed.get(&other)?["latest"]) == Some("another answer")).then_some(())
    })
    .await;
    assert!(
        proxy.count("/relations/") >= 1,
        "the replies were not asked for"
    );
    assert_eq!(
        ui.replica(threads).keyed[&root]["latest"]["body"]["t"],
        "redacted"
    );
    // Once the homeserver answers again, a sync has the thread asked for
    // again, and a thread with no reply left is no thread.
    refuse_relations.store(false, std::sync::atomic::Ordering::SeqCst);
    say_in(&mut ui, &me, &room_id, Focus::Live, "a nudge").await;
    ui.wait(threads, "the thread without replies gone", |r| {
        (!r.keyed.contains_key(&root)).then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A root the device knows only from the homeserver's list of threads (the
/// room's events it holds do not reach back to it) reads as removed in the
/// list once it is removed.
#[tokio::test(flavor = "multi_thread")]
async fn a_thread_root_removed_later_reads_as_removed() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("thread-root-removed");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[2]).await;
    let room_id = new_room(&mut ui, &me, "Removed root").await;
    let (root, _) = say_in(&mut ui, &me, &room_id, Focus::Live, "a root to remove").await;
    let (reply, _) = say_in(
        &mut ui,
        &me,
        &room_id,
        Focus::Thread {
            root_id: root.clone(),
        },
        "a reply that stays",
    )
    .await;
    // A thread whose reply was edited before the new device came: its row
    // reads as edited, though some homeservers bundle no edit with a
    // thread's latest reply.
    let (edited_root, _) = say_in(
        &mut ui,
        &me,
        &room_id,
        Focus::Live,
        "a root with an edited reply",
    )
    .await;
    let (edited_reply, _) = say_in(
        &mut ui,
        &me,
        &room_id,
        Focus::Thread {
            root_id: edited_root.clone(),
        },
        "an answer before its edit",
    )
    .await;
    ui.request::<p::RawRequest>(
        Some(&me),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!(
                "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-thread-early-edit"
            ),
            query: None,
            body: Some(json!({
                "msgtype": "m.text",
                "body": "* an answer after its edit",
                "m.new_content": { "msgtype": "m.text", "body": "an answer after its edit" },
                "m.relates_to": { "rel_type": "m.replace", "event_id": edited_reply },
            })),
        },
    )
    .await;
    // More messages than a device loads of a room it opens.
    let timeline = ui
        .subscribe::<p::Timeline>(
            Some(&me),
            TimelineParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
            },
        )
        .await;
    for index in 0..60 {
        ui.request::<p::TimelineSend>(
            Some(&me),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": format!("filler {index}") }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
    }
    ui.wait(timeline, "the fillers sent", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, text)| *text == "filler 59" && item["eventId"].as_str().is_some())
            .map(|_| ())
    })
    .await;

    // The new device pages back no history at all, so the root it lists is
    // only the copy the homeserver's list gave, never one its event cache
    // holds (where a removal would apply in place).
    let no_history = Proxy::start(&homeserver, |seen| {
        if seen.path.ends_with("/messages") {
            Verdict::Edit(Box::new(|status, mut body| {
                if status == 200
                    && let Some(page) = body.as_object_mut()
                {
                    page.insert("chunk".to_owned(), json!([]));
                    page.remove("end");
                }
                (status, body)
            }))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let new_dir = data_dir("thread-root-removed-new");
    let new_backend = start(&new_dir).await;
    let mut new = Ui::connect(&new_backend);
    let me_again = login(&mut new, &no_history.url, &accounts[2]).await;
    let new_rooms = new.subscribe::<p::Rooms>(Some(&me_again), Empty {}).await;
    new.wait(new_rooms, "the room on the new device", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    let threads = new
        .subscribe::<p::Threads>(
            Some(&me_again),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    new.wait(threads, "the thread from the homeserver's list", |r| {
        let listed = r.keyed.get(&root)?;
        (summary_text(&listed["root"]) == Some("a root to remove")
            && summary_text(&listed["latest"]) == Some("a reply that stays"))
        .then_some(())
    })
    .await;
    new.wait(threads, "the reply edited before the device came", |r| {
        (summary_text(&r.keyed.get(&edited_root)?["latest"]) == Some("an answer after its edit"))
            .then_some(())
    })
    .await;
    let raw = async |ui: &mut Ui, method: &str, path: String, body: Value| {
        ui.request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: method.to_owned(),
                path,
                query: None,
                body: Some(body),
            },
        )
        .await
    };
    // By its event ID: the item ID was the timeline's that sent it, which
    // may be gone by now.
    raw(
        &mut ui,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/redact/{root}/thread-root-gone"),
        json!({}),
    )
    .await;
    new.wait(threads, "the root, removed", |r| {
        let listed = r.keyed.get(&root)?;
        (listed["root"]["body"]["t"] == "redacted"
            && summary_text(&listed["latest"]) == Some("a reply that stays"))
        .then_some(())
    })
    .await;

    // An edit of the latest reply shows in the list, and removing the edit
    // brings back the text it replaced.
    let edit = raw(
        &mut ui,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-thread-edit-1"),
        json!({
            "msgtype": "m.text",
            "body": "* a reply, edited",
            "m.new_content": { "msgtype": "m.text", "body": "a reply, edited" },
            "m.relates_to": { "rel_type": "m.replace", "event_id": reply },
        }),
    )
    .await;
    let edit_id = edit["event_id"].as_str().expect("the edit's ID").to_owned();
    new.wait(threads, "the edited reply", |r| {
        (summary_text(&r.keyed.get(&root)?["latest"]) == Some("a reply, edited")).then_some(())
    })
    .await;
    raw(
        &mut ui,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/redact/{edit_id}/thread-edit-gone"),
        json!({}),
    )
    .await;
    new.wait(threads, "the reply as before its edit", |r| {
        (summary_text(&r.keyed.get(&root)?["latest"]) == Some("a reply that stays")).then_some(())
    })
    .await;

    drop(ui);
    drop(new);
    backend.shutdown().await;
    new_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&new_dir);
}

/// A thread's latest reply reads as its newest edit, also when the device
/// holds an older edit and the newer one only came bundled with the
/// homeserver's list of threads (a sync that skipped it).
#[tokio::test(flavor = "multi_thread")]
async fn a_thread_reads_as_its_newest_edit_held_or_bundled() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    const SKIPPED: &str = "* third take";
    // This device's syncs and history never carry the second edit.
    let without_edit = |events: &mut Value| {
        if let Some(events) = events.as_array_mut() {
            events.retain(|event| event.pointer("/content/body") != Some(&json!(SKIPPED)));
        }
    };
    let bundled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let listed = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let (bundled_seen, listed_seen) = (bundled.clone(), listed.clone());
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.path.contains("/sync") {
            Verdict::Edit(Box::new(move |status, mut body| {
                if let Some(rooms) = body.get_mut("rooms").and_then(Value::as_object_mut) {
                    for room in rooms.values_mut() {
                        if let Some(timeline) = room.get_mut("timeline") {
                            without_edit(timeline);
                        }
                    }
                }
                (status, body)
            }))
        } else if seen.path.ends_with("/messages") {
            Verdict::Edit(Box::new(move |status, mut body| {
                if let Some(chunk) = body.get_mut("chunk") {
                    without_edit(chunk);
                }
                (status, body)
            }))
        } else if seen.path.ends_with("/threads") {
            let (bundled, listed) = (bundled_seen.clone(), listed_seen.clone());
            Verdict::Edit(Box::new(move |status, body| {
                let has_edit = body["chunk"].as_array().is_some_and(|roots| {
                    roots.iter().any(|root| {
                        root.pointer(
                            "/unsigned/m.relations/m.thread/latest_event/unsigned/m.relations/m.replace/content/body",
                        ) == Some(&json!(SKIPPED))
                    })
                });
                bundled.fetch_or(has_edit, std::sync::atomic::Ordering::SeqCst);
                listed.store(status == 200, std::sync::atomic::Ordering::SeqCst);
                (status, body)
            }))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("thread-newest-edit");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let room_id = new_room(&mut ui, &me, "Takes").await;
    let (root, _) = say_in(&mut ui, &me, &room_id, Focus::Live, "a question of takes").await;
    let (reply, _) = say_in(
        &mut ui,
        &me,
        &room_id,
        Focus::Thread {
            root_id: root.clone(),
        },
        "first take",
    )
    .await;
    let edit = |take: &str, txn: &str| RawRequestParams {
        method: "PUT".to_owned(),
        path: format!("/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-{txn}"),
        query: None,
        body: Some(json!({
            "msgtype": "m.text",
            "body": format!("* {take}"),
            "m.new_content": { "msgtype": "m.text", "body": take },
            "m.relates_to": { "rel_type": "m.replace", "event_id": reply },
        })),
    };
    ui.request::<p::RawRequest>(Some(&me), edit("second take", "takes-second"))
        .await;
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&me),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    ui.wait(threads, "the edit the device holds", |r| {
        (summary_text(&r.keyed.get(&root)?["latest"]) == Some("second take")).then_some(())
    })
    .await;
    ui.unsubscribe(threads);

    // The newer edit, from another device; this one's syncs skip it.
    let other_dir = data_dir("thread-newest-edit-other");
    let other_backend = start(&other_dir).await;
    let mut other = Ui::connect(&other_backend);
    let me_elsewhere = login(&mut other, &homeserver, &accounts[2]).await;
    other
        .request::<p::RawRequest>(Some(&me_elsewhere), edit("third take", "takes-third"))
        .await;

    // The list asked again: the homeserver bundles the newer edit with the
    // reply, and it wins over the older one the device holds. Where the
    // homeserver bundles no edit, the device can only show what it holds.
    listed.store(false, std::sync::atomic::Ordering::SeqCst);
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&me),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let asked = std::time::Instant::now();
    while !listed.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(asked.elapsed() < PATIENCE, "the list was never asked again");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    if bundled.load(std::sync::atomic::Ordering::SeqCst) {
        ui.wait(threads, "the newer edit the list bundled", |r| {
            (summary_text(&r.keyed.get(&root)?["latest"]) == Some("third take")).then_some(())
        })
        .await;
    } else {
        eprintln!("this homeserver did not bundle the newer edit with the thread's latest reply");
        assert_eq!(
            summary_text(&ui.replica(threads).keyed[&root]["latest"]),
            Some("second take")
        );
    }

    drop(ui);
    drop(other);
    backend.shutdown().await;
    other_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other_dir);
}

/// Deleting a message that was edited takes the edit out of the room's
/// preview: while the deletion waits to be sent, when the deletion came
/// before the edit, and when it came while the app was closed.
#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_message_takes_its_edit_out_of_the_room_preview() {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let hold = Arc::new(AtomicBool::new(false));
    let held = hold.clone();
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.method == "PUT" && seen.path.contains("/redact/") && held.load(SeqCst) {
            let held = held.clone();
            Verdict::Wait(Box::pin(async move {
                while held.load(SeqCst) {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
                Verdict::Forward
            }))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("preview-deleted-edit");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let room_id = new_room(&mut ui, &me, "Previewed edits").await;
    let raw = async |ui: &mut Ui, method: &str, path: String, body: Option<Value>| {
        ui.request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: method.to_owned(),
                path,
                query: None,
                body,
            },
        )
        .await
    };
    let edit = async |ui: &mut Ui, target: &str, text: &str, txn: &str| {
        raw(
            ui,
            "PUT",
            format!("/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-{txn}"),
            Some(json!({
                "msgtype": "m.text",
                "body": format!("* {text}"),
                "m.new_content": { "msgtype": "m.text", "body": text },
                "m.relates_to": { "rel_type": "m.replace", "event_id": target },
            })),
        )
        .await;
    };
    let preview = |r: &Replica| -> String {
        r.keyed
            .get(&room_id)
            .map(|room| room["latest"].to_string())
            .unwrap_or_default()
    };
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    // The deletion waits to be sent.
    let (first, first_item) = say_in(&mut ui, &me, &room_id, Focus::Live, "plans for friday").await;
    edit(&mut ui, &first, "plans for saturday", "preview-first").await;
    ui.wait(rooms, "the edit as the preview", |r| {
        preview(r).contains("plans for saturday").then_some(())
    })
    .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    hold.store(true, SeqCst);
    ui.request::<p::TimelineRedact>(
        Some(&me),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: first_item,
            reason: None,
        },
    )
    .await;
    ui.wait(rooms, "the waiting deletion hid the edit", |r| {
        (!preview(r).contains("plans for")).then_some(())
    })
    .await;
    hold.store(false, SeqCst);
    let sent = std::time::Instant::now();
    loop {
        let event = raw(
            &mut ui,
            "GET",
            format!("/_matrix/client/v3/rooms/{room_id}/event/{first}"),
            None,
        )
        .await;
        if event.pointer("/unsigned/redacted_because").is_some() {
            break;
        }
        assert!(sent.elapsed() < PATIENCE, "the deletion never went out");
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    assert!(
        !preview(ui.replica(rooms)).contains("plans for"),
        "the deleted message's text came back: {}",
        preview(ui.replica(rooms))
    );
    ui.unsubscribe(timeline);

    // The deletion comes before the edit.
    let (second, _) = say_in(&mut ui, &me, &room_id, Focus::Live, "second plans").await;
    raw(
        &mut ui,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/redact/{second}/preview-second-gone"),
        Some(json!({})),
    )
    .await;
    ui.wait(rooms, "the deleted message out of the preview", |r| {
        (!preview(r).contains("second plans")).then_some(())
    })
    .await;
    edit(&mut ui, &second, "second plans, revised", "preview-second").await;
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    assert!(
        !preview(ui.replica(rooms)).contains("second plans"),
        "the edit of a deleted message became the preview: {}",
        preview(ui.replica(rooms))
    );

    // The deletion comes while the app is closed.
    let (third, _) = say_in(&mut ui, &me, &room_id, Focus::Live, "third plans").await;
    edit(&mut ui, &third, "third plans, revised", "preview-third").await;
    ui.wait(rooms, "the third edit as the preview", |r| {
        preview(r).contains("third plans, revised").then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let other_dir = data_dir("preview-deleted-edit-other");
    let other_backend = start(&other_dir).await;
    let mut other = Ui::connect(&other_backend);
    let me_elsewhere = login(&mut other, &homeserver, &accounts[2]).await;
    other
        .request::<p::RawRequest>(
            Some(&me_elsewhere),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/redact/{third}/preview-third-gone"
                ),
                query: None,
                body: Some(json!({})),
            },
        )
        .await;
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let restored = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(restored, "the account restored", |r| {
        r.keyed
            .values()
            .any(|a| a["account"] == me.as_str() && a["phase"] == "ready")
            .then_some(())
    })
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(
        rooms,
        "the deletion took the edit out of the preview",
        |r| (r.keyed.contains_key(&room_id) && !preview(r).contains("third plans")).then_some(()),
    )
    .await;

    drop(ui);
    drop(other);
    backend.shutdown().await;
    other_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other_dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn thread_counts_add_up_to_the_room() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let dir = data_dir("thread-counts");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let heidi = login(&mut ui, &homeserver, &accounts[2]).await;
    let ivan = login(&mut ui, &homeserver, &accounts[3]).await;
    let heidi_rooms = ui.subscribe::<p::Rooms>(Some(&heidi), Empty {}).await;
    let ivan_rooms = ui.subscribe::<p::Rooms>(Some(&ivan), Empty {}).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&heidi),
            CreateRoomParams {
                request: json!({ "name": "Tally", "preset": "private_chat", "invite": [ivan] }),
            },
        )
        .await
        .room_id;
    ui.wait(ivan_rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&ivan),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: Vec::new(),
        },
    )
    .await;
    ui.wait(heidi_rooms, "Ivan in the room", |r| {
        (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
    })
    .await;

    // Sends a message and waits for the homeserver to have it.
    let say = async |ui: &mut Ui, account: &str, focus: Focus, body: &str| {
        let timeline = ui
            .subscribe::<p::Timeline>(
                Some(account),
                TimelineParams {
                    room_id: room_id.clone(),
                    focus: focus.clone(),
                    show_hidden: false,
                },
            )
            .await;
        ui.request::<p::TimelineSend>(
            Some(account),
            SendParams {
                room_id: room_id.clone(),
                focus,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": body }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
        let sent = ui
            .wait(timeline, "the message to be sent", |r| {
                messages(&r.list)
                    .iter()
                    .find(|(_, text)| *text == body)
                    .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
            })
            .await;
        ui.unsubscribe(timeline);
        sent
    };
    let thread = |root_id: &str| Focus::Thread {
        root_id: root_id.to_owned(),
    };
    let a = say(&mut ui, &heidi, Focus::Live, "topic a").await;
    let b = say(&mut ui, &heidi, Focus::Live, "topic b").await;
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&heidi),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;

    // After each message, the room's count and the threads' counts are the
    // same messages: the replies of each thread, and the room's own.
    let check = async |ui: &mut Ui, what: &str, room: u64, each: &[(&str, u64)]| {
        let expected: BTreeMap<String, u64> = each
            .iter()
            .filter(|(_, count)| *count > 0)
            .map(|(root, count)| ((*root).to_owned(), *count))
            .collect();
        ui.wait(heidi_rooms, what, |r| {
            (r.keyed.get(&room_id)?["unread"]["messages"].as_u64()? == room).then_some(())
        })
        .await;
        ui.wait(threads, what, |r| {
            let shown: BTreeMap<String, u64> = thread_unread(r)
                .into_iter()
                .filter(|(_, count)| *count > 0)
                .collect();
            (shown == expected).then_some(())
        })
        .await;
        // Both at once: no thread shows a reply the room does not count.
        let room_now = ui.replica(heidi_rooms).keyed[&room_id]["unread"]["messages"]
            .as_u64()
            .unwrap_or_default();
        let threads_now: u64 = thread_unread(ui.replica(threads)).values().sum();
        assert_eq!(room_now, room, "{what}");
        assert!(
            threads_now <= room_now,
            "{what}: {threads_now} > {room_now}"
        );
    };
    say(&mut ui, &ivan, thread(&a), "a, one").await;
    check(&mut ui, "a reply in a", 1, &[(&a, 1)]).await;
    say(&mut ui, &ivan, thread(&b), "b, one").await;
    check(&mut ui, "a reply in b", 2, &[(&a, 1), (&b, 1)]).await;
    say(&mut ui, &ivan, Focus::Live, "in the room").await;
    check(&mut ui, "a message in the room", 3, &[(&a, 1), (&b, 1)]).await;
    say(&mut ui, &ivan, thread(&a), "a, two").await;
    check(&mut ui, "a second reply in a", 4, &[(&a, 2), (&b, 1)]).await;

    // Reading a thread takes its replies off both.
    let a_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&heidi),
            TimelineParams {
                room_id: room_id.clone(),
                focus: thread(&a),
                show_hidden: false,
            },
        )
        .await;
    ui.wait(a_timeline, "thread a", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, text)| *text == "a, two")
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineMarkRead>(
        Some(&heidi),
        MarkReadParams {
            room_id: room_id.clone(),
            focus: thread(&a),
            show_hidden: false,
            private: false,
        },
    )
    .await;
    check(&mut ui, "thread a read", 2, &[(&b, 1)]).await;
    ui.unsubscribe(a_timeline);

    // A reply of the account's own reads the thread before it.
    say(&mut ui, &heidi, thread(&b), "b, answered").await;
    check(&mut ui, "thread b answered", 1, &[]).await;

    // Reading a thread leaves the room's unread mark alone.
    let marked =
        format!("/_matrix/client/v3/user/{heidi}/rooms/{room_id}/account_data/m.marked_unread");
    ui.request::<p::RawRequest>(
        Some(&heidi),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: marked.clone(),
            query: None,
            body: Some(json!({ "unread": true })),
        },
    )
    .await;
    ui.wait(heidi_rooms, "the room marked unread", |r| {
        (r.keyed.get(&room_id)?["unread"]["markedUnread"] == true).then_some(())
    })
    .await;
    say(&mut ui, &ivan, thread(&b), "b, two").await;
    check(&mut ui, "a reply in b, the room marked", 2, &[(&b, 1)]).await;
    let b_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&heidi),
            TimelineParams {
                room_id: room_id.clone(),
                focus: thread(&b),
                show_hidden: false,
            },
        )
        .await;
    ui.wait(b_timeline, "thread b", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, text)| *text == "b, two")
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineMarkRead>(
        Some(&heidi),
        MarkReadParams {
            room_id: room_id.clone(),
            focus: thread(&b),
            show_hidden: false,
            private: false,
        },
    )
    .await;
    check(&mut ui, "thread b read, the room marked", 1, &[]).await;
    assert_eq!(
        raw_get(&mut ui, &heidi, marked).await["unread"],
        true,
        "the room's unread mark was cleared"
    );
    assert_eq!(
        ui.replica(heidi_rooms).keyed[&room_id]["unread"]["markedUnread"],
        true
    );
    ui.unsubscribe(b_timeline);

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_lists_its_threads() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Rooms of their own: what is unread in them is nobody else's count.
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let dir = data_dir("thread-list");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let heidi = login(&mut ui, &homeserver, &accounts[2]).await;
    let ivan = login(&mut ui, &homeserver, &accounts[3]).await;
    let heidi_rooms = ui.subscribe::<p::Rooms>(Some(&heidi), Empty {}).await;
    let ivan_rooms = ui.subscribe::<p::Rooms>(Some(&ivan), Empty {}).await;

    let create = async |ui: &mut Ui, request: Value| {
        ui.request::<p::RoomCreate>(Some(&heidi), CreateRoomParams { request })
            .await
            .room_id
    };
    let workshop = create(
        &mut ui,
        json!({ "name": "Workshop", "preset": "private_chat", "invite": [ivan] }),
    )
    .await;
    let vault = create(
        &mut ui,
        json!({
            "name": "Vault",
            "preset": "private_chat",
            "invite": [ivan],
            "initial_state": [{
                "type": "m.room.encryption",
                "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    for room_id in [&workshop, &vault] {
        ui.wait(ivan_rooms, "the invitation", |r| {
            r.keyed.get(room_id).map(|_| ())
        })
        .await;
        ui.request::<p::RoomJoin>(
            Some(&ivan),
            JoinParams {
                id_or_alias: room_id.clone(),
                via: Vec::new(),
            },
        )
        .await;
        ui.wait(heidi_rooms, "Ivan in the room", |r| {
            (r.keyed.get(room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
        })
        .await;
    }

    let send = |room_id: &str, focus: Focus, body: &str| SendParams {
        room_id: room_id.to_owned(),
        focus,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    // Sends a message and waits for the homeserver to have it.
    let say = async |ui: &mut Ui, account: &str, room_id: &str, focus: Focus, body: &str| {
        let timeline = ui
            .subscribe::<p::Timeline>(
                Some(account),
                TimelineParams {
                    room_id: room_id.to_owned(),
                    focus: focus.clone(),
                    show_hidden: false,
                },
            )
            .await;
        ui.request::<p::TimelineSend>(Some(account), send(room_id, focus, body))
            .await;
        let sent = ui
            .wait(timeline, "the message to be sent", |r| {
                messages(&r.list)
                    .iter()
                    .find(|(_, text)| *text == body)
                    .and_then(|(item, _)| {
                        Some((
                            item["eventId"].as_str()?.to_owned(),
                            item["id"].as_str()?.to_owned(),
                        ))
                    })
            })
            .await;
        ui.unsubscribe(timeline);
        sent
    };
    let thread = |root_id: &str| Focus::Thread {
        root_id: root_id.to_owned(),
    };

    // A thread that is there before the list is looked at.
    let (first, _) = say(&mut ui, &heidi, &workshop, Focus::Live, "first question").await;
    say(&mut ui, &ivan, &workshop, thread(&first), "first answer").await;
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&heidi),
            RoomParams {
                room_id: workshop.clone(),
            },
        )
        .await;
    ui.wait(threads, "the first thread", |r| {
        let listed = r.keyed.get(&first)?;
        (summary_text(&listed["root"]) == Some("first question")
            && summary_text(&listed["latest"]) == Some("first answer")
            && listed["latest"]["sender"] == ivan.as_str())
        .then_some(())
    })
    .await;
    // A message nobody replied to is no thread.
    let (second, _) = say(&mut ui, &heidi, &workshop, Focus::Live, "second question").await;
    assert!(!ui.replica(threads).keyed.contains_key(&second));

    // A new thread joins the list as its first reply arrives, and its latest
    // reply follows edits and removals.
    let (_, answer_item) = say(&mut ui, &ivan, &workshop, thread(&second), "second answer").await;
    ui.wait(threads, "the second thread", |r| {
        (summary_text(&r.keyed.get(&second)?["latest"]) == Some("second answer")).then_some(())
    })
    .await;
    ui.request::<p::TimelineEdit>(
        Some(&ivan),
        EditParams {
            room_id: workshop.clone(),
            focus: thread(&second),
            show_hidden: false,
            item_id: answer_item,
            content: json!({ "msgtype": "m.text", "body": "second answer, edited" }),
            mentions: None,
            edit_id: None,
        },
    )
    .await;
    ui.wait(threads, "the edit of the latest reply", |r| {
        (summary_text(&r.keyed.get(&second)?["latest"]) == Some("second answer, edited"))
            .then_some(())
    })
    .await;
    let (_, again_item) = say(
        &mut ui,
        &ivan,
        &workshop,
        thread(&second),
        "second answer, again",
    )
    .await;
    ui.wait(threads, "the newer reply", |r| {
        (summary_text(&r.keyed.get(&second)?["latest"]) == Some("second answer, again"))
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineRedact>(
        Some(&ivan),
        RedactParams {
            room_id: workshop.clone(),
            focus: thread(&second),
            show_hidden: false,
            item_id: again_item,
            reason: None,
        },
    )
    .await;
    ui.wait(threads, "the reply before the removed one", |r| {
        (summary_text(&r.keyed.get(&second)?["latest"]) == Some("second answer, edited"))
            .then_some(())
    })
    .await;
    // Each thread counts its own unread replies: an edit or a removed reply
    // adds nothing, and reading one thread leaves the other unread.
    let unread_in = |listed: &Value| listed["unread"]["messages"].as_u64();
    ui.wait(threads, "one unread reply in each thread", |r| {
        (unread_in(r.keyed.get(&first)?) == Some(1) && unread_in(r.keyed.get(&second)?) == Some(1))
            .then_some(())
    })
    .await;
    let first_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&heidi),
            TimelineParams {
                room_id: workshop.clone(),
                focus: thread(&first),
                show_hidden: false,
            },
        )
        .await;
    ui.wait(first_timeline, "the first thread's replies", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, text)| *text == "first answer")
            .then_some(())
    })
    .await;
    ui.request::<p::TimelineMarkRead>(
        Some(&heidi),
        MarkReadParams {
            room_id: workshop.clone(),
            focus: thread(&first),
            show_hidden: false,
            private: false,
        },
    )
    .await;
    ui.wait(threads, "the first thread read", |r| {
        (unread_in(r.keyed.get(&first)?) == Some(0)).then_some(())
    })
    .await;
    ui.unsubscribe(first_timeline);
    let listed = &ui.replica(threads).keyed;
    assert_eq!(unread_in(&listed[&second]), Some(1), "{listed:?}");
    assert_eq!(listed.len(), 2, "{listed:?}");
    assert!(
        listed[&second]["ts"].as_u64() >= listed[&first]["ts"].as_u64(),
        "{listed:?}"
    );

    // In an encrypted room the list reads the messages too.
    let (secret, _) = say(&mut ui, &heidi, &vault, Focus::Live, "secret question").await;
    say(&mut ui, &ivan, &vault, thread(&secret), "secret answer").await;
    let vault_threads = ui
        .subscribe::<p::Threads>(
            Some(&heidi),
            RoomParams {
                room_id: vault.clone(),
            },
        )
        .await;
    ui.wait(vault_threads, "the encrypted thread", |r| {
        let listed = r.keyed.get(&secret)?;
        (summary_text(&listed["root"]) == Some("secret question")
            && summary_text(&listed["latest"]) == Some("secret answer"))
        .then_some(())
    })
    .await;
    ui.wait(vault_threads, "the encrypted thread's unread reply", |r| {
        (unread_in(r.keyed.get(&secret)?) == Some(1)).then_some(())
    })
    .await;

    // The thread that started first has the newest reply now: it comes
    // first, by when its reply was sent.
    let (_, later_item) = say(
        &mut ui,
        &ivan,
        &workshop,
        thread(&first),
        "first answer, later",
    )
    .await;
    ui.wait(threads, "the later reply on top", |r| {
        let first = r.keyed.get(&first)?;
        (summary_text(&first["latest"]) == Some("first answer, later")
            && first["ts"].as_u64() > r.keyed.get(&second)?["ts"].as_u64())
        .then_some(())
    })
    .await;

    // A device that never saw the room's events lists the threads the
    // homeserver keeps, without the room being opened.
    for index in 0..5 {
        say(
            &mut ui,
            &heidi,
            &workshop,
            Focus::Live,
            &format!("filler {index}"),
        )
        .await;
    }
    let new_dir = data_dir("thread-list-new");
    let new_backend = start(&new_dir).await;
    let mut new = Ui::connect(&new_backend);
    let heidi_again = login(&mut new, &homeserver, &accounts[2]).await;
    let new_rooms = new
        .subscribe::<p::Rooms>(Some(&heidi_again), Empty {})
        .await;
    new.wait(new_rooms, "the room on the new device", |r| {
        r.keyed.get(&workshop).map(|_| ())
    })
    .await;
    let new_threads = new
        .subscribe::<p::Threads>(
            Some(&heidi_again),
            RoomParams {
                room_id: workshop.clone(),
            },
        )
        .await;
    // The homeserver's list joins what the device holds. Its threads are in
    // the order of their latest replies, not of the messages they start at.
    new.wait(
        new_threads,
        "the threads in the order of their replies",
        |r| {
            let first = r.keyed.get(&first)?;
            (summary_text(&first["latest"]) == Some("first answer, later")
                && first["ts"].as_u64() > r.keyed.get(&second)?["ts"].as_u64())
            .then_some(())
        },
    )
    .await;
    new.wait(new_threads, "the threads the homeserver lists", |r| {
        let first = r.keyed.get(&first)?;
        let second = r.keyed.get(&second)?;
        (summary_text(&first["root"]) == Some("first question")
            && summary_text(&first["latest"]) == Some("first answer, later")
            && summary_text(&second["root"]) == Some("second question")
            && summary_text(&second["latest"]) == Some("second answer, edited"))
        .then_some(())
    })
    .await;
    // Both threads open on the first device: each has its replies loaded.
    let open_thread = async |ui: &mut Ui, account: &str, root: &str, text: &str| {
        let timeline = ui
            .subscribe::<p::Timeline>(
                Some(account),
                TimelineParams {
                    room_id: workshop.clone(),
                    focus: thread(root),
                    show_hidden: false,
                },
            )
            .await;
        // As the app does at the top of a thread: a device that has not
        // loaded the thread asks for its replies.
        ui.request::<p::TimelinePaginate>(
            Some(account),
            PaginateParams {
                room_id: workshop.clone(),
                focus: thread(root),
                show_hidden: false,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
        ui.wait(timeline, &format!("{text:?} in the thread"), |r| {
            messages(&r.list)
                .iter()
                .any(|(_, shown)| *shown == text)
                .then_some(())
        })
        .await;
        timeline
    };
    let heidi_first = open_thread(&mut ui, &heidi, &first, "first answer, later").await;
    let heidi_second = open_thread(&mut ui, &heidi, &second, "second answer, edited").await;
    // When the latest reply is removed there, the thread stays, with the
    // reply before it.
    ui.request::<p::TimelineRedact>(
        Some(&ivan),
        RedactParams {
            room_id: workshop.clone(),
            focus: thread(&first),
            show_hidden: false,
            item_id: later_item,
            reason: None,
        },
    )
    .await;
    new.wait(new_threads, "the reply before the removed one", |r| {
        (summary_text(&r.keyed.get(&first)?["latest"]) == Some("first answer")).then_some(())
    })
    .await;
    // The removed reply is gone from the thread, open where it was loaded
    // and opened anew on the device that never loaded it.
    ui.wait(
        heidi_first,
        "the removed reply gone from the open thread",
        |r| {
            (!messages(&r.list)
                .iter()
                .any(|(_, shown)| *shown == "first answer, later"))
            .then_some(())
        },
    )
    .await;
    ui.unsubscribe(heidi_first);
    ui.unsubscribe(heidi_second);
    let new_first = open_thread(&mut new, &heidi_again, &first, "first answer").await;
    assert!(
        !messages(&new.replica(new_first).list)
            .iter()
            .any(|(_, shown)| *shown == "first answer, later"),
        "the removed reply shows in the thread"
    );
    new.unsubscribe(new_first);

    // In the encrypted room the new device lists the thread whether or not
    // it has keys for what was said before it came (the account's other
    // tests can give it some), and reads what is said after.
    let new_vault = new
        .subscribe::<p::Threads>(
            Some(&heidi_again),
            RoomParams {
                room_id: vault.clone(),
            },
        )
        .await;
    let utd_or = |shown: &Value, text: &str| {
        shown["body"]["t"] == "utd" || summary_text(shown) == Some(text)
    };
    new.wait(new_vault, "the encrypted thread", |r| {
        let listed = r.keyed.get(&secret)?;
        (utd_or(&listed["root"], "secret question") && utd_or(&listed["latest"], "secret answer"))
            .then_some(())
    })
    .await;
    say(&mut ui, &ivan, &vault, thread(&secret), "secret, later").await;
    new.wait(new_vault, "the reply sent after the device came", |r| {
        (summary_text(&r.keyed.get(&secret)?["latest"]) == Some("secret, later")).then_some(())
    })
    .await;

    drop(ui);
    drop(new);
    backend.shutdown().await;
    new_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&new_dir);
}

/// Who is typing shows for every room at once, without the account itself,
/// and a room leaves the list when nobody types in it any more.
#[tokio::test(flavor = "multi_thread")]
async fn typing_shows_for_every_room() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The accounts of `a_thread_keeps_its_replies_together` and
    // `a_recent_room_is_ready_before_it_is_opened`, which do not look at
    // the rooms made here.
    assert!(accounts.len() >= 10, "this test needs a tenth account");
    let dir = data_dir("typing-rooms");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let lena = login(&mut ui, &homeserver, &accounts[2]).await;
    let max = login(&mut ui, &homeserver, &accounts[9]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&lena),
            CreateRoomParams {
                request: json!({ "name": "Porch", "preset": "public_chat" }),
            },
        )
        .await
        .room_id;
    ui.request::<p::RoomJoin>(
        Some(&max),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&lena), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let typing = ui.subscribe::<p::TypingRooms>(Some(&lena), Empty {}).await;
    assert!(ui.replica(typing).keyed.is_empty());

    let set_typing = |typing: bool| TypingParams {
        room_id: room_id.clone(),
        typing,
    };
    // The account's own typing is left out.
    ui.request::<p::RoomSetTyping>(Some(&lena), set_typing(true))
        .await;
    ui.request::<p::RoomSetTyping>(Some(&max), set_typing(true))
        .await;
    ui.wait(typing, "the other member typing", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["userIds"] == json!([max]))
            .map(|_| ())
    })
    .await;
    ui.request::<p::RoomSetTyping>(Some(&max), set_typing(false))
        .await;
    ui.wait(typing, "nobody else typing", |r| {
        (!r.keyed.contains_key(&room_id)).then_some(())
    })
    .await;

    // Someone whose "stopped typing" never comes is not shown for good: they
    // go a few seconds after they started, although the homeserver still
    // has them typing for half a minute.
    ui.request::<p::RawRequest>(
        Some(&max),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{room_id}/typing/{max}"),
            query: None,
            body: Some(json!({ "typing": true, "timeout": 30_000 })),
        },
    )
    .await;
    ui.wait(typing, "the other member typing again", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    let shown = std::time::Instant::now();
    ui.wait(typing, "the typing to expire", |r| {
        (!r.keyed.contains_key(&room_id)).then_some(())
    })
    .await;
    assert!(
        shown.elapsed() < std::time::Duration::from_secs(15),
        "shown for {:?}",
        shown.elapsed()
    );
    ui.request::<p::RoomSetTyping>(Some(&lena), set_typing(false))
        .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A path as the proxy sees it, with the characters of room IDs decoded.
fn decoded_path(path: &str) -> String {
    path.replace("%21", "!")
        .replace("%3A", ":")
        .replace("%3a", ":")
        .replace("%24", "$")
}

/// The room ID in a client-server API path, if any, as it is spelled
/// there.
fn room_after_rooms(path: &str) -> Option<String> {
    let rest = path.split("/rooms/").nth(1)?;
    Some(rest.split('/').next()?.to_owned())
}

/// How the proxy of `a_room_meant_to_be_encrypted_gets_no_message_in_clear`
/// fails a question about a room's encryption.
#[derive(Clone, Copy)]
enum ReadFailure {
    ServerError,
    Limited,
    Hang,
}

/// What the proxy of `a_room_meant_to_be_encrypted_gets_no_message_in_clear`
/// does, and what it saw.
#[derive(Default)]
struct SealPlan {
    /// The next encrypted creation's answer is lost.
    lose_next_create: bool,
    /// Rooms made by a creation whose answer was lost.
    lost_creates: Vec<String>,
    /// Rooms the homeserver is made to call unencrypted until then, as one
    /// whose initial state is not in yet.
    deny_until: std::collections::HashMap<String, std::time::Instant>,
    /// Rooms whose encryption questions fail, in this order.
    failing: std::collections::HashMap<String, std::collections::VecDeque<ReadFailure>>,
    /// Rooms whose next encryption write is taken but its answer lost.
    lose_next_write: std::collections::HashSet<String>,
    /// Rooms whose next encryption write is limited, never taken.
    limit_next_write: std::collections::HashSet<String>,
    /// Every event sent: room, type, body.
    sends: Vec<(String, String, Value)>,
}

impl SealPlan {
    /// Whether any event of `event_type` went to the room.
    fn sent(&self, room_id: &str, event_type: &str) -> usize {
        self.sends
            .iter()
            .filter(|(room, kind, _)| room == room_id && kind == event_type)
            .count()
    }
}

/// No message of a room that must be encrypted goes out in clear, and none of
/// a plain room is held for good. Every sync leaves the rooms' encryption
/// events out, so the backend knows a room is encrypted only by asking. Rooms
/// are made encrypted here and by another client of the account, and written
/// in at once; others are made unencrypted, written in, then turned
/// encrypted. An encrypted creation whose answer is lost, in a room the
/// homeserver still calls unencrypted for a while, gets its message encrypted,
/// also across a restart. Questions that fail (an error, a limit, no answer)
/// hold a plain room's message until one succeeds, then it goes by itself.
/// An encryption write whose answer is lost, and one the homeserver limits,
/// are finished by themselves, and what is written meanwhile goes encrypted.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_meant_to_be_encrypted_gets_no_message_in_clear() {
    use std::sync::Mutex;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The account of `typing_shows_for_every_room`, whose rooms nothing else
    // looks at.
    assert!(accounts.len() >= 3, "this test needs a third account");
    let account = &accounts[2];
    let plan: Arc<Mutex<SealPlan>> = Arc::default();
    let proxy = {
        let plan = plan.clone();
        Proxy::start(&homeserver, move |seen| {
            let path = decoded_path(seen.path);
            let room = room_after_rooms(&path).unwrap_or_default();
            let mut kept = plan.lock().unwrap();
            if seen.method == "PUT" && path.contains("/send/") {
                let event_type = path.split("/send/").nth(1).unwrap_or("").split('/').next();
                let event_type = event_type.unwrap_or("").to_owned();
                kept.sends.push((room, event_type, seen.body.clone()));
                return Verdict::Forward;
            }
            if seen.method == "POST"
                && path.ends_with("/createRoom")
                && seen.body["initial_state"]
                    .to_string()
                    .contains("m.room.encryption")
                && std::mem::take(&mut kept.lose_next_create)
            {
                let plan = plan.clone();
                return Verdict::Edit(Box::new(move |_, body| {
                    if let Some(room_id) = body["room_id"].as_str() {
                        let mut kept = plan.lock().unwrap();
                        kept.lost_creates.push(room_id.to_owned());
                        kept.deny_until.insert(
                            room_id.to_owned(),
                            std::time::Instant::now() + std::time::Duration::from_secs(6),
                        );
                    }
                    (504, json!({}))
                }));
            }
            if path.contains("/state/m.room.encryption") {
                if seen.method == "PUT" {
                    if kept.limit_next_write.remove(&room) {
                        return Verdict::Answer(
                            429,
                            json!({
                                "errcode": "M_LIMIT_EXCEEDED",
                                "error": "Too many requests",
                                "retry_after_ms": 1500,
                            }),
                        );
                    }
                    if kept.lose_next_write.remove(&room) {
                        return Verdict::Edit(Box::new(|_, _| (504, json!({}))));
                    }
                    return Verdict::Forward;
                }
                if let Some(failure) = kept.failing.get_mut(&room).and_then(|f| f.pop_front()) {
                    return match failure {
                        ReadFailure::ServerError => {
                            Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "down" }))
                        }
                        ReadFailure::Limited => Verdict::Answer(
                            429,
                            json!({
                                "errcode": "M_LIMIT_EXCEEDED",
                                "error": "Too many requests",
                                "retry_after_ms": 500,
                            }),
                        ),
                        ReadFailure::Hang => Verdict::Hang,
                    };
                }
                if kept
                    .deny_until
                    .get(&room)
                    .is_some_and(|until| std::time::Instant::now() < *until)
                {
                    return Verdict::Answer(
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "Event not found." }),
                    );
                }
            }
            if path.ends_with("/sync") {
                // Every sync leaves the rooms' encryption events out.
                return Verdict::Edit(Box::new(|status, mut body| {
                    // `get_mut`: indexing would add the fields it misses.
                    if let Some(rooms) = body.get_mut("rooms").and_then(Value::as_object_mut) {
                        for room in rooms.values_mut() {
                            for field in ["required_state", "timeline"] {
                                if let Some(events) =
                                    room.get_mut(field).and_then(Value::as_array_mut)
                                {
                                    events.retain(|event| event["type"] != "m.room.encryption");
                                }
                            }
                        }
                    }
                    (status, body)
                }));
            }
            Verdict::Forward
        })
        .await
    };

    // Another client of the account, which makes rooms this backend learns
    // of only from the sync.
    let other = OtherClient::login(&homeserver, account).await;
    let dir = data_dir("sealed-rooms");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let lena = login(&mut ui, &proxy.url, account).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&lena), Empty {}).await;
    let encryption = json!({
        "type": "m.room.encryption",
        "state_key": "",
        "content": { "algorithm": "m.megolm.v1.aes-sha2" },
    });
    let create = |request: Value| CreateRoomParams { request };
    let mut left = Vec::new();

    // A plain room, made first so that its settle time is over by the time
    // its questions are made to fail.
    let plain = ui
        .request::<p::RoomCreate>(
            Some(&lena),
            create(json!({ "name": "Open", "preset": "private_chat" })),
        )
        .await
        .room_id;
    left.push(plain.clone());

    // As someone does who makes an encrypted room and types at once: the
    // message is sent as soon as the room is listed. A third of the rooms are
    // made unencrypted, written in (which waits out the settle time of a room
    // this account just made), and then turned encrypted through
    // `room.setState`, which is written in at once.
    const ROUNDS: usize = 6;
    let mut sealed = Vec::new();
    // Rooms that got one message in clear before they were turned encrypted.
    let mut turned = std::collections::HashSet::new();
    for round in 0..ROUNDS {
        let mut request = json!({
            "name": format!("Sealed {round}"),
            "preset": "private_chat",
            "initial_state": [encryption],
        });
        let turned_on = round % 3 == 2;
        if turned_on {
            request["initial_state"] = json!([]);
        }
        // Half of the others made here, half as another client of the
        // account makes them, which this backend learns of only from the
        // sync.
        let room_id = if round % 3 != 1 {
            ui.request::<p::RoomCreate>(Some(&lena), create(request))
                .await
                .room_id
        } else {
            let answer = json_of(
                other
                    .http
                    .post(format!("{}/_matrix/client/v3/createRoom", other.homeserver))
                    .bearer_auth(&other.token)
                    .header("Content-Type", "application/json")
                    .body(request.to_string())
                    .send()
                    .await
                    .expect("an answer"),
            )
            .await;
            answer["room_id"].as_str().expect("a room").to_owned()
        };
        left.push(room_id.clone());
        ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
            .await;
        if turned_on {
            turned.insert(room_id.clone());
            let txn = format!("sealed-plain-{round}");
            send_text_with_txn(&mut ui, &lena, &room_id, "before", &txn).await;
            let before = sent_event(&mut ui, &lena, &room_id, &txn).await;
            assert_eq!(r_str(&before, "type"), "m.room.message");
            ui.request::<p::RoomSetState>(
                Some(&lena),
                SetStateParams {
                    room_id: room_id.clone(),
                    event_type: "m.room.encryption".to_owned(),
                    state_key: String::new(),
                    content: encryption["content"].clone(),
                },
            )
            .await;
        }
        let txn = format!("sealed-{round}");
        send_text_with_txn(&mut ui, &lena, &room_id, "the first words", &txn).await;
        sealed.push((room_id, txn));
    }

    // The raw command (as Developer Tools use it) creates a room encrypted,
    // and turns encryption on, recorded as the ordinary commands record it:
    // what is written at once goes encrypted. A body that cannot be read is
    // refused.
    let raw = |method: &str, path: String, body: Value| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body: Some(body),
    };
    let raw_created = r_str(
        &ui.request::<p::RawRequest>(
            Some(&lena),
            raw(
                "POST",
                "/_matrix/client/v3/createRoom".to_owned(),
                json!({ "name": "Raw sealed", "initial_state": [encryption] }),
            ),
        )
        .await,
        "room_id",
    )
    .to_owned();
    left.push(raw_created.clone());
    let raw_enabled = ui
        .request::<p::RoomCreate>(
            Some(&lena),
            create(json!({ "name": "Raw turned", "preset": "private_chat" })),
        )
        .await
        .room_id;
    left.push(raw_enabled.clone());
    ui.request::<p::RawRequest>(
        Some(&lena),
        raw(
            "PUT",
            format!("/_matrix/client/v3/rooms/{raw_enabled}/state/m.room.encryption/"),
            encryption["content"].clone(),
        ),
    )
    .await;
    for room_id in [&raw_created, &raw_enabled] {
        ui.wait(rooms, "the room", |r| r.keyed.get(room_id).map(|_| ()))
            .await;
        let txn = format!("raw-{room_id}");
        send_text_with_txn(&mut ui, &lena, room_id, "written at once", &txn).await;
        sealed.push((room_id.clone(), txn));
    }
    let unreadable = ui
        .try_request::<p::RawRequest>(
            Some(&lena),
            raw(
                "PUT",
                format!("/_matrix/client/v3/rooms/{raw_enabled}/state/m.room.encryption/"),
                json!("megolm"),
            ),
        )
        .await
        .expect_err("refused");
    assert_eq!(unreadable.code, ErrorCode::BadRequest, "{unreadable:?}");

    // An encrypted creation whose answer is lost: the room is listed with
    // this account's create event, and the homeserver calls it unencrypted
    // for its first seconds. Written in at once, and the backend is started
    // again while the message waits.
    plan.lock().unwrap().lose_next_create = true;
    ui.try_request::<p::RoomCreate>(
        Some(&lena),
        create(json!({ "name": "Lost", "preset": "private_chat", "initial_state": [encryption] })),
    )
    .await
    .expect_err("the creation's answer is lost");
    let lost = plan
        .lock()
        .unwrap()
        .lost_creates
        .first()
        .cloned()
        .expect("a lost creation");
    left.push(lost.clone());
    ui.wait(rooms, "the lost creation's room", |r| {
        r.keyed.get(&lost).map(|_| ())
    })
    .await;
    send_text_with_txn(&mut ui, &lena, &lost, "the lost words", "sealed-lost").await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account restored", |r| {
        r.keyed
            .values()
            .any(|s| s["phase"] == "ready")
            .then_some(())
    })
    .await;
    sealed.push((lost.clone(), "sealed-lost".to_owned()));
    let rooms = ui.subscribe::<p::Rooms>(Some(&lena), Empty {}).await;

    // Questions about a plain room fail: an error, a limit, then no answer.
    // The message waits, never in clear before the homeserver says, and
    // goes by itself once a question succeeds.
    plan.lock().unwrap().failing.insert(
        plain.clone(),
        [
            ReadFailure::ServerError,
            ReadFailure::Limited,
            ReadFailure::Hang,
        ]
        .into_iter()
        .collect(),
    );
    send_text_with_txn(&mut ui, &lena, &plain, "open words", "open-words").await;
    let open = sent_event(&mut ui, &lena, &plain, "open-words").await;
    assert_eq!(r_str(&open, "type"), "m.room.message");
    assert!(
        plan.lock().unwrap().failing[&plain].is_empty(),
        "the message went before the questions that fail were asked"
    );

    // Encryption turned on with a write whose answer is lost, and with one
    // the homeserver limits: each is finished by itself, and what is written
    // at once goes encrypted.
    for (name, lose) in [("Lost write", true), ("Limited write", false)] {
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&lena),
                create(json!({ "name": name, "preset": "private_chat" })),
            )
            .await
            .room_id;
        left.push(room_id.clone());
        ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
            .await;
        {
            let mut kept = plan.lock().unwrap();
            if lose {
                kept.lose_next_write.insert(room_id.clone());
            } else {
                kept.limit_next_write.insert(room_id.clone());
            }
        }
        ui.try_request::<p::RoomSetState>(
            Some(&lena),
            SetStateParams {
                room_id: room_id.clone(),
                event_type: "m.room.encryption".to_owned(),
                state_key: String::new(),
                content: encryption["content"].clone(),
            },
        )
        .await
        .expect_err("the write's answer is lost or limited");
        let txn = format!("written-{name}");
        send_text_with_txn(&mut ui, &lena, &room_id, "written at once", &txn).await;
        sealed.push((room_id, txn));
    }

    // What went over the wire, and what the homeserver holds of each
    // message: encrypted.
    let mut in_clear = Vec::new();
    for (room_id, txn) in &sealed {
        let sent = sent_event(&mut ui, &lena, room_id, txn).await;
        if r_str(&sent, "type") != "m.room.encrypted" {
            in_clear.push(room_id.clone());
        }
    }
    {
        let kept = plan.lock().unwrap();
        for (room_id, _) in &sealed {
            if kept.sent(room_id, "m.room.message") > usize::from(turned.contains(room_id)) {
                in_clear.push(room_id.clone());
            }
        }
        assert_eq!(
            kept.sent(&lost, "m.room.message"),
            0,
            "the lost creation's room got plaintext"
        );
    }
    assert!(
        in_clear.is_empty(),
        "{} of {} messages went out in clear: {in_clear:?}",
        in_clear.len(),
        sealed.len()
    );

    for room_id in left {
        ui.request::<p::RoomLeave>(Some(&lena), RoomParams { room_id })
            .await;
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Sends a text message under the given transaction ID.
async fn send_text_with_txn(ui: &mut Ui, account: &str, room_id: &str, body: &str, txn_id: &str) {
    ui.request::<p::TimelineSend>(
        Some(account),
        SendParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": body }),
            event_type: None,
            reply_to: None,
            txn_id: Some(txn_id.to_owned()),
        },
    )
    .await;
}

/// The event that the homeserver holds of what this device sent under the
/// transaction ID, once it holds it.
async fn sent_event(ui: &mut Ui, account: &str, room_id: &str, txn_id: &str) -> Value {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let page = ui
            .request::<p::RawRequest>(
                Some(account),
                RawRequestParams {
                    method: "GET".to_owned(),
                    path: format!("/_matrix/client/v3/rooms/{room_id}/messages"),
                    query: Some(vec![
                        ("dir".to_owned(), "b".to_owned()),
                        ("limit".to_owned(), "30".to_owned()),
                    ]),
                    body: None,
                },
            )
            .await;
        let found = page["chunk"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|event| event["unsigned"]["transaction_id"] == txn_id)
            .cloned();
        if let Some(event) = found {
            return event;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "{txn_id} never reached {room_id}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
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
    ui.discover(&pending, &homeserver).await;
    // The browser comes back with the token, which the homeserver refuses.
    let refused = ui
        .try_request::<p::AuthLoginSso>(
            Some(&pending),
            LoginSsoParams {
                server: homeserver.clone(),
                idp_id: Some("invented-provider".to_owned()),
                action: Some(SsoAction::Register),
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
    // The homeserver hears that the user came to register.
    assert!(opened[0].contains("action=register"), "{}", opened[0]);
    for (action, expected) in [(None, false), (Some(SsoAction::Register), true)] {
        let url = ui
            .request::<p::AuthSsoUrl>(
                Some(&pending),
                SsoUrlParams {
                    server: homeserver.clone(),
                    redirect_url: "https://app.example/login".to_owned(),
                    idp_id: None,
                    action,
                },
            )
            .await
            .url;
        assert_eq!(url.contains("action=register"), expected, "{url}");
    }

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
/// once left a logout or an exit waiting forever. Each logout reaches the
/// account it names: the slot of an earlier login of the same account,
/// logged out already, once stood in for it.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_stopped_right_after_it_starts_stops() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let homeserver = proxy.url.clone();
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
        ui.discover(&pending, &homeserver).await;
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
        assert_eq!(
            proxy.count("POST /_matrix/client/v3/logout"),
            round + 1,
            "round {round}: the logout reached the homeserver"
        );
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

/// An account shut down while its stored session is being restored stays
/// down: the restore, held here inside the account's start after its stores
/// opened, does not start the sync behind the shutdown's back. An account
/// removed in that moment is removed once its restore is done: its session
/// ends on the homeserver and its sync stops, where the removal once
/// deleted the stores under the restore, which then carried on.
/// A refreshed pair of tokens is stored before anything uses it: while its
/// write is held, no request carries the new access token, and a backend
/// that stops there starts again on a pair the homeserver takes. A
/// homeserver that rotates refresh tokens (Synapse, when asked for one, as
/// the app does) refuses the previous refresh token once the new access
/// token was used, so a stop between that use and the write would leave a
/// session that can never refresh again.
#[tokio::test(flavor = "multi_thread")]
async fn a_refreshed_session_is_stored_before_its_new_token_is_used() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    use std::sync::atomic::{AtomicBool, Ordering};
    let expire = Arc::new(AtomicBool::new(false));
    let tokens = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let login_refresh = Arc::new(std::sync::Mutex::new(None));
    let proxy = Proxy::start(&homeserver, {
        let (expire, tokens) = (expire.clone(), tokens.clone());
        let login_refresh = login_refresh.clone();
        move |seen| {
            if seen.method == "POST" && seen.path.ends_with("/login") {
                let requested = seen.body["refresh_token"] == true;
                let login_refresh = login_refresh.clone();
                return Verdict::Edit(Box::new(move |status, body| {
                    if status == 200 {
                        let granted = body["refresh_token"]
                            .as_str()
                            .is_some_and(|token| !token.is_empty());
                        *login_refresh.lock().unwrap() = Some((requested, granted));
                    }
                    (status, body)
                }));
            }
            if let Some(token) = seen.token {
                let mut tokens = tokens.lock().unwrap();
                if !tokens.iter().any(|t| t == token) {
                    tokens.push(token.to_owned());
                }
            }
            // The access token runs out, once, as Synapse says it.
            if seen.token.is_some()
                && seen.path.contains("msc3575/sync")
                && expire.swap(false, Ordering::SeqCst)
            {
                return Verdict::Answer(
                    401,
                    json!({
                        "errcode": "M_UNKNOWN_TOKEN",
                        "error": "Access token has expired",
                        "soft_logout": true,
                    }),
                );
            }
            Verdict::Forward
        }
    })
    .await;
    let refreshes = || proxy.count("/refresh");
    let dir = data_dir("refresh-stored-first");
    let host = HeldHost::hold_saves(&dir, "session/");
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mxid = login(&mut ui, &proxy.url, &accounts[0]).await;
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account to be ready", |r| {
        (r.keyed.get(&mxid).is_some_and(|s| s["phase"] == "ready")).then_some(())
    })
    .await;
    tokio::time::timeout(PATIENCE, async {
        while tokens.lock().unwrap().is_empty() {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("a request with the access token");
    let before: Vec<String> = tokens.lock().unwrap().clone();
    assert_eq!(before.len(), 1, "one access token before the refresh");

    let (requested, granted) = login_refresh
        .lock()
        .unwrap()
        .expect("the homeserver answered the password login");
    assert!(requested, "the password login requests a refresh token");
    if !granted {
        // A homeserver can decline to issue a refresh token. In that case
        // the expired session needs a new sign-in.
        expire.store(true, Ordering::SeqCst);
        ui.wait(
            accounts_sub,
            "the expired account to ask for a new sign-in",
            |r| {
                (r.keyed
                    .get(&mxid)
                    .is_some_and(|s| s["attention"] == "softLogout"))
                .then_some(())
            },
        )
        .await;
        assert_eq!(refreshes(), 0, "no refresh without a refresh token");
        eprintln!("the homeserver issued no refresh token. The expired account asked for sign-in");
        drop(ui);
        backend.shutdown().await;
        return;
    }

    // The refresh's write of the session is held.
    host.arm();
    expire.store(true, Ordering::SeqCst);
    tokio::time::timeout(PATIENCE, host.reached())
        .await
        .expect("a write of the session after the refresh");
    assert!(refreshes() >= 1, "no refresh reached the homeserver");
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    // Compared, never printed: a failure shows no token.
    let held = tokens.lock().unwrap().clone();
    assert!(
        held == before,
        "the new access token was used before the refreshed session was stored ({} tokens seen)",
        held.len()
    );
    host.release();
    tokio::time::timeout(PATIENCE, async {
        while tokens.lock().unwrap().len() < 2 {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the new access token is used once stored");
    drop(ui);
    backend.shutdown().await;

    // Started again from what was stored: the new pair, which refreshes.
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(accounts_sub, "the account to be ready again", |r| {
        (r.keyed.get(&mxid).is_some_and(|s| s["phase"] == "ready")).then_some(())
    })
    .await;
    let refreshed = refreshes();
    expire.store(true, Ordering::SeqCst);
    tokio::time::timeout(PATIENCE, async {
        while refreshes() == refreshed || tokens.lock().unwrap().len() < 3 {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the stored refresh token is taken");
    let summary = ui.replica(accounts_sub).keyed[&mxid].clone();
    assert!(summary["attention"].is_null(), "{summary}");
    drop(ui);
    backend.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_account_stopped_while_it_restores_stays_stopped() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let syncs = || proxy.count("msc3575/sync");
    let logouts = || proxy.count("POST /_matrix/client/v3/logout");
    let settle = std::time::Duration::from_secs(3);
    let hold = std::time::Duration::from_millis(300);
    let dir = data_dir("stop-while-restoring");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let mxid = login(&mut ui, &proxy.url, &accounts[0]).await;
    drop(ui);
    backend.shutdown().await;

    // Shut down while the restore is held.
    let host = HeldHost::new(&dir, "unread-rules/");
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    tokio::time::timeout(PATIENCE, host.reached())
        .await
        .expect("the restore reaches the hold");
    let shutdown = tokio::spawn({
        let backend = backend.clone();
        async move { backend.shutdown().await }
    });
    tokio::time::sleep(hold).await;
    let before = syncs();
    host.release();
    tokio::time::timeout(PATIENCE, shutdown)
        .await
        .expect("the shutdown ends")
        .expect("the shutdown does not panic");
    tokio::time::sleep(settle).await;
    assert_eq!(syncs(), before, "the account synced after its shutdown");
    drop(backend);

    // Removed while the restore is held.
    let host = HeldHost::new(&dir, "unread-rules/");
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    tokio::time::timeout(PATIENCE, host.reached())
        .await
        .expect("the restore reaches the hold");
    let mut ui = Ui::connect(&backend);
    let logged_out = logouts();
    let release = async {
        tokio::time::sleep(hold).await;
        host.release();
    };
    let (removed, ()) = tokio::join!(
        ui.request::<p::AccountsRemove>(
            None,
            AccountParams {
                account: mxid.clone(),
            },
        ),
        release,
    );
    assert!(removed.session_ended);
    assert_eq!(
        logouts(),
        logged_out + 1,
        "the removal ended the session on the homeserver"
    );
    let stores = std::fs::read_dir(dir.join("stores"))
        .map(|entries| entries.count())
        .unwrap_or(0);
    assert_eq!(stores, 0, "the account's stores are gone");
    let after = syncs();
    tokio::time::sleep(settle).await;
    assert_eq!(syncs(), after, "the removed account still syncs");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A login on a slot that is still starting waits for the start to end. The
/// start, held here once it has read the slot's stored session, finds none
/// and marks the slot logged out; that once came after a login that had gone
/// ahead, and left its account logged out with its user given up, free to
/// sign in a second time on this device.
#[tokio::test(flavor = "multi_thread")]
async fn a_login_waits_for_its_slot_to_start() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Long enough for a login that does not wait to have finished.
    let hold = std::time::Duration::from_secs(3);
    let dir = data_dir("login-while-starting");
    let host = HeldHost::new(&dir, "session/");
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let accounts_sub = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    tokio::time::timeout(PATIENCE, host.reached())
        .await
        .expect("the start reaches the hold");
    ui.discover(&pending, &homeserver).await;
    let release = async {
        tokio::time::sleep(hold).await;
        host.release();
    };
    let (logged_in, ()) = tokio::join!(
        ui.request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: homeserver.clone(),
                user: accounts[0].user.clone(),
                password: accounts[0].password.clone(),
                device_name: None,
            },
        ),
        release,
    );
    let mxid = logged_in.account;
    ui.wait(accounts_sub, "the account syncing", |r| {
        r.keyed
            .get(&mxid)
            .is_some_and(|s| s["phase"] == "ready" && s["sync"] == "running")
            .then_some(())
    })
    .await;

    // A while later it is still signed in, and still holds its user.
    tokio::time::sleep(std::time::Duration::from_secs(1)).await;
    ui.request::<p::AppGetState>(None, Empty {}).await;
    // An account that gave its user up is listed as a blank login again.
    let phase = ui
        .replica(accounts_sub)
        .keyed
        .get(&mxid)
        .map(|s| s["phase"].clone());
    assert_eq!(
        phase,
        Some(json!("ready")),
        "the account was marked logged out"
    );
    let again = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    ui.discover(&again, &homeserver).await;
    // Signing in to it again switches to it, on its own slot.
    let twice = ui
        .request::<p::AuthLoginPassword>(
            Some(&again),
            LoginPasswordParams {
                server: homeserver.clone(),
                user: accounts[0].user.clone(),
                password: accounts[0].password.clone(),
                device_name: None,
            },
        )
        .await;
    assert!(twice.switched, "the account signed in a second time");
    assert_eq!(twice.account, mxid);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A homeserver that asks for single sign-on before it signs a device out
/// gets it through its own page: the question names the page, with the
/// homeserver's session, and the request goes again with the session once
/// the user says they are done there. The test servers ask for passwords,
/// so a proxy plays the homeserver's part.
#[tokio::test(flavor = "multi_thread")]
async fn single_sign_on_goes_through_the_homeserver_page() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    const SESSION: &str = "sso-session-for-the-test";
    const DEVICE: &str = "sso-device-for-the-test";
    let sent_auth = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let proxy = {
        let sent_auth = sent_auth.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.method == "GET" && seen.path.ends_with("/devices") {
                return Verdict::Answer(200, json!({ "devices": [{ "device_id": DEVICE }] }));
            }
            if !(seen.method == "POST" && seen.path.ends_with("/delete_devices")) {
                return Verdict::Forward;
            }
            sent_auth.lock().unwrap().push(seen.body["auth"].clone());
            if seen.body["auth"] == json!({ "session": SESSION }) {
                Verdict::Answer(200, json!({}))
            } else {
                Verdict::Answer(
                    401,
                    json!({
                        "flows": [{ "stages": ["m.login.sso"] }],
                        "params": {},
                        "session": SESSION,
                    }),
                )
            }
        })
        .await
    };
    let dir = data_dir("sso-step");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    ui.discover(&pending, &proxy.url).await;
    let mxid = ui
        .request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: proxy.url.clone(),
                user: accounts[0].user.clone(),
                password: accounts[0].password.clone(),
                device_name: None,
            },
        )
        .await
        .account;

    let mut asked = Vec::new();
    ui.try_request_answering::<p::DevicesDelete>(
        Some(&mxid),
        DeleteDevicesParams {
            device_ids: vec![DEVICE.to_owned()],
        },
        |kind, data| {
            assert_eq!(kind, p::AskKind::Uia);
            asked.push(data.clone());
            json!({ "stage": "fallback" })
        },
    )
    .await
    .expect("signed out after single sign-on");
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(asked[0]["flows"], json!([["m.login.sso"]]));
    assert_eq!(
        asked[0]["fallback"]["m.login.sso"],
        format!(
            "{}/_matrix/client/v3/auth/m.login.sso/fallback/web?session={SESSION}",
            proxy.url.trim_end_matches('/')
        ),
    );
    assert_eq!(
        *sent_auth.lock().unwrap(),
        vec![Value::Null, json!({ "session": SESSION })],
    );

    ui.request::<p::AuthLogout>(Some(&mxid), Empty {}).await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A pending account, with the server looked up.
async fn pending_on(ui: &mut Ui, server: &str) -> String {
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    ui.discover(&pending, server).await;
    pending
}

/// The next stage of a question: from the first flow, after the stages
/// completed.
fn next_stage(ask: &Value) -> String {
    let completed = ask["completed"].as_array().unwrap();
    ask["flows"][0]
        .as_array()
        .unwrap()
        .iter()
        .find(|stage| !completed.contains(stage))
        .and_then(Value::as_str)
        .expect("a stage left")
        .to_owned()
}

/// Registration asks for every stage the homeserver names, one at a time,
/// and sends each answer the way the spec has it: a registration token
/// (again, after a wrong one), the terms, a CAPTCHA, and an email link,
/// which the backend has the homeserver send to the address the user
/// gives. The test servers ask for a token at most, so a proxy plays the
/// homeserver's part, and ends the registration once every stage is done.
#[tokio::test(flavor = "multi_thread")]
async fn registration_answers_every_stage() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    const SESSION: &str = "registration-session-of-the-test";
    const SID: &str = "email-sid-of-the-test";
    let stages = [
        "m.login.registration_token",
        "m.login.terms",
        "m.login.recaptcha",
        "m.login.email.identity",
    ];
    let bodies = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let completed = Arc::new(std::sync::Mutex::new(Vec::<&'static str>::new()));
    let proxy = {
        let bodies = bodies.clone();
        let completed = completed.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.method != "POST" {
                return Verdict::Forward;
            }
            if seen.path.ends_with("/register/email/requestToken") {
                bodies
                    .lock()
                    .unwrap()
                    .push(("requestToken".to_owned(), seen.body.clone()));
                return Verdict::Answer(200, json!({ "sid": SID }));
            }
            if !seen.path.ends_with("/register") {
                return Verdict::Forward;
            }
            bodies
                .lock()
                .unwrap()
                .push(("register".to_owned(), seen.body.clone()));
            let auth = &seen.body["auth"];
            let mut done = completed.lock().unwrap();
            let mut error = None;
            match auth["type"].as_str() {
                Some("m.login.registration_token") if auth["token"] == "right-token" => {
                    done.push(stages[0])
                }
                Some("m.login.registration_token") => {
                    error = Some(("M_FORBIDDEN", "That token is not valid"))
                }
                Some("m.login.terms") => done.push(stages[1]),
                Some("m.login.recaptcha") if auth["response"] == "captcha-response" => {
                    done.push(stages[2])
                }
                Some("m.login.email.identity") if auth["threepid_creds"]["sid"] == SID => {
                    return Verdict::Answer(
                        403,
                        json!({ "errcode": "M_FORBIDDEN", "error": "the test ends here" }),
                    );
                }
                _ => {}
            }
            let mut answer = json!({
                "flows": [{ "stages": stages }],
                "params": {
                    "m.login.recaptcha": { "public_key": "public-key-of-the-test" },
                    "m.login.terms": { "policies": { "privacy_policy": {
                        "version": "1",
                        "en": { "name": "Privacy", "url": "https://hs.example/privacy" },
                    } } },
                },
                "session": SESSION,
                "completed": *done,
            });
            if let Some((errcode, message)) = error {
                answer["errcode"] = json!(errcode);
                answer["error"] = json!(message);
            }
            Verdict::Answer(401, answer)
        })
        .await
    };
    let dir = data_dir("register-stages");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = pending_on(&mut ui, &proxy.url).await;

    let flows = ui
        .request::<p::AuthRegisterFlows>(
            Some(&pending),
            RegisterFlowsParams {
                server: proxy.url.clone(),
            },
        )
        .await;
    assert_eq!(flows.status, RegistrationStatus::Open);
    assert_eq!(flows.flows, vec![stages.map(str::to_owned).to_vec()]);
    assert_eq!(
        flows.params["m.login.recaptcha"]["public_key"],
        "public-key-of-the-test"
    );

    let mut asked = Vec::new();
    let ended = ui
        .try_request_answering::<p::AuthRegister>(
            Some(&pending),
            RegisterParams {
                server: proxy.url.clone(),
                username: " newcomer ".to_owned(),
                password: "a password of the test".to_owned(),
                device_name: Some("Dirac test".to_owned()),
            },
            |kind, ask| {
                assert_eq!(kind, p::AskKind::Uia);
                asked.push(ask.clone());
                match next_stage(ask).as_str() {
                    "m.login.registration_token" if ask["error"].is_null() => {
                        json!({ "stage": "m.login.registration_token", "token": "wrong-token" })
                    }
                    "m.login.registration_token" => {
                        json!({ "stage": "m.login.registration_token", "token": " right-token " })
                    }
                    "m.login.terms" => json!({ "stage": "m.login.terms" }),
                    "m.login.recaptcha" => {
                        json!({ "stage": "m.login.recaptcha", "response": "captcha-response" })
                    }
                    "m.login.email.identity" if ask["emailSentTo"].is_null() => {
                        json!({ "stage": "m.login.email.identity", "sendTo": " someone@example.org " })
                    }
                    "m.login.email.identity" => json!({ "stage": "m.login.email.identity" }),
                    other => panic!("asked for {other}"),
                }
            },
        )
        .await
        .expect_err("the proxy ends the registration");
    assert_eq!(
        ended.matrix.as_ref().unwrap().errcode,
        "M_FORBIDDEN",
        "{ended:?}"
    );
    assert!(ended.message.contains("the test ends here"), "{ended:?}");

    // One question per stage, the token twice, and the email stage again
    // once the link was sent.
    let next: Vec<String> = asked.iter().map(next_stage).collect();
    assert_eq!(
        next,
        [
            stages[0], stages[0], stages[1], stages[2], stages[3], stages[3]
        ],
        "{asked:?}"
    );
    assert!(asked[0]["error"].is_null());
    assert_eq!(asked[1]["error"]["errcode"], "M_FORBIDDEN", "{asked:?}");
    assert!(asked[4]["emailSentTo"].is_null());
    assert_eq!(asked[5]["emailSentTo"], "someone@example.org");
    assert_eq!(
        asked[0]["fallback"]["m.login.recaptcha"],
        format!(
            "{}/_matrix/client/v3/auth/m.login.recaptcha/fallback/web?session={SESSION}",
            proxy.url.trim_end_matches('/')
        )
    );
    assert_eq!(
        asked[0]["params"]["m.login.terms"]["policies"]["privacy_policy"]["en"]["url"],
        "https://hs.example/privacy"
    );

    let bodies = bodies.lock().unwrap().clone();
    let registers: Vec<&Value> = bodies
        .iter()
        .filter(|(what, _)| what == "register")
        .map(|(_, body)| body)
        .collect();
    // Asked once for the flows, then once without an answer, then with each.
    assert_eq!(registers.len(), 7, "{registers:?}");
    for body in &registers[1..] {
        assert_eq!(body["username"], "newcomer");
        assert_eq!(body["password"], "a password of the test");
        assert_eq!(body["initial_device_display_name"], "Dirac test");
    }
    assert!(registers[1]["auth"].is_null());
    for body in &registers[2..] {
        assert_eq!(body["auth"]["session"], SESSION, "{body}");
    }
    assert_eq!(registers[3]["auth"]["token"], "right-token");
    let sent: Vec<&Value> = bodies
        .iter()
        .filter(|(what, _)| what == "requestToken")
        .map(|(_, body)| body)
        .collect();
    assert_eq!(sent.len(), 1, "{sent:?}");
    assert_eq!(sent[0]["email"], "someone@example.org");
    assert_eq!(sent[0]["send_attempt"], 1);
    assert_eq!(
        registers[6]["auth"]["threepid_creds"]["client_secret"],
        sent[0]["client_secret"]
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A homeserver that takes new accounts gets one, with the registration
/// token it asks for, and the new account is signed in at once, as it was
/// in v1.9. One that takes none says so. Registration on the test servers
/// needs their token, which `DIRAC_TEST_REGISTRATION_TOKEN` gives; without
/// it, only the closed case is checked.
#[tokio::test(flavor = "multi_thread")]
async fn registration_signs_the_new_account_in() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("register");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = pending_on(&mut ui, &homeserver).await;
    let flows = ui
        .request::<p::AuthRegisterFlows>(
            Some(&pending),
            RegisterFlowsParams {
                server: homeserver.clone(),
            },
        )
        .await;
    let username = format!("reg{}", dirac_core::util::random_id().to_lowercase());
    let register = || RegisterParams {
        server: homeserver.clone(),
        username: username.clone(),
        password: "a password of the test".to_owned(),
        device_name: None,
    };
    if flows.status == RegistrationStatus::Disabled {
        let refused = ui
            .try_request::<p::AuthRegister>(Some(&pending), register())
            .await
            .expect_err("registration is closed");
        assert_eq!(refused.matrix.unwrap().status, 403);
    } else if let Ok(token) = std::env::var("DIRAC_TEST_REGISTRATION_TOKEN") {
        assert_eq!(flows.status, RegistrationStatus::Open, "{flows:?}");
        let mut asked = Vec::new();
        let registered = ui
            .try_request_answering::<p::AuthRegister>(Some(&pending), register(), |_, ask| {
                asked.push(ask.clone());
                match next_stage(ask).as_str() {
                    "m.login.registration_token" => {
                        json!({ "stage": "m.login.registration_token", "token": token })
                    }
                    "m.login.dummy" => json!({ "stage": "m.login.dummy" }),
                    other => panic!("asked for {other}"),
                }
            })
            .await
            .expect("registered");
        assert!(
            registered.account.starts_with(&format!("@{username}:")),
            "{registered:?}"
        );
        assert!(!asked.is_empty());
        assert!(registered.signed_in, "{registered:?}");
        // Signed in: the account syncs and the homeserver knows the device.
        let whoami = raw_get(
            &mut ui,
            &registered.account,
            "/_matrix/client/v3/account/whoami".to_owned(),
        )
        .await;
        assert_eq!(whoami["user_id"], registered.account);
        assert_eq!(
            whoami["device_id"].as_str(),
            registered.device_id.as_deref()
        );
        ui.request::<p::AuthLogout>(Some(&registered.account), Empty {})
            .await;
    } else {
        eprintln!("registration not tried: no DIRAC_TEST_REGISTRATION_TOKEN");
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A new account's first identity goes out with its registration, once, and
/// the answer is lost: a gateway answers in the homeserver's place. Nothing
/// is uploaded again on its own, with the password at hand or after a
/// restart, and the account says it has no identity. The user sets it up
/// from there (`firstSetup`), and the device is verified, with a recovery
/// key. Needs a registration token.
#[tokio::test(flavor = "multi_thread")]
async fn a_first_setup_whose_answer_was_lost_is_set_up_by_the_user() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let Ok(token) = std::env::var("DIRAC_TEST_REGISTRATION_TOKEN") else {
        eprintln!("skipped: no DIRAC_TEST_REGISTRATION_TOKEN");
        return;
    };
    let uploads = Arc::new(std::sync::atomic::AtomicU32::new(0));
    // While set, the homeserver's answers to key queries say that it could
    // not answer for its own server: no answer that the account has no
    // identity.
    let unsure = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = {
        let (uploads, unsure) = (uploads.clone(), unsure.clone());
        Proxy::start(&homeserver, move |seen| {
            if seen.method == "POST"
                && seen.path.ends_with("/keys/device_signing/upload")
                && uploads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0
            {
                Verdict::Answer(502, json!({}))
            } else if seen.method == "POST"
                && seen.path.ends_with("/keys/query")
                && unsure.load(std::sync::atomic::Ordering::SeqCst)
            {
                Verdict::Edit(Box::new(|status, mut body| {
                    let server = body["device_keys"]
                        .as_object()
                        .and_then(|users| users.keys().next().cloned())
                        .and_then(|user| user.split_once(':').map(|(_, s)| s.to_owned()))
                        .unwrap_or_default();
                    body["failures"] = json!({ server: { "error": "unreachable" } });
                    (status, body)
                }))
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let uploaded = || uploads.load(std::sync::atomic::Ordering::SeqCst);
    let dir = data_dir("first-setup");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = pending_on(&mut ui, &proxy.url).await;
    let password = "a password of the test";
    let username = format!("first{}", dirac_core::util::random_id().to_lowercase());
    let registered = ui
        .try_request_answering::<p::AuthRegister>(
            Some(&pending),
            RegisterParams {
                server: proxy.url.clone(),
                username,
                password: password.to_owned(),
                device_name: None,
            },
            |_, ask| match next_stage(ask).as_str() {
                "m.login.registration_token" => {
                    json!({ "stage": "m.login.registration_token", "token": token })
                }
                "m.login.dummy" => json!({ "stage": "m.login.dummy" }),
                other => panic!("asked for {other}"),
            },
        )
        .await
        .expect("registered");
    let account = registered.account;
    let missing = |r: &support::Replica| (r.value["identityMissing"] == true).then_some(());
    let session = ui
        .subscribe::<p::SessionStream>(Some(&account), Empty {})
        .await;
    ui.wait(session, "the account to have no identity", missing)
        .await;
    // The login's setup goes out once the start's tasks are done; then
    // nothing more.
    let deadline = std::time::Instant::now() + PATIENCE;
    while uploaded() == 0 {
        assert!(
            std::time::Instant::now() < deadline,
            "the login's setup never went out"
        );
        ui.pump(std::time::Duration::from_millis(500)).await;
    }
    ui.pump(std::time::Duration::from_secs(5)).await;
    assert_eq!(uploaded(), 1, "the setup went out once");

    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let session = ui
        .subscribe::<p::SessionStream>(Some(&account), Empty {})
        .await;
    ui.wait(session, "no identity after a restart", missing)
        .await;
    ui.pump(std::time::Duration::from_secs(5)).await;
    assert_eq!(uploaded(), 1, "nothing went out on its own after a restart");

    // While the homeserver cannot say that the account has no identity, Set
    // Up makes and sends nothing.
    unsure.store(true, std::sync::atomic::Ordering::SeqCst);
    let refused = ui
        .try_request::<p::CryptoResetIdentity>(
            Some(&account),
            ResetIdentityParams {
                passphrase: None,
                first_setup: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect_err("no first setup without a certain answer");
    assert_eq!(refused.code, ErrorCode::Conflict, "{refused:?}");
    assert_eq!(uploaded(), 1, "nothing went out for a setup refused");
    unsure.store(false, std::sync::atomic::Ordering::SeqCst);

    let (key, _) = answer_passwords::<p::CryptoResetIdentity>(
        &mut ui,
        &account,
        ResetIdentityParams {
            passphrase: None,
            first_setup: Some(true),
            ..Default::default()
        },
        &[password],
    )
    .await
    .expect("the user sets the identity up");
    assert!(!key.recovery_key.is_empty());
    // Once, and once more as the answer to the homeserver's question if it
    // asked one.
    let after_setup = uploaded();
    assert!((2..=3).contains(&after_setup), "{after_setup} uploads");
    ui.wait(session, "the device to be verified", |r| {
        (r.value["verified"] == true && r.value["identityMissing"] == false).then_some(())
    })
    .await;

    // Asked again, the first setup is refused: the account has an identity.
    let refused = ui
        .try_request::<p::CryptoResetIdentity>(
            Some(&account),
            ResetIdentityParams {
                passphrase: None,
                first_setup: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect_err("an account with an identity is not set up again");
    assert_eq!(refused.code, ErrorCode::Conflict, "{refused:?}");
    assert_eq!(uploaded(), after_setup);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A new account's first identity goes out with its registration, the
/// homeserver takes it, and only its answer is lost: the device asks the
/// homeserver once the upload is over, finds the identity it sent, and puts
/// it in use: it is verified, with nothing sent again and no Set Up asked
/// of the user. Needs a registration token.
#[tokio::test(flavor = "multi_thread")]
async fn a_first_setup_taken_with_its_answer_lost_is_in_use() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let Ok(token) = std::env::var("DIRAC_TEST_REGISTRATION_TOKEN") else {
        eprintln!("skipped: no DIRAC_TEST_REGISTRATION_TOKEN");
        return;
    };
    let uploads = Arc::new(std::sync::atomic::AtomicU32::new(0));
    let proxy = {
        let uploads = uploads.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.method == "POST"
                && seen.path.ends_with("/keys/device_signing/upload")
                && uploads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0
            {
                // The homeserver takes it; a gateway loses its answer.
                Verdict::Edit(Box::new(|_, _| (502, json!({}))))
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("first-setup-taken");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = pending_on(&mut ui, &proxy.url).await;
    let username = format!("taken{}", dirac_core::util::random_id().to_lowercase());
    let registered = ui
        .try_request_answering::<p::AuthRegister>(
            Some(&pending),
            RegisterParams {
                server: proxy.url.clone(),
                username,
                password: "a password of the test".to_owned(),
                device_name: None,
            },
            |_, ask| match next_stage(ask).as_str() {
                "m.login.registration_token" => {
                    json!({ "stage": "m.login.registration_token", "token": token })
                }
                "m.login.dummy" => json!({ "stage": "m.login.dummy" }),
                other => panic!("asked for {other}"),
            },
        )
        .await
        .expect("registered");
    let account = registered.account;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&account), Empty {})
        .await;
    ui.wait(session, "the device to be verified by its identity", |r| {
        (r.value["verified"] == true && r.value["identityMissing"] == false).then_some(())
    })
    .await;
    ui.pump(std::time::Duration::from_secs(3)).await;
    assert_eq!(
        uploads.load(std::sync::atomic::Ordering::SeqCst),
        1,
        "nothing was sent again"
    );
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A password reset has the homeserver mail its link first, then asks the
/// user to follow it, and asks again while the homeserver says the link has
/// not been followed. An address the homeserver does not know fails at
/// once. The test servers send no email, so a proxy plays the
/// homeserver's part.
#[tokio::test(flavor = "multi_thread")]
async fn a_password_reset_waits_for_the_email_link() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    const SESSION: &str = "reset-session-of-the-test";
    const SID: &str = "reset-sid-of-the-test";
    let bodies = Arc::new(std::sync::Mutex::new(Vec::<(String, Value)>::new()));
    let proxy = {
        let bodies = bodies.clone();
        Proxy::start(&homeserver, move |seen| {
            if seen.method != "POST" {
                return Verdict::Forward;
            }
            if seen.path.ends_with("/account/password/email/requestToken") {
                bodies
                    .lock()
                    .unwrap()
                    .push(("requestToken".to_owned(), seen.body.clone()));
                if seen.body["email"] == "nobody@example.org" {
                    return Verdict::Answer(
                        400,
                        json!({ "errcode": "M_THREEPID_NOT_FOUND", "error": "No such address" }),
                    );
                }
                return Verdict::Answer(200, json!({ "sid": SID }));
            }
            if !seen.path.ends_with("/account/password") {
                return Verdict::Forward;
            }
            let mut bodies = bodies.lock().unwrap();
            bodies.push(("password".to_owned(), seen.body.clone()));
            let tries = bodies
                .iter()
                .filter(|(what, body)| what == "password" && !body["auth"].is_null())
                .count();
            let mut answer = json!({
                "flows": [{ "stages": ["m.login.email.identity"] }],
                "params": {},
                "session": SESSION,
            });
            match tries {
                0 => Verdict::Answer(401, answer),
                1 => {
                    answer["errcode"] = json!("M_UNAUTHORIZED");
                    answer["error"] = json!("The email link has not been followed");
                    Verdict::Answer(401, answer)
                }
                _ => Verdict::Answer(200, json!({})),
            }
        })
        .await
    };
    let dir = data_dir("reset-password");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = pending_on(&mut ui, &proxy.url).await;
    let reset = |email: &str| ResetPasswordParams {
        server: proxy.url.clone(),
        email: email.to_owned(),
        new_password: "a new password of the test".to_owned(),
    };

    let mut asked = Vec::new();
    let unknown = ui
        .try_request_answering::<p::AuthResetPassword>(
            Some(&pending),
            reset("nobody@example.org"),
            |_, ask| {
                asked.push(ask.clone());
                Value::Null
            },
        )
        .await
        .expect_err("an address the homeserver does not know");
    assert_eq!(unknown.matrix.unwrap().errcode, "M_THREEPID_NOT_FOUND");
    assert!(asked.is_empty(), "{asked:?}");

    ui.try_request_answering::<p::AuthResetPassword>(
        Some(&pending),
        reset("someone@example.org"),
        |kind, ask| {
            assert_eq!(kind, p::AskKind::Uia);
            asked.push(ask.clone());
            json!({ "stage": "m.login.email.identity" })
        },
    )
    .await
    .expect("the password is reset");
    assert_eq!(asked.len(), 2, "{asked:?}");
    for ask in &asked {
        assert_eq!(ask["emailSentTo"], "someone@example.org");
        assert_eq!(ask["flows"], json!([["m.login.email.identity"]]));
    }
    assert!(asked[0]["error"].is_null());
    assert_eq!(asked[1]["error"]["errcode"], "M_UNAUTHORIZED");

    let bodies = bodies.lock().unwrap().clone();
    let sent: Vec<&Value> = bodies
        .iter()
        .filter(|(what, _)| what == "requestToken")
        .map(|(_, body)| body)
        .collect();
    assert_eq!(sent.len(), 2, "{sent:?}");
    let changes: Vec<&Value> = bodies
        .iter()
        .filter(|(what, _)| what == "password")
        .map(|(_, body)| body)
        .collect();
    assert_eq!(changes.len(), 3, "{changes:?}");
    for body in &changes {
        assert_eq!(body["new_password"], "a new password of the test");
        assert_eq!(body["logout_devices"], false);
    }
    assert!(changes[0]["auth"].is_null());
    for body in &changes[1..] {
        assert_eq!(body["auth"]["type"], "m.login.email.identity");
        assert_eq!(body["auth"]["session"], SESSION);
        assert_eq!(body["auth"]["threepid_creds"]["sid"], SID);
        assert_eq!(
            body["auth"]["threepid_creds"]["client_secret"],
            sent[1]["client_secret"]
        );
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A login the homeserver limits fails at once, with the time to wait that
/// the homeserver gave, instead of waiting that time out (over five minutes
/// on common servers) while the login screen spins. The test servers run
/// without login limits, so a proxy plays the homeserver's part.
#[tokio::test(flavor = "multi_thread")]
async fn a_limited_login_says_when_to_try_again() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |seen| {
        if seen.method == "POST" && seen.path.ends_with("/login") {
            Verdict::Answer(
                429,
                json!({
                    "errcode": "M_LIMIT_EXCEEDED",
                    "error": "Too many requests",
                    "retry_after_ms": 330_000,
                }),
            )
        } else {
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("limited-login");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Empty {})
        .await
        .account;
    ui.discover(&pending, &proxy.url).await;
    let started = std::time::Instant::now();
    let refused = ui
        .try_request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: proxy.url.clone(),
                user: accounts[0].user.clone(),
                password: accounts[0].password.clone(),
                device_name: None,
            },
        )
        .await
        .expect_err("the login is limited");
    let took = started.elapsed();
    assert!(took < std::time::Duration::from_secs(10), "took {took:?}");
    let matrix = refused.matrix.expect("the homeserver's error");
    assert_eq!(matrix.status, 429);
    assert_eq!(matrix.errcode, "M_LIMIT_EXCEEDED");
    assert_eq!(matrix.retry_after_ms, Some(330_000));
    assert_eq!(
        proxy.count("POST /_matrix/client/v3/login"),
        1,
        "the login was not sent again"
    );
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// An account is signed in once per device. A second login of it is
/// refused with a message that says so, and the device the homeserver made
/// for it is signed out again. Logging out frees the account, and the slot
/// that logged out signs in again on new stores, as the same account or as
/// another; before, the old stores stayed, and the SDK refused them as
/// another device's.
#[tokio::test(flavor = "multi_thread")]
async fn an_account_signs_in_once_per_device() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("sign-in-once");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = &accounts[0];
    let begin = async |ui: &mut Ui| {
        let pending = ui
            .request::<p::AccountsBeginLogin>(None, Empty {})
            .await
            .account;
        ui.discover(&pending, &homeserver).await;
        pending
    };
    // Other tests sign the same accounts in and out meanwhile: each login
    // here names its device, so that it can be told apart.
    let tag = dirac_core::util::random_id();
    let sign_in = async |ui: &mut Ui, pending: &str, device: &str| {
        ui.try_request::<p::AuthLoginPassword>(
            Some(pending),
            LoginPasswordParams {
                server: homeserver.clone(),
                user: account.user.clone(),
                password: account.password.clone(),
                device_name: Some(format!("{device} {tag}")),
            },
        )
        .await
    };
    let devices = async |ui: &mut Ui, mxid: &str| {
        let listed = raw_get(ui, mxid, "/_matrix/client/v3/devices".to_owned()).await;
        listed["devices"]
            .as_array()
            .expect("the devices")
            .iter()
            .filter_map(|d| d["display_name"].as_str())
            .filter(|name| name.ends_with(&tag))
            .map(|name| name.split(' ').next().unwrap().to_owned())
            .collect::<Vec<_>>()
    };

    let first = begin(&mut ui).await;
    let mxid = sign_in(&mut ui, &first, "first")
        .await
        .expect("the first login")
        .account;

    // A second login of the account switches to the account this device
    // has: the second slot stays a blank login.
    let second = begin(&mut ui).await;
    let switched = sign_in(&mut ui, &second, "second")
        .await
        .expect("a second login of the account switches to it");
    assert!(switched.switched, "{switched:?}");
    assert_eq!(switched.account, mxid);
    assert_eq!(
        devices(&mut ui, &mxid).await,
        ["first"],
        "the second login's device is signed out again"
    );
    // The account still works on its first slot.
    ui.request::<p::RawRequest>(
        Some(&mxid),
        RawRequestParams {
            method: "GET".to_owned(),
            path: "/_matrix/client/v3/account/whoami".to_owned(),
            query: None,
            body: None,
        },
    )
    .await;

    // Logging out frees the account for the second slot, and the first slot
    // is a blank login again: the MXID names nothing until then.
    ui.request::<p::AuthLogout>(Some(&mxid), Empty {}).await;
    let gone = ui
        .try_request::<p::AuthLogout>(Some(&mxid), Empty {})
        .await
        .expect_err("the account is gone");
    assert_eq!(gone.code, ErrorCode::NotFound, "{gone:?}");
    let again = sign_in(&mut ui, &second, "again")
        .await
        .expect("the second login");
    assert_eq!(again.account, mxid);
    ui.request::<p::AuthLogout>(Some(&mxid), Empty {}).await;
    // The first slot signs in again, on stores of its own new device.
    let third = sign_in(&mut ui, &first, "third")
        .await
        .expect("a login on the first slot");
    assert_eq!(third.account, mxid);
    let session = ui
        .subscribe::<p::SessionStream>(Some(&mxid), Empty {})
        .await;
    ui.wait(session, "the room list", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    ui.request::<p::AuthLogout>(Some(&mxid), Empty {}).await;
    // Another account signs in on that slot too, on stores of its own.
    let other = &accounts[1];
    let fourth = ui
        .try_request::<p::AuthLoginPassword>(
            Some(&first),
            LoginPasswordParams {
                server: homeserver.clone(),
                user: other.user.clone(),
                password: other.password.clone(),
                device_name: Some(format!("fourth {tag}")),
            },
        )
        .await
        .expect("another account's login on the first slot");
    assert_ne!(fourth.account, mxid);
    let session = ui
        .subscribe::<p::SessionStream>(Some(&fourth.account), Empty {})
        .await;
    ui.wait(session, "the other account's room list", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    ui.request::<p::AuthLogout>(Some(&fourth.account), Empty {})
        .await;

    drop(ui);
    backend.shutdown().await;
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

/// A room's unread count and messages outlast a restart: the device keeps
/// what each room showed. It dies after the read of the room was stored by
/// the SDK but before the record of it was written, and starts again with
/// the homeserver out of reach: the room shows the 8 it showed, with its
/// mentions, at once and for as long as no sync comes in. Back online, it
/// counts again from what it holds and shows the room read.
#[tokio::test(flavor = "multi_thread")]
async fn unread_counts_outlast_a_restart_offline() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let friend_dir = data_dir("kept-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[3]).await;

    let offline = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = Proxy::start(&homeserver, {
        let offline = offline.clone();
        move |_| {
            if offline.load(std::sync::atomic::Ordering::SeqCst) {
                Verdict::Answer(
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "unreachable" }),
                )
            } else {
                Verdict::Forward
            }
        }
    })
    .await;
    let dir = data_dir("kept");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({ "name": "Kept count", "invite": [me], "preset": "private_chat" }),
            },
        )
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    // Six messages and two mentions.
    let mut last = String::new();
    for index in 0..8 {
        let mut content = json!({ "msgtype": "m.text", "body": format!("kept {index}") });
        if index >= 6 {
            content["m.mentions"] = json!({ "user_ids": [me] });
        }
        let sent = there
            .request::<p::RawRequest>(
                Some(&friend),
                RawRequestParams {
                    method: "PUT".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-kept-{index}"
                    ),
                    query: None,
                    body: Some(content),
                },
            )
            .await;
        last = sent["event_id"].as_str().unwrap().to_owned();
    }
    let kept = ui
        .wait(rooms, "the eight messages to count", |r| {
            unread_of(r, &room_id).filter(|unread| unread.0 == 8 && unread.2 == 2)
        })
        .await;
    // Long enough for the record to be written.
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;

    // Read on this device: the SDK stores the receipt, and the writer is
    // held right before the record of the room read.
    let held = dirac_core::test_hooks::hold_unread_record(
        &matrix_sdk::ruma::RoomId::parse(&room_id).unwrap(),
    );
    let _: Value = ui
        .request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: "POST".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/read_markers"),
                query: None,
                body: Some(json!({ "m.fully_read": last, "m.read": last })),
            },
        )
        .await;
    ui.wait(rooms, "the room to be read", |r| {
        (unread_of(r, &room_id)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    tokio::time::timeout(PATIENCE, held.reached)
        .await
        .expect("the writer reaches the record")
        .expect("the hold is there");
    // The device ends there; the writer never goes on.
    let never = held.go_on;
    drop(ui);
    tokio::time::timeout(PATIENCE, backend.shutdown())
        .await
        .expect("the backend shuts down");
    drop(backend);

    offline.store(true, std::sync::atomic::Ordering::SeqCst);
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
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the kept count after the restart", |r| {
        (unread_of(r, &room_id)? == kept).then_some(())
    })
    .await;
    // It stays while the homeserver is out of reach.
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
        ui.pump(left).await;
        assert_eq!(unread_of(ui.replica(rooms), &room_id), Some(kept));
    }

    offline.store(false, std::sync::atomic::Ordering::SeqCst);
    ui.wait(rooms, "the room read once back online", |r| {
        (unread_of(r, &room_id)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    drop(never);

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}

/// A room's record restored while the homeserver's syncs fail: a mention
/// the device read since and one redacted since, both stored by the SDK
/// before the device died and both in the record, are not unread on the
/// homeserver's list as the record would have them, and neither is in the
/// device's own list; the homeserver's list brings back no row with the
/// redacted text (finding 2 of the record's fix round).
#[tokio::test(flavor = "multi_thread")]
async fn a_restored_record_brings_back_no_row_read_or_redacted_since() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let friend_dir = data_dir("stale-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[3]).await;

    let syncs_down = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = Proxy::start(&homeserver, {
        let syncs_down = syncs_down.clone();
        move |seen| {
            if syncs_down.load(std::sync::atomic::Ordering::SeqCst) && seen.path.ends_with("/sync")
            {
                Verdict::Answer(
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "unreachable" }),
                )
            } else {
                Verdict::Forward
            }
        }
    })
    .await;
    let dir = data_dir("stale");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({ "name": "Stale page", "invite": [me], "preset": "private_chat" }),
            },
        )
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    let raw = async |ui: &mut Ui, account: &str, method: &str, path: String, body: Value| {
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
    };
    let mut mentions = Vec::new();
    for (index, body) in ["the read one", "the secret one"].iter().enumerate() {
        let sent = raw(
            &mut there,
            &friend,
            "PUT",
            format!(
                "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-stale-{index}"
            ),
            json!({ "msgtype": "m.text", "body": body, "m.mentions": { "user_ids": [me] } }),
        )
        .await;
        mentions.push(sent["event_id"].as_str().unwrap().to_owned());
    }
    let (read, secret) = (mentions[0].clone(), mentions[1].clone());
    let kept = ui
        .wait(rooms, "the two mentions to count", |r| {
            unread_of(r, &room_id).filter(|unread| unread.0 == 2 && unread.2 == 2)
        })
        .await;
    // Long enough for the record to be written.
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;

    // The SDK stores a receipt for the first and the redaction of the
    // second; the writer is held right before the record of it.
    let held = dirac_core::test_hooks::hold_unread_record(
        &matrix_sdk::ruma::RoomId::parse(&room_id).unwrap(),
    );
    let _: Value = raw(
        &mut ui,
        &me,
        "POST",
        format!("/_matrix/client/v3/rooms/{room_id}/receipt/m.read/{read}"),
        json!({}),
    )
    .await;
    let _: Value = raw(
        &mut there,
        &friend,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/redact/{secret}/stale-redact"),
        json!({ "reason": "no longer" }),
    )
    .await;
    ui.wait(rooms, "the room read and the mention redacted", |r| {
        (unread_of(r, &room_id)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    tokio::time::timeout(PATIENCE, held.reached)
        .await
        .expect("the writer reaches the record")
        .expect("the hold is there");
    let never = held.go_on;
    drop(ui);
    tokio::time::timeout(PATIENCE, backend.shutdown())
        .await
        .expect("the backend shuts down");
    drop(backend);

    // Started again while its syncs fail: the record stands.
    syncs_down.store(true, std::sync::atomic::Ordering::SeqCst);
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
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the kept count after the restart", |r| {
        (unread_of(r, &room_id)? == kept).then_some(())
    })
    .await;
    assert_eq!(
        ui.replica(rooms).keyed[&room_id]["unread"]["provisional"],
        true
    );
    // Rows of a page of the homeserver's list fetched before, asked again.
    let message = |event_id: &str| p::notifications::NotifiedMessage {
        room_id: room_id.clone(),
        event_id: event_id.to_owned(),
        thread_root_id: None,
    };
    let still = ui
        .request::<p::NotificationsStillUnread>(
            Some(&me),
            p::notifications::StillUnreadParams {
                messages: vec![message(&read), message(&secret)],
            },
        )
        .await;
    assert_eq!(still, vec![false, false], "read since, and redacted since");
    let local = ui
        .request::<p::NotificationsLocal>(Some(&me), Empty {})
        .await;
    assert!(
        local.iter().all(|row| row.room_id != room_id),
        "no row of the record: {local:?}"
    );
    // A page fetched now: no row with the redacted text, and the read one
    // not unread.
    match ui
        .try_request::<p::NotificationsList>(
            Some(&me),
            ListNotificationsParams {
                from: None,
                limit: 50,
                only_highlights: false,
            },
        )
        .await
    {
        Ok(page) => {
            for row in page
                .notifications
                .iter()
                .filter(|row| row.room_id == room_id)
            {
                assert_ne!(row.event["content"]["body"], "the secret one", "{row:?}");
                if row.event["event_id"] == read.as_str() {
                    assert!(row.read, "{row:?}");
                }
            }
        }
        Err(error) => assert_eq!(error.code, ErrorCode::Unsupported, "{error:?}"),
    }

    syncs_down.store(false, std::sync::atomic::Ordering::SeqCst);
    ui.wait(rooms, "the room read once syncing again", |r| {
        (unread_of(r, &room_id)? == (0, 0, 0, false)).then_some(())
    })
    .await;
    drop(never);
    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}

/// Every redaction taken out of a JSON answer, wherever it is listed.
fn without_redactions(value: &mut Value) {
    match value {
        Value::Array(items) => {
            items.retain(|item| item["type"] != "m.room.redaction");
            items.iter_mut().for_each(without_redactions);
        }
        Value::Object(map) => map.values_mut().for_each(without_redactions),
        _ => {}
    }
}

/// A mention redacted elsewhere whose redaction no sync brings (a window
/// that skips it): the homeserver's list gives the mention redacted, its
/// content stripped and without the optional mark, and from then on the
/// device shows no copy of it, in its own list or as unread on the
/// homeserver's (sequence 2.1 of the record's second fix round). The test
/// homeservers leave a redacted message out of their list (Synapse,
/// Tuwunel) or keep none (Continuwuity): the proxy lists it as a homeserver
/// that keeps it would.
#[tokio::test(flavor = "multi_thread")]
async fn a_redaction_no_sync_brought_hides_the_devices_copy() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let friend_dir = data_dir("unsynced-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[3]).await;
    let listed: Arc<std::sync::Mutex<Option<Value>>> = Arc::default();
    let proxy = Proxy::start(&homeserver, {
        let listed = listed.clone();
        move |seen| {
            if seen.path.ends_with("/sync") {
                Verdict::Edit(Box::new(|status, mut body| {
                    without_redactions(&mut body);
                    (status, body)
                }))
            } else if seen.path.ends_with("/notifications") {
                let row = listed.lock().unwrap().clone();
                Verdict::Edit(Box::new(move |status, mut body| {
                    let Some(row) = row else {
                        return (status, body);
                    };
                    if status != 200 {
                        return (200, json!({ "notifications": [row] }));
                    }
                    let id = &row["event"]["event_id"];
                    let rows = body["notifications"].as_array_mut().unwrap();
                    rows.retain(|item| &item["event"]["event_id"] != id);
                    rows.insert(0, row);
                    (status, body)
                }))
            } else {
                Verdict::Forward
            }
        }
    })
    .await;
    let dir = data_dir("unsynced");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[2]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({ "name": "Unsynced", "invite": [me], "preset": "private_chat" }),
            },
        )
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    let raw = async |ui: &mut Ui, account: &str, method: &str, path: String, body: Value| {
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
    };
    let sent = raw(
        &mut there,
        &friend,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-unsynced-0"),
        json!({ "msgtype": "m.text", "body": "the secret one", "m.mentions": { "user_ids": [me] } }),
    )
    .await;
    let secret = sent["event_id"].as_str().unwrap().to_owned();
    ui.wait(rooms, "the mention to count", |r| {
        unread_of(r, &room_id).filter(|unread| unread.2 == 1)
    })
    .await;
    let local = ui
        .request::<p::NotificationsLocal>(Some(&me), Empty {})
        .await;
    assert!(
        local
            .iter()
            .any(|row| row.event["event_id"] == secret.as_str())
    );
    let _: Value = raw(
        &mut there,
        &friend,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/redact/{secret}/unsynced-redact"),
        json!({ "reason": "no longer" }),
    )
    .await;
    // Something after it, so that a sync comes; its redaction is left out.
    let _: Value = raw(
        &mut there,
        &friend,
        "PUT",
        format!("/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-unsynced-1"),
        json!({ "msgtype": "m.text", "body": "and then" }),
    )
    .await;
    ui.wait(rooms, "the next message", |r| {
        unread_of(r, &room_id).filter(|unread| unread.0 == 2)
    })
    .await;
    // The device still holds the mention as it was.
    let local = ui
        .request::<p::NotificationsLocal>(Some(&me), Empty {})
        .await;
    assert!(
        local
            .iter()
            .any(|row| row.event["event_id"] == secret.as_str())
    );
    *listed.lock().unwrap() = Some(json!({
        "room_id": room_id,
        "read": false,
        "ts": 1,
        "actions": ["notify", { "set_tweak": "highlight" }],
        "event": {
            "type": "m.room.message", "event_id": secret, "sender": friend,
            "origin_server_ts": 1, "room_id": room_id, "content": {},
        },
    }));
    let page = ui
        .try_request::<p::NotificationsList>(
            Some(&me),
            ListNotificationsParams {
                from: None,
                limit: 50,
                only_highlights: false,
            },
        )
        .await;
    let page = page.expect("the list");
    let rows: Vec<_> = page
        .notifications
        .iter()
        .filter(|row| row.event["event_id"] == secret.as_str())
        .collect();
    assert!(!rows.is_empty(), "the redacted mention listed: {page:?}");
    for row in &rows {
        assert!(row.read, "{row:?}");
        assert_ne!(row.event["content"]["body"], "the secret one", "{row:?}");
    }
    let local = ui
        .request::<p::NotificationsLocal>(Some(&me), Empty {})
        .await;
    assert!(
        local
            .iter()
            .all(|row| row.event["event_id"] != secret.as_str()),
        "the device's copy after the list gave it redacted: {local:?}"
    );
    let still = ui
        .request::<p::NotificationsStillUnread>(
            Some(&me),
            p::notifications::StillUnreadParams {
                messages: vec![p::notifications::NotifiedMessage {
                    room_id: room_id.clone(),
                    event_id: secret.clone(),
                    thread_root_id: None,
                }],
            },
        )
        .await;
    // The room's count may still have it where the homeserver's own count
    // stands for what is not held (Continuwuity's does not drop a redacted
    // mention), as v1.9.3 showed it: a count, never its text.
    assert_eq!(still, vec![false]);
    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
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
                    show_hidden: false,
                    content: json!({ "msgtype": "m.text", "body": body }),
                    event_type: None,
                    reply_to: None,
                    txn_id: None,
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
                        "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-unread-{sent}"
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
            special: None,
            suppress_at_room: false,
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
        main_only: false,
        keep_marked_unread: false,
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
                                "/_matrix/client/v3/rooms/{plain}/send/m.room.message/test-raw-burst-{sender}-{index}"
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
    // Read that early, the history can also lack a message the homeserver
    // takes in a moment later, and counts: then all of them count.
    let mut settled = vec![AWAY + visible];
    if visible < BURST {
        settled.push(AWAY + BURST);
    }
    let mut seen = Vec::new();
    let mut follow = |ui: &mut Ui, wanted: &[u64]| {
        let r = ui.replica(rooms);
        let now = unread_of(r, &plain).map(|(m, n, h, _)| (m, n, h));
        let server = r
            .keyed
            .get(&plain)
            .and_then(|room| room["unread"]["server"]["notifications"].as_u64());
        if let (Some(now), Some(server)) = (now, server)
            && seen.last() != Some(&(now, server))
        {
            seen.push((now, server));
        }
        wanted
            .iter()
            .copied()
            .find(|&wanted| now == Some((wanted, wanted, wanted)))
    };
    let patience = std::time::Duration::from_secs(30);
    let hurried = tokio::time::timeout(
        patience,
        ui.until("the hurried messages to count", |ui| follow(ui, &settled)),
    )
    .await;
    // One more, after things have settled: the SDK counts it on top of what
    // it holds, which must be everything back to the receipt.
    let last = match hurried {
        Ok(counted) => {
            say(&mut there, &plain, text("one more")).await;
            tokio::time::timeout(
                patience,
                ui.until("the last message to count", |ui| follow(ui, &[counted + 1])),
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
    // The homeserver's count can include messages it delivers only with the
    // next sync: shown while the room catches up, it must not be taken back
    // once the room has been counted with its history in.
    assert!(
        seen.windows(2).all(|pair| {
            let ((before, _), (after, _)) = (pair[0], pair[1]);
            before.0 <= after.0 && before.1 <= after.1 && before.2 <= after.2
        }),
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
            show_hidden: false,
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

#[tokio::test(flavor = "multi_thread")]
async fn messages_that_name_the_user_follow_the_device_settings() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let dir = data_dir("matching");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let writer = login(&mut ui, &homeserver, &accounts[0]).await;
    let me = login(&mut ui, &homeserver, &accounts[1]).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&writer),
            CreateRoomParams {
                request: json!({ "name": "Lantern room", "invite": [me.as_str()] }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let writer_rooms = ui.subscribe::<p::Rooms>(Some(&writer), Empty {}).await;
    ui.wait(writer_rooms, "the reader in the room", |r| {
        (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
    })
    .await;

    // A keyword, and the user's names turned off: the test accounts' display
    // names can be their usernames.
    let mut rules = p::notifications::UnreadRules {
        keywords: vec!["Lantern oil".to_owned()],
        ..Default::default()
    };
    rules.specials.display_name = p::notifications::SpecialLevel::Disable;
    rules.specials.username = p::notifications::SpecialLevel::Disable;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the first sync", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let notifications = ui
        .subscribe::<p::Notifications>(Some(&me), p::notifications::NotificationsParams::default())
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;

    let say = async |ui: &mut Ui, content: Value| -> String {
        let txn = dirac_core::util::random_id();
        let event = ui
            .request::<p::RawRequest>(
                Some(&writer),
                RawRequestParams {
                    method: "PUT".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-{txn}"
                    ),
                    query: None,
                    body: Some(content),
                },
            )
            .await;
        event["event_id"].as_str().unwrap().to_owned()
    };
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
    let matched_on_timeline = |r: &support::Replica, event_id: &str| -> Option<Value> {
        r.list
            .iter()
            .find(|item| item["eventId"] == event_id)
            .map(|item| item["matched"].clone())
    };
    let announced = std::cell::RefCell::new(Vec::<Value>::new());
    let heard = |r: &support::Replica, event_id: &str| -> Option<Value> {
        let value = &r.value;
        let mut announced = announced.borrow_mut();
        if value.is_object() && !announced.contains(value) {
            announced.push(value.clone());
        }
        announced.iter().find(|n| n["eventId"] == event_id).cloned()
    };

    // A keyword, written in other letters, pings in a room that only shows
    // ordinary messages as unread: it is counted, notifies without a sound,
    // and the timeline says why.
    let keyword = say(&mut ui, text("who has the lantern OIL?")).await;
    let notification = ui
        .wait(notifications, "the keyword's notification", |r| {
            heard(r, &keyword)
        })
        .await;
    assert_eq!(notification["sound"], false);
    assert_eq!(notification["highlight"], true);
    assert_eq!(
        notification["matched"],
        json!({ "kinds": ["keyword"], "keywords": ["Lantern oil"] })
    );
    ui.wait(rooms, "the keyword to count", |r| {
        (unread_of(r, &room_id)? == (1, 1, 1, false)).then_some(())
    })
    .await;

    // The user's name, with names turned off, is only a message: nothing
    // rings, and the timeline does not mark it.
    let localpart = me.trim_start_matches('@').split(':').next().unwrap();
    let named = say(&mut ui, text(&format!("ask {localpart} about it"))).await;
    // A keyword only as part of a word is not one.
    let partial = say(&mut ui, text("lantern oils are sold out")).await;
    ui.wait(rooms, "the other messages to be unread", |r| {
        (unread_of(r, &room_id)? == (3, 1, 1, false)).then_some(())
    })
    .await;

    // A mention rings.
    let mention = say(
        &mut ui,
        json!({
            "msgtype": "m.text",
            "body": "over to you",
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    let notification = ui
        .wait(notifications, "the mention's notification", |r| {
            heard(r, &mention)
        })
        .await;
    assert_eq!(notification["sound"], true);
    assert_eq!(notification["matched"]["kinds"], json!(["userMention"]));
    ui.wait(rooms, "the mention to count", |r| {
        (unread_of(r, &room_id)? == (4, 2, 2, false)).then_some(())
    })
    .await;
    let heard_ids: Vec<Value> = announced
        .borrow()
        .iter()
        .map(|n| n["eventId"].clone())
        .collect();
    assert!(
        !heard_ids.contains(&json!(named)) && !heard_ids.contains(&json!(partial)),
        "only the keyword and the mention notify: {heard_ids:?}"
    );

    let marks = ui
        .wait(timeline, "the marks on the timeline", |r| {
            let marks = [&keyword, &named, &partial, &mention].map(|id| matched_on_timeline(r, id));
            marks.iter().all(Option::is_some).then_some(marks)
        })
        .await;
    assert_eq!(
        marks[0],
        Some(json!({ "kinds": ["keyword"], "keywords": ["Lantern oil"] }))
    );
    assert_eq!(marks[1], Some(Value::Null));
    assert_eq!(marks[2], Some(Value::Null));
    assert_eq!(
        marks[3],
        Some(json!({ "kinds": ["userMention"], "keywords": [] }))
    );

    // New rules mark the open timeline again where a mark changes.
    let mut rules = p::notifications::UnreadRules {
        keywords: vec!["Lantern oil".to_owned(), "sold out".to_owned()],
        ..Default::default()
    };
    rules.specials.display_name = p::notifications::SpecialLevel::Disable;
    rules.specials.username = p::notifications::SpecialLevel::Disable;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;
    let again = ui
        .wait(timeline, "the new keyword on the timeline", |r| {
            let marks = [&keyword, &named, &partial, &mention].map(|id| matched_on_timeline(r, id));
            (marks[2] != Some(Value::Null)).then_some(marks)
        })
        .await;
    assert_eq!(
        again[2],
        Some(json!({ "kinds": ["keyword"], "keywords": ["sold out"] }))
    );
    assert_eq!(
        [&again[0], &again[1], &again[3]],
        [&marks[0], &marks[1], &marks[3]]
    );
}

/// Sends an event from another account's device through the homeserver's
/// own API; gives its event ID.
async fn put_event(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    event_type: &str,
    txn: &str,
    content: Value,
) -> String {
    let event = ui
        .request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/send/{event_type}/test-raw-{txn}"
                ),
                query: None,
                body: Some(content),
            },
        )
        .await;
    event["event_id"].as_str().expect("sent").to_owned()
}

/// Two accounts on two devices in a new room: the friend's, which creates
/// it, and the account's, which joins it.
async fn friend_and_me(
    name: &str,
    homeserver: &str,
    accounts: &[TestAccount],
) -> (
    Backend,
    Ui,
    String,
    Backend,
    Ui,
    String,
    u32,
    String,
    std::path::PathBuf,
) {
    let friend_backend = start(&data_dir(&format!("{name}-friend"))).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, homeserver, &accounts[13]).await;
    let dir = data_dir(name);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, homeserver, &accounts[12]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({ "name": name, "invite": [me], "preset": "private_chat" }),
            },
        )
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    (
        friend_backend,
        there,
        friend,
        backend,
        ui,
        me,
        rooms,
        room_id,
        dir,
    )
}

// The Inbox's Mark as Read for a room marks its own timeline read, as
// v1.9.3 did: a reaction to a newer thread reply is the thread's, so the
// markers stay in the room's own timeline and the reply stays unread. And
// it leaves a manual unread mark set elsewhere as it is, which the room's
// own Mark as Read clears.
#[tokio::test(flavor = "multi_thread")]
async fn the_inbox_marks_the_room_read_in_its_own_timeline_and_keeps_the_mark() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 14, "this test needs fourteen accounts");
    let (friend_backend, mut there, friend, backend, mut ui, me, rooms, room_id, _dir) =
        friend_and_me("inbox-read", &homeserver, &accounts).await;
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
    let root = put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "r1",
        text("root"),
    )
    .await;
    let later = put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "r2",
        text("later, in the room"),
    )
    .await;
    let reply = put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "r3",
        json!({
            "msgtype": "m.text",
            "body": "in the thread",
            "m.mentions": { "user_ids": [me] },
            "m.relates_to": {
                "rel_type": "m.thread",
                "event_id": root,
                "is_falling_back": true,
                "m.in_reply_to": { "event_id": root },
            },
        }),
    )
    .await;
    let reaction = put_event(
        &mut there,
        &friend,
        &room_id,
        "m.reaction",
        "r4",
        json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": reply, "key": "👍" } }),
    )
    .await;
    // Marked unread on another device; it reaches this one after the
    // reaction did.
    let mark_path =
        format!("/_matrix/client/v3/user/{me}/rooms/{room_id}/account_data/m.marked_unread");
    ui.request::<p::RawRequest>(
        Some(&me),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: mark_path.clone(),
            query: None,
            body: Some(json!({ "unread": true })),
        },
    )
    .await;
    // The thread reply counted and the mark arrived: the device holds the
    // messages, and the reaction, which came before the mark, a moment
    // after.
    ui.wait(rooms, "the reply and the mark to arrive", |r| {
        let unread = &r.keyed.get(&room_id)?["unread"];
        (unread["markedUnread"] == true && unread["mentions"].as_u64()? >= 1).then_some(())
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let read = |main_only: bool, keep_marked_unread: bool| MarkRoomReadParams {
        room_id: room_id.clone(),
        private: false,
        main_only,
        keep_marked_unread,
    };
    ui.request::<p::RoomMarkRead>(Some(&me), read(true, true))
        .await;
    let fully_read_path =
        format!("/_matrix/client/v3/user/{me}/rooms/{room_id}/account_data/m.fully_read");
    let marker = raw_get(&mut ui, &me, fully_read_path.clone()).await;
    assert_eq!(
        marker["event_id"].as_str(),
        Some(later.as_str()),
        "the marker is on the room's own latest event, not on {reaction} or {reply}: {marker}"
    );
    assert_eq!(
        raw_get(&mut ui, &me, mark_path.clone()).await["unread"],
        true,
        "the manual mark stays"
    );
    // The thread reply is still unread, and so the room is.
    ui.wait(rooms, "the thread reply still unread", |r| {
        let unread = &r.keyed.get(&room_id)?["unread"];
        (unread["markedUnread"] == true && unread["activity"] == true).then_some(())
    })
    .await;

    // Everything read, the mark kept: the room shows unread for the mark
    // alone, and holds nothing unread.
    ui.request::<p::RoomMarkRead>(Some(&me), read(false, true))
        .await;
    let marker = raw_get(&mut ui, &me, fully_read_path.clone()).await;
    assert_eq!(
        marker["event_id"].as_str(),
        Some(reaction.as_str()),
        "{marker}"
    );
    ui.wait(rooms, "only the mark left", |r| {
        let unread = &r.keyed.get(&room_id)?["unread"];
        (unread["markedUnread"] == true && unread["dot"] == true && unread["activity"] == false)
            .then_some(())
    })
    .await;

    // The room's own Mark as Read clears it.
    ui.request::<p::RoomMarkRead>(Some(&me), read(false, false))
        .await;
    assert_eq!(
        raw_get(&mut ui, &me, mark_path).await["unread"],
        false,
        "the room's own Mark as Read clears the mark"
    );
    ui.wait(rooms, "the room read", |r| {
        let unread = &r.keyed.get(&room_id)?["unread"];
        (unread["markedUnread"] == false && unread["dot"] == false).then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
}

// A quoted message looked up fresh reads as the homeserver has it now: an
// edit and a deletion made while this device was off, beyond what its sync
// brings back, apply, though the copies this device holds predate them.
#[tokio::test(flavor = "multi_thread")]
async fn a_fresh_lookup_reads_the_message_as_it_is_now() {
    // More than a sync brings back, and more than a recent room is paged
    // back by itself after a gap.
    const AWAY: u64 = 150;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 14, "this test needs fourteen accounts");
    let (friend_backend, mut there, friend, backend, mut ui, me, _rooms, room_id, dir) =
        friend_and_me("fresh-item", &homeserver, &accounts).await;
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
    let quoted = put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "f1",
        text("as first written"),
    )
    .await;
    let deleted = put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "f2",
        text("soon deleted"),
    )
    .await;
    // This device holds both.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    ui.wait(timeline, "both messages", |r| {
        let bodies: Vec<&str> = messages(&r.list)
            .into_iter()
            .map(|(_, body)| body)
            .collect();
        (bodies.contains(&"as first written") && bodies.contains(&"soon deleted")).then_some(())
    })
    .await;
    ui.unsubscribe(timeline);
    drop(ui);
    backend.shutdown().await;
    drop(backend);

    put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "f3",
        json!({
            "msgtype": "m.text",
            "body": "* as now written",
            "m.new_content": { "msgtype": "m.text", "body": "as now written" },
            "m.relates_to": { "rel_type": "m.replace", "event_id": quoted },
        }),
    )
    .await;
    there
        .request::<p::RawRequest>(
            Some(&friend),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/redact/{deleted}/f4"),
                query: None,
                body: Some(json!({})),
            },
        )
        .await;
    for index in 0..AWAY {
        put_event(
            &mut there,
            &friend,
            &room_id,
            "m.room.message",
            &format!("away{index}"),
            text(&format!("while away {index}")),
        )
        .await;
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
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let last = format!("while away {}", AWAY - 1);
    ui.wait(rooms, "the newest message", |r| {
        let room = r.keyed.get(&room_id)?;
        room.to_string().contains(&last).then_some(())
    })
    .await;
    let item_of = |event_id: &str, fresh: bool| p::timeline::EventParams {
        room_id: room_id.clone(),
        event_id: event_id.to_owned(),
        fresh,
    };
    let body_of = |item: &p::timeline::EventItem| match &item.body {
        p::timeline::EventBody::Message { content, .. } => {
            content["body"].as_str().unwrap_or_default().to_owned()
        }
        p::timeline::EventBody::Redacted { .. } => "(deleted)".to_owned(),
        other => format!("{other:?}"),
    };
    // What this device holds predates both: the case the fresh lookup is for.
    let held = ui
        .request::<p::EventItemGet>(Some(&me), item_of(&quoted, false))
        .await;
    assert_eq!(body_of(&held), "as first written", "the held copy is stale");
    let held = ui
        .request::<p::EventItemGet>(Some(&me), item_of(&deleted, false))
        .await;
    assert_eq!(body_of(&held), "soon deleted", "the held copy is stale");

    let fresh = ui
        .request::<p::EventItemGet>(Some(&me), item_of(&quoted, true))
        .await;
    assert_eq!(body_of(&fresh), "as now written");
    assert!(fresh.edited);
    let fresh = ui
        .request::<p::EventItemGet>(Some(&me), item_of(&deleted, true))
        .await;
    assert_eq!(body_of(&fresh), "(deleted)");

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_is_muted_with_the_standard_push_rule() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let dir = data_dir("mute");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[1]).await;
    let create = |name: &str| CreateRoomParams {
        request: json!({ "name": name }),
    };
    let quiet = ui
        .request::<p::RoomCreate>(Some(&me), create("Quiet room"))
        .await
        .room_id;
    let other = ui
        .request::<p::RoomCreate>(Some(&me), create("Ruled room"))
        .await
        .room_id;
    let rules = ui
        .subscribe::<p::AccountData>(
            Some(&me),
            AccountDataParams {
                event_type: "m.push_rules".to_owned(),
                room_id: None,
                after_sync: Some(true),
            },
        )
        .await;
    let rule_of = |r: &support::Replica, room_id: &str| -> Option<Value> {
        r.value["global"]["override"]
            .as_array()?
            .iter()
            .find(|rule| rule["rule_id"] == room_id)
            .cloned()
    };
    let mute = |room_id: &str, muted: bool| p::notifications::MuteRoomParams {
        room_id: room_id.to_owned(),
        muted,
    };

    // The mute is the rule every client reads: named after the room,
    // matching it, doing nothing.
    ui.request::<p::NotificationsMuteRoom>(Some(&me), mute(&quiet, true))
        .await;
    let rule = ui
        .wait(rules, "the mute rule", |r| rule_of(r, &quiet))
        .await;
    assert_eq!(rule["actions"], json!([]));
    assert_eq!(
        rule["conditions"],
        json!([{ "kind": "event_match", "key": "room_id", "pattern": quiet }])
    );

    // A rule of a room's name that does something is someone's own: an
    // unmute leaves it.
    ui.request::<p::RawRequest>(
        Some(&me),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!("/_matrix/client/v3/pushrules/global/override/{other}"),
            query: None,
            body: Some(json!({
                "actions": ["notify"],
                "conditions": [{ "kind": "event_match", "key": "room_id", "pattern": other }],
            })),
        },
    )
    .await;
    ui.wait(rules, "the room's own rule", |r| {
        rule_of(r, &other).map(|_| ())
    })
    .await;
    ui.request::<p::NotificationsMuteRoom>(Some(&me), mute(&other, false))
        .await;
    ui.request::<p::NotificationsMuteRoom>(Some(&me), mute(&quiet, false))
        .await;
    ui.wait(rules, "the mute to be gone", |r| {
        rule_of(r, &quiet).is_none().then_some(())
    })
    .await;
    assert_eq!(
        rule_of(ui.replica(rules), &other).map(|rule| rule["actions"].clone()),
        Some(json!(["notify"]))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_homeserver_features_follow_its_versions() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("features");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[1]).await;
    let features = ui
        .request::<p::HomeserverFeaturesOf>(Some(&me), Empty {})
        .await;
    let versions = ui
        .request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/versions".to_owned(),
                query: None,
                body: None,
            },
        )
        .await;
    // Room reports came with Matrix 1.13, after MSC4151.
    let listed = |version: &str| {
        versions["versions"]
            .as_array()
            .is_some_and(|all| all.iter().any(|v| v == version))
    };
    let stable = ["v1.13", "v1.14", "v1.15", "v1.16", "v1.17", "v1.18"]
        .iter()
        .any(|version| listed(version));
    let proposed = versions["unstable_features"]["org.matrix.msc4151"] == true;
    let report_room = stable || proposed;
    eprintln!(
        "room reports: {report_room}; versions {}",
        versions["versions"]
    );
    assert_eq!(features.report_room, report_room, "{versions}");
    assert_eq!(
        features.report_room_unstable,
        !stable && proposed,
        "{versions}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_announces_only_what_comes_after_it() {
    const AWAY: usize = 5;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    // The writer stays up while the reader's device is off.
    let writer_dir = data_dir("restart-writer");
    let writer_backend = start(&writer_dir).await;
    let mut there = Ui::connect(&writer_backend);
    let writer = login(&mut there, &homeserver, &accounts[0]).await;

    let dir = data_dir("restart-reader");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[1]).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&writer),
            CreateRoomParams {
                request: json!({ "name": "Night shift", "invite": [me.as_str()] }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let writer_rooms = there.subscribe::<p::Rooms>(Some(&writer), Empty {}).await;
    there
        .wait(writer_rooms, "the reader in the room", |r| {
            (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
        })
        .await;
    // Every message in the room notifies.
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.room = p::notifications::MessageLevel::NotifySilent;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;

    let say = async |there: &mut Ui, body: String| -> String {
        let txn = dirac_core::util::random_id();
        let event = there
            .request::<p::RawRequest>(
                Some(&writer),
                RawRequestParams {
                    method: "PUT".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-{txn}"
                    ),
                    query: None,
                    body: Some(json!({ "msgtype": "m.text", "body": body })),
                },
            )
            .await;
        event["event_id"].as_str().unwrap().to_owned()
    };
    let announced = std::cell::RefCell::new(Vec::<Value>::new());
    let heard = |r: &support::Replica, event_id: &str| -> Option<()> {
        let value = &r.value;
        let mut announced = announced.borrow_mut();
        if value["roomId"] == room_id.as_str() && !announced.contains(value) {
            announced.push(value.clone());
        }
        announced
            .iter()
            .any(|n| n["eventId"] == event_id)
            .then_some(())
    };

    // While the device is up, a message is announced.
    let notifications = ui
        .subscribe::<p::Notifications>(Some(&me), p::notifications::NotificationsParams::default())
        .await;
    let before = say(&mut there, "before the night".to_owned()).await;
    ui.wait(notifications, "the message while up", |r| heard(r, &before))
        .await;

    // What comes while it is off is counted after a restart, and not
    // announced: the first sync brings it all at once.
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    for index in 0..AWAY {
        say(&mut there, format!("while away {index}")).await;
    }
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let notifications = ui
        .subscribe::<p::Notifications>(Some(&me), p::notifications::NotificationsParams::default())
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "what came while away to be counted", |r| {
        // The message from before the restart is unread too.
        (unread_of(r, &room_id)?.0 > AWAY as u64).then_some(())
    })
    .await;
    // Opening the room subscribes it with a longer timeline, and Synapse
    // then sends its latest events over: they are no news either.
    ui.request::<p::RoomWarm>(
        Some(&me),
        WarmParams {
            room_id: room_id.clone(),
            show_hidden: false,
        },
    )
    .await;
    let after = say(&mut there, "after the night".to_owned()).await;
    ui.wait(notifications, "the message after the restart", |r| {
        heard(r, &after)
    })
    .await;
    let bodies: Vec<Value> = announced
        .borrow()
        .iter()
        .map(|n| n["content"]["body"].clone())
        .collect();
    assert_eq!(
        bodies,
        vec![json!("before the night"), json!("after the night")],
        "only what came while the device was up is announced"
    );
}

/// What comes while the connection is down is counted once it is back,
/// and not announced: the first sync after the failed ones brings it all at
/// once, as v1.9.3 had it. What comes after that is announced (finding 9 of
/// the record's fix round).
#[tokio::test(flavor = "multi_thread")]
async fn a_reconnect_announces_nothing_of_what_came_while_down() {
    const AWAY: usize = 3;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let writer_dir = data_dir("reconnect-writer");
    let writer_backend = start(&writer_dir).await;
    let mut there = Ui::connect(&writer_backend);
    let writer = login(&mut there, &homeserver, &accounts[0]).await;

    let down = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = Proxy::start(&homeserver, {
        let down = down.clone();
        move |_| {
            if down.load(std::sync::atomic::Ordering::SeqCst) {
                Verdict::Answer(
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "unreachable" }),
                )
            } else {
                Verdict::Forward
            }
        }
    })
    .await;
    let dir = data_dir("reconnect-reader");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[1]).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&writer),
            CreateRoomParams {
                request: json!({ "name": "Flaky line", "invite": [me.as_str()] }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let writer_rooms = there.subscribe::<p::Rooms>(Some(&writer), Empty {}).await;
    there
        .wait(writer_rooms, "the reader in the room", |r| {
            (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
        })
        .await;
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.room = p::notifications::MessageLevel::NotifySilent;
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;

    let say = async |there: &mut Ui, body: String| -> String {
        let txn = dirac_core::util::random_id();
        let event = there
            .request::<p::RawRequest>(
                Some(&writer),
                RawRequestParams {
                    method: "PUT".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-{txn}"
                    ),
                    query: None,
                    body: Some(json!({ "msgtype": "m.text", "body": body })),
                },
            )
            .await;
        event["event_id"].as_str().unwrap().to_owned()
    };
    let announced = std::cell::RefCell::new(Vec::<Value>::new());
    let heard = |r: &support::Replica, event_id: &str| -> Option<()> {
        let value = &r.value;
        let mut announced = announced.borrow_mut();
        if value["roomId"] == room_id.as_str() && !announced.contains(value) {
            announced.push(value.clone());
        }
        announced
            .iter()
            .any(|n| n["eventId"] == event_id)
            .then_some(())
    };
    let notifications = ui
        .subscribe::<p::Notifications>(Some(&me), p::notifications::NotificationsParams::default())
        .await;
    let before = say(&mut there, "before the outage".to_owned()).await;
    ui.wait(notifications, "the message while connected", |r| {
        heard(r, &before)
    })
    .await;

    // The connection goes down until the sync has failed, and messages come
    // meanwhile.
    down.store(true, std::sync::atomic::Ordering::SeqCst);
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui.wait(session, "the sync to lose the homeserver", |r| {
        matches!(r.value["sync"].as_str(), Some("error" | "offline")).then_some(())
    })
    .await;
    for index in 0..AWAY {
        say(&mut there, format!("during the outage {index}")).await;
    }
    down.store(false, std::sync::atomic::Ordering::SeqCst);
    ui.wait(rooms, "what came meanwhile to be counted", |r| {
        (unread_of(r, &room_id)?.0 > AWAY as u64).then_some(())
    })
    .await;
    let after = say(&mut there, "after the outage".to_owned()).await;
    ui.wait(notifications, "the message after the outage", |r| {
        heard(r, &after)
    })
    .await;
    let bodies: Vec<Value> = announced
        .borrow()
        .iter()
        .map(|n| n["content"]["body"].clone())
        .collect();
    assert_eq!(
        bodies,
        vec![json!("before the outage"), json!("after the outage")],
        "nothing that came while the connection was down is announced"
    );
    drop(ui);
    backend.shutdown().await;
    drop(there);
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
}

/// Runs a command whose homeserver asks who is there, answering with these
/// passwords in turn and giving up once they run out. Returns the result or
/// the error, each with every question asked.
async fn answer_passwords<C: p::Command>(
    ui: &mut Ui,
    account: &str,
    params: C::Params,
    passwords: &[&str],
) -> Result<(C::Result, Vec<Value>), (p::BackendError, Vec<Value>)> {
    let mut asked = Vec::new();
    let mut left = passwords.iter();
    let result = ui
        .try_request_answering::<C>(Some(account), params, |kind, data| {
            assert_eq!(kind, p::AskKind::Uia);
            asked.push(data.clone());
            left.next().map_or(
                Value::Null,
                |password| json!({ "stage": "m.login.password", "password": password }),
            )
        })
        .await;
    match result {
        Ok(result) => Ok((result, asked)),
        Err(error) => Err((error, asked)),
    }
}

/// The homeserver asked once, offering the password, with no complaint.
fn assert_password_asked(asked: &[Value]) {
    assert_eq!(asked.len(), 1, "{asked:?}");
    let offers_password = asked[0]["flows"]
        .as_array()
        .expect("the flows")
        .iter()
        .any(|flow| {
            flow.as_array()
                .unwrap()
                .iter()
                .any(|s| s == "m.login.password")
        });
    assert!(offers_password, "{asked:?}");
    assert!(asked[0]["error"].is_null(), "{asked:?}");
}

/// The homeserver asked again after a wrong password, saying what was wrong.
fn assert_password_asked_again(asked: &[Value]) {
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert!(asked[0]["error"].is_null(), "{asked:?}");
    assert!(asked[1]["error"]["errcode"].is_string(), "{asked:?}");
}

/// A GET of the client-server API, as the homeserver answers it.
async fn raw_get(ui: &mut Ui, account: &str, path: String) -> Value {
    ui.try_request::<p::RawRequest>(
        Some(account),
        RawRequestParams {
            method: "GET".to_owned(),
            path,
            query: None,
            body: None,
        },
    )
    .await
    .unwrap_or_else(|error| json!({ "error": error.message }))
}

/// What a reset replaces besides the identity: the key backup and the
/// default key of the secret storage (recovery), if the account has them.
async fn backup_and_recovery(ui: &mut Ui, account: &str) -> (Value, Value) {
    let backup = raw_get(
        ui,
        account,
        "/_matrix/client/v3/room_keys/version".to_owned(),
    )
    .await;
    let default_key = raw_get(
        ui,
        account,
        format!("/_matrix/client/v3/user/{account}/account_data/m.secret_storage.default_key"),
    )
    .await;
    (backup["version"].clone(), default_key)
}

/// The account's own master key, as the homeserver has it.
async fn master_key(ui: &mut Ui, account: &str) -> Value {
    let keys = ui
        .request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "POST".to_owned(),
                path: "/_matrix/client/v3/keys/query".to_owned(),
                query: None,
                body: Some(json!({ "device_keys": { account: [] } })),
            },
        )
        .await;
    keys["master_keys"][account]["keys"].clone()
}

/// Keeps the new recovery key a command returned, as "I Have Saved It" does:
/// one that waits beside the key in use comes with a `change`.
async fn keep_key(ui: &mut Ui, account: &str, key: &p::crypto::RecoveryKey) {
    if let Some(change) = &key.change {
        // Kept twice, as after an answer that was lost: the second finds the
        // key in place.
        for _ in 0..2 {
            ui.request::<p::CryptoKeepRecoveryKey>(
                Some(account),
                KeyChangeParams {
                    change: change.clone(),
                },
            )
            .await;
        }
    }
}

/// Room keys go from one device to another in a key export, and a device
/// that has lost every way to verify itself gives the account a new
/// identity, recovery included.
///
/// No other test uses the account: a device of it that started elsewhere
/// would make a key backup of its own, which recovery refuses to replace.
#[tokio::test(flavor = "multi_thread")]
async fn room_keys_travel_in_an_export_and_the_identity_is_reset() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 8, "this test needs eight accounts");
    let account = &accounts[7];
    const PASSPHRASE: &str = "copper kettle on the porch";

    // One device writes in an encrypted room and exports its keys: into the
    // reply as the web does, and into a file the host reserved, as the apps
    // do before they save it where the user picks.
    let first_dir = data_dir("export-first");
    let first_host = Arc::new(DirHost::new(&first_dir, "Dirac test"));
    let first_backend = Backend::start(first_host.clone())
        .await
        .expect("backend starts");
    let mut first = Ui::connect(&first_backend);
    let heidi = login(&mut first, &homeserver, account).await;
    let room_id = diary(&mut first, &heidi).await;

    let no_passphrase = first
        .try_request::<p::CryptoExportKeys>(
            Some(&heidi),
            ExportKeysParams {
                passphrase: String::new(),
                into: None,
            },
        )
        .await
        .expect_err("an export without a passphrase is refused");
    assert_eq!(no_passphrase.code, ErrorCode::BadRequest);
    const HEADER: &str = "-----BEGIN MEGOLM SESSION DATA-----";
    let exported = first
        .request::<p::CryptoExportKeys>(
            Some(&heidi),
            ExportKeysParams {
                passphrase: PASSPHRASE.to_owned(),
                into: None,
            },
        )
        .await
        .data
        .expect("the export in the reply");
    assert!(exported.starts_with(HEADER), "{exported}");
    let into = |id: &str| ExportKeysParams {
        passphrase: PASSPHRASE.to_owned(),
        into: Some(FileRef { id: id.to_owned() }),
    };
    let unreserved = first
        .try_request::<p::CryptoExportKeys>(Some(&heidi), into("export"))
        .await
        .expect_err("an export into a file nobody reserved is refused");
    assert_eq!(unreserved.code, ErrorCode::NotFound, "{unreserved:?}");
    first_host.reserve_file("export");
    let left = first
        .request::<p::CryptoExportKeys>(Some(&heidi), into("export"))
        .await;
    assert!(left.data.is_none(), "the export never reaches the UI");
    let saved_export = dirac_core::host::Host::take_file(first_host.as_ref(), "export")
        .await
        .expect("the export in the reserved file");
    let saved_export = String::from_utf8(saved_export).expect("an export is text");
    assert!(saved_export.starts_with(HEADER), "{saved_export}");

    // The first device sets recovery up: a key backup and the secret storage
    // that holds the identity's keys.
    let old_recovery_key = first
        .request::<p::CryptoEnableRecovery>(Some(&heidi), EnableRecoveryParams { passphrase: None })
        .await
        .recovery_key;
    let first_session = first
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    let settled = |r: &support::Replica| {
        (r.value["recovery"] == "enabled" && r.value["verified"] == true).then_some(())
    };
    first
        .wait(first_session, "recovery on the first device", settled)
        .await;
    let old_master = master_key(&mut first, &heidi).await;
    assert!(old_master.is_object(), "{old_master}");
    let before = backup_and_recovery(&mut first, &heidi).await;
    assert!(
        before.0.is_string() && before.1["key"].is_string(),
        "a key backup and recovery to begin with: {before:?}"
    );

    // It writes in a second room, after the export, and the key backup
    // takes the room key: the backup holds it, and no later device of the
    // account gets it any other way.
    let backed_up = first
        .request::<p::CryptoBackupInfo>(Some(&heidi), Empty {})
        .await
        .count
        .unwrap_or(0);
    let late_room = diary(&mut first, &heidi).await;
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(60);
    while first
        .request::<p::CryptoBackupInfo>(Some(&heidi), Empty {})
        .await
        .count
        .unwrap_or(0)
        <= backed_up
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the backup to take the second room's key"
        );
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }

    // A reset that stops at the password, or gets a wrong one, changes
    // nothing: not the account, and not the device, which keeps the keys of
    // the identity it is verified by.
    let reset = || ResetIdentityParams {
        passphrase: Some("a new tune for the kettle".to_owned()),
        ..Default::default()
    };
    let mut asked = Vec::new();
    let gave_up = first
        .try_request_answering::<p::CryptoResetIdentity>(Some(&heidi), reset(), |_, data| {
            asked.push(data.clone());
            Value::Null
        })
        .await
        .expect_err("the test homeservers ask for the password");
    assert_eq!(gave_up.code, ErrorCode::Cancelled, "{gave_up:?}");
    assert_password_asked(&asked);
    let wrong =
        answer_passwords::<p::CryptoResetIdentity>(&mut first, &heidi, reset(), &["not it"])
            .await
            .expect_err("a wrong password is asked for again, and the user gives up");
    assert_eq!(wrong.0.code, ErrorCode::Cancelled, "{:?}", wrong.0);
    assert_password_asked_again(&wrong.1);
    assert_eq!(master_key(&mut first, &heidi).await, old_master);
    assert_eq!(backup_and_recovery(&mut first, &heidi).await, before);
    first
        .wait(
            first_session,
            "the first device to keep its identity",
            settled,
        )
        .await;

    // A second device of the account has no recovery to open and cannot read
    // the message.
    let second_dir = data_dir("export-second");
    let (second_backend, second_host) = start_with_host(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    assert_eq!(login(&mut second, &homeserver, account).await, heidi);
    let rooms = second.subscribe::<p::Rooms>(Some(&heidi), Empty {}).await;
    second
        .wait(rooms, "the encrypted room", |r| {
            r.keyed.get(&room_id).map(|_| ())
        })
        .await;
    let timeline = second
        .subscribe::<p::Timeline>(Some(&heidi), live_timeline(&room_id))
        .await;
    second
        .request::<p::TimelinePaginate>(
            Some(&heidi),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 20,
            },
        )
        .await;
    second
        .wait(timeline, "the message, unreadable", |r| {
            r.list
                .iter()
                .any(|item| item["body"]["t"] == "utd")
                .then_some(())
        })
        .await;

    // A wrong passphrase is the user's mistake; the right one brings the keys
    // in, and the message becomes readable where it stands.
    let import_from = |passphrase: &str| {
        second_host.put_file("saved", saved_export.clone().into_bytes());
        ImportKeysParams {
            passphrase: passphrase.to_owned(),
            file: FileRef {
                id: "saved".to_owned(),
            },
        }
    };
    let refused = second
        .try_request::<p::CryptoImportKeys>(Some(&heidi), import_from("not it"))
        .await
        .expect_err("a wrong passphrase is refused");
    assert_eq!(refused.code, ErrorCode::BadRequest, "{refused:?}");
    let imported = second
        .request::<p::CryptoImportKeys>(Some(&heidi), import_from(PASSPHRASE))
        .await;
    assert!(imported.imported >= 1, "{imported:?}");
    second
        .wait(timeline, "the message, readable", |r| {
            messages(&r.list)
                .iter()
                .any(|(_, body)| *body == "dear diary")
                .then_some(())
        })
        .await;

    // The same keys handed over as a file, as the web does, are known
    // already. Something that is not a key export is refused.
    second_host.put_file("keys", exported.into_bytes());
    let again = second
        .request::<p::CryptoImportKeys>(
            Some(&heidi),
            ImportKeysParams {
                passphrase: PASSPHRASE.to_owned(),
                file: FileRef {
                    id: "keys".to_owned(),
                },
            },
        )
        .await;
    assert_eq!((again.imported, again.total), (0, imported.total));
    second_host.put_file("notes", b"shopping: eggs, flour".to_vec());
    let not_keys = second
        .try_request::<p::CryptoImportKeys>(
            Some(&heidi),
            ImportKeysParams {
                passphrase: PASSPHRASE.to_owned(),
                file: FileRef {
                    id: "notes".to_owned(),
                },
            },
        )
        .await
        .expect_err("a file that is not a key export is refused");
    assert_eq!(not_keys.code, ErrorCode::BadRequest, "{not_keys:?}");

    // The first device has learned of the second, and asked for the account's
    // keys again. After a restart, it still holds the identity's keys.
    drop(first);
    first_backend.shutdown().await;
    drop(first_backend);
    let first_backend = start(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let first_session = first
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    first
        .wait(
            first_session,
            "the first device's identity after a restart",
            settled,
        )
        .await;

    // The second device restarts, and resets the account's identity while it
    // is still finding its feet: a key query of the old identity that
    // crosses the reset must not cost it the new keys.
    drop(second);
    second_backend.shutdown().await;
    drop(second_backend);
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    let restored = second.subscribe::<p::Accounts>(None, Empty {}).await;
    second
        .wait(restored, "the account restored", |r| {
            r.keyed
                .values()
                .any(|s| s["phase"] == "ready")
                .then_some(())
        })
        .await;

    // The second device, which cannot open recovery, resets the account's
    // identity. The homeserver asks who is there, and the user gives up.
    let gave_up = second
        .try_request::<p::CryptoResetIdentity>(Some(&heidi), reset())
        .await
        .expect_err("the test homeservers ask for the password");
    assert_eq!(gave_up.code, ErrorCode::Cancelled, "{gave_up:?}");
    assert_eq!(master_key(&mut second, &heidi).await, old_master);
    // This device held none of the identity's keys and is not verified: it
    // lists the first device with its keys, and vouches neither for nor
    // against it.
    let devices = second.subscribe::<p::Devices>(Some(&heidi), Empty {}).await;
    second
        .wait(devices, "the first device, as the second sees it", |r| {
            (r.value["status"] == "ready"
                && r.value["devices"]
                    .as_array()?
                    .iter()
                    .any(|d| d["current"] == false && d["hasKeys"] == true))
            .then_some(())
        })
        .await;
    let end = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
    while let Some(left) = end.checked_duration_since(tokio::time::Instant::now()) {
        second.pump(left).await;
        let badged = second.replica(devices).value["devices"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|d| d["current"] == false && d["verified"].is_boolean());
        assert!(!badged, "an unverified device vouches for no other");
    }
    let shown = answer_passwords::<p::CryptoResetIdentity>(
        &mut second,
        &heidi,
        reset(),
        &[&account.password],
    )
    .await
    .expect("the reset with the password")
    .0;
    assert!(shown.change.is_some(), "the new key waits until it is kept");
    let new_master = master_key(&mut second, &heidi).await;
    assert!(new_master.is_object(), "{new_master}");
    assert_ne!(old_master, new_master, "the identity is a new one");
    // Until the new key is kept, the old key backup and recovery stay.
    assert_eq!(backup_and_recovery(&mut second, &heidi).await, before);

    // The new key never reaches the user: the backend stops first. A fresh
    // device recovers with the old key what only the old backup holds; the
    // old key no longer verifies it, as the identity is a new one.
    drop(second);
    second_backend.shutdown().await;
    drop(second_backend);
    let third_dir = data_dir("export-third");
    let third_backend = start(&third_dir).await;
    let mut third = Ui::connect(&third_backend);
    assert_eq!(login(&mut third, &homeserver, account).await, heidi);
    let stale = third
        .try_request::<p::CryptoRecover>(
            Some(&heidi),
            RecoverParams {
                key: old_recovery_key.clone(),
            },
        )
        .await
        .expect_err("the old key verifies nothing of the new identity");
    assert_eq!(stale.code, ErrorCode::NotFound, "{stale:?}");
    let restored = third
        .request::<p::CryptoRestoreBackup>(Some(&heidi), Empty {})
        .await;
    assert!(restored.imported >= 1, "{restored:?}");
    read_diary(&mut third, &heidi, &late_room).await;
    drop(third);
    third_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&third_dir);

    // Back on the second device, the reset waits for recovery, whose new key
    // is kept this time. This device could not read the old backup, so it
    // stays on the homeserver.
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    let session = second
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    second
        .wait(session, "the reset to wait for recovery", |r| {
            (r.value["recovery"] == "disabled" && r.value["verified"] == true).then_some(())
        })
        .await;
    let shown = second
        .request::<p::CryptoEnableRecovery>(Some(&heidi), EnableRecoveryParams { passphrase: None })
        .await;
    keep_key(&mut second, &heidi, &shown).await;
    let recovery_key = shown.recovery_key;
    let after = backup_and_recovery(&mut second, &heidi).await;
    assert!(after.0.is_string(), "a new key backup: {after:?}");
    assert_ne!(after.0, before.0, "the key backup is a new one");
    assert!(after.1["key"].is_string(), "new recovery: {after:?}");
    assert_ne!(after.1, before.1, "recovery has a new key");
    let old_backup = before.0.as_str().expect("the old backup");
    let kept = raw_get(
        &mut second,
        &heidi,
        format!("/_matrix/client/v3/room_keys/version/{old_backup}"),
    )
    .await;
    assert_eq!(
        kept["version"], before.0,
        "the old backup, whose keys this device could not carry, stays: {kept}"
    );

    // The device that reset is verified by the new identity, and recovery is
    // on again; the keys it imported stay, also across the restart.
    second
        .wait(session, "the new identity with recovery", settled)
        .await;
    read_diary(&mut second, &heidi, &room_id).await;

    // The first device no longer belongs to the identity. The old recovery
    // key is refused, and the new one joins it to the new identity.
    first
        .wait(first_session, "the first device to be unverified", |r| {
            (r.value["verified"] == false).then_some(())
        })
        .await;
    let old_key = first
        .try_request::<p::CryptoRecover>(
            Some(&heidi),
            RecoverParams {
                key: old_recovery_key,
            },
        )
        .await
        .expect_err("the old recovery key opens nothing anymore");
    assert_eq!(old_key.code, ErrorCode::BadRequest, "{old_key:?}");
    first
        .request::<p::CryptoRecover>(
            Some(&heidi),
            RecoverParams {
                key: recovery_key.clone(),
            },
        )
        .await;
    first
        .wait(
            first_session,
            "the first device to be verified again",
            settled,
        )
        .await;

    drop(first);
    drop(second);
    first_backend.shutdown().await;
    second_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);

    reset_across_a_key_query(&homeserver, account, &recovery_key).await;
    reset_through_a_proxy(&homeserver, account).await;
}

/// A reset keeps the right keys although a key query of the old identity is
/// answered while it waits for the password: the new identity's when the
/// homeserver takes it, the old identity's when the reset is refused or
/// canceled. The new identity's also when the answer naming the old identity
/// arrives only after the homeserver has taken the new one.
///
/// The SDK makes the new identity's private keys first, asks the homeserver
/// to take the public ones, and stores the new identity once it has. An
/// answer to a key query sent before that still names the old identity, and
/// the SDK would then drop the new private keys as no longer the account's.
/// On a busy homeserver the sync sends such queries at any time; here they
/// are sent on purpose, straight through the SDK, and one answer is held
/// back by a proxy until the reset is done, so that every crossing always
/// happens.
async fn reset_across_a_key_query(homeserver: &str, account: &TestAccount, recovery_key: &str) {
    use matrix_sdk::{
        Client,
        config::SyncSettings,
        encryption::{CrossSigningResetAuthType, CrossSigningResetHandle},
        ruma::api::client::uiaa::{AuthData, MatrixUserIdentifier, Password, UserIdentifier},
    };

    /// Checks that the device holds the keys of the identity the homeserver
    /// has, and is verified by it; returns its master key.
    async fn whole_identity(client: &Client, what: &str) -> String {
        let encryption = client.encryption();
        let user_id = client.user_id().expect("logged in");
        let status = encryption
            .cross_signing_status()
            .await
            .expect("an encryption machine");
        assert!(status.is_complete(), "{what}: the device has {status:?}");
        let identity = encryption
            .request_user_identity(user_id)
            .await
            .expect("the key query")
            .expect("the account's identity");
        assert!(
            identity.is_verified(),
            "{what}: the identity is the device's own"
        );
        let device = encryption
            .get_own_device()
            .await
            .expect("the crypto store")
            .expect("the device");
        assert!(
            device.is_cross_signed_by_owner(),
            "{what}: the device is signed by the identity"
        );
        identity
            .master_key()
            .get_first_key()
            .expect("a master key")
            .to_base64()
    }

    /// Starts a reset, which waits for the password.
    async fn plain_reset(client: &Client) -> CrossSigningResetHandle {
        client
            .encryption()
            .reset_cross_signing()
            .await
            .expect("the reset starts")
            .expect("the test homeservers ask for the password")
    }

    /// Starts a reset and has a key query of the old identity cross it.
    async fn crossed_reset(client: &Client) -> CrossSigningResetHandle {
        let handle = plain_reset(client).await;
        client
            .encryption()
            .request_user_identity(client.user_id().expect("logged in"))
            .await
            .expect("the key query");
        handle
    }

    let proxy = KeyQueryHold::start(homeserver).await;
    let client = Client::builder()
        .homeserver_url(&proxy.url)
        // Everything goes through the proxy, also after a login that names
        // the homeserver's own address.
        .respect_login_well_known(false)
        .build()
        .await
        .expect("a client");
    client
        .matrix_auth()
        .login_username(&account.user, &account.password)
        .initial_device_display_name("Dirac test")
        .send()
        .await
        .expect("the login");
    let user_id = client.user_id().expect("logged in").to_owned();
    let encryption = client.encryption();
    encryption.wait_for_e2ee_initialization_tasks().await;
    encryption
        .recovery()
        .recover(recovery_key)
        .await
        .expect("the recovery key opens recovery");
    // The device signs itself with the identity it has the keys of now; one
    // sync sends the signature.
    client
        .sync_once(SyncSettings::default().timeout(std::time::Duration::ZERO))
        .await
        .expect("a sync");
    let old_master = whole_identity(&client, "after recovery").await;

    let password = |password: &str, handle: &CrossSigningResetHandle| {
        let CrossSigningResetAuthType::Uiaa(info) = handle.auth_type() else {
            panic!("the test homeserver asks for the password, not for OAuth");
        };
        let mut auth = Password::new(
            UserIdentifier::Matrix(MatrixUserIdentifier::new(user_id.to_string())),
            password.to_owned(),
        );
        auth.session = info.session().map(ToOwned::to_owned);
        AuthData::Password(auth)
    };

    // Refused: a wrong password.
    let handle = crossed_reset(&client).await;
    handle
        .auth(password("not it", &handle))
        .await
        .expect_err("a wrong password is refused");
    assert_eq!(
        whole_identity(&client, "after a wrong password").await,
        old_master
    );

    // Canceled before the password.
    let handle = crossed_reset(&client).await;
    handle.cancel().await;
    assert_eq!(
        whole_identity(&client, "after a canceled reset").await,
        old_master
    );

    // Taken, while the answer to a key query sent before is held back until
    // the reset is done. It names the old identity.
    proxy.record_next();
    encryption
        .request_user_identity(&user_id)
        .await
        .expect("the key query");
    proxy.hold_next();
    let held = tokio::spawn({
        let client = client.clone();
        let user_id = user_id.clone();
        async move { client.encryption().request_user_identity(&user_id).await }
    });
    proxy.wait_for_held().await;
    let handle = crossed_reset(&client).await;
    let taken = handle
        .auth(password(&account.password, &handle))
        .await
        .expect("the new identity is taken");
    assert!(taken, "the reset was completed by this call");
    proxy.release();
    held.await
        .expect("the key query's task")
        .expect("the held key query");
    // The held answer names the identity this device's own reset replaced:
    // the device takes the new identity's keys out of use for a moment, and
    // keeps them, and the next answer, which serves the new identity, puts
    // them back.
    encryption
        .request_user_identity(&user_id)
        .await
        .expect("the key query");
    let new_master = whole_identity(&client, "after the reset").await;
    assert_ne!(new_master, old_master, "the identity is a new one");

    // A homeserver can still answer with the old identity for a moment after
    // it took the new one, as Continuwuity does under load. The proxy gives
    // such an answer, recorded before the reset. It names the identity this
    // device's own reset replaced, so the device takes the new identity's
    // keys out of use for a moment, as upstream does, and puts the old one's
    // in use neither: the new identity's keys stay in the archive, and the
    // next answer, which serves it, puts them back.
    proxy.replay_next();
    encryption
        .request_user_identity(&user_id)
        .await
        .expect("the key query");
    assert!(proxy.replayed(), "the proxy gave the old answer");
    let served = encryption
        .get_user_identity(&user_id)
        .await
        .expect("the crypto store")
        .expect("the account's identity");
    assert_eq!(
        served
            .master_key()
            .get_first_key()
            .expect("a master key")
            .to_base64(),
        old_master,
        "the device took the outdated answer in"
    );
    let status = encryption
        .cross_signing_status()
        .await
        .expect("an encryption machine");
    assert!(
        !status.is_complete(),
        "the old identity's keys are not all in use: {status:?}"
    );
    encryption
        .request_user_identity(&user_id)
        .await
        .expect("the key query");
    assert_eq!(
        whole_identity(&client, "after an answer with the old identity").await,
        new_master
    );

    // A second device holds none of the identity's private keys. A reset it
    // stops leaves it the identity the homeserver has, not the new one,
    // which would have it take the first device for unverified. Most of
    // these resets are not crossed by a key query, which would put the
    // account's identity back by itself.
    let other = Client::builder()
        .homeserver_url(homeserver)
        .build()
        .await
        .expect("a client");
    other
        .matrix_auth()
        .login_username(&account.user, &account.password)
        .initial_device_display_name("Dirac test")
        .send()
        .await
        .expect("the login");
    other
        .encryption()
        .wait_for_e2ee_initialization_tasks()
        .await;
    other
        .encryption()
        .request_user_identity(&user_id)
        .await
        .expect("the key query");
    let first_device = client.device_id().expect("a device").to_owned();
    let kept = |what: &'static str, keys: (bool, bool, bool), verified: bool| Kept {
        what,
        master: new_master.clone(),
        keys,
        verified,
        signed_device: first_device.clone(),
    };
    let none = (false, false, false);
    kept("a device without keys", none, false)
        .check(&other)
        .await;
    let handle = plain_reset(&other).await;
    handle
        .auth(password("not it", &handle))
        .await
        .expect_err("a wrong password is refused");
    kept("without keys, after a wrong password", none, false)
        .check(&other)
        .await;
    let handle = plain_reset(&other).await;
    handle.cancel().await;
    kept("without keys, after a canceled reset", none, false)
        .check(&other)
        .await;
    let handle = crossed_reset(&other).await;
    handle.cancel().await;
    kept("without keys, after a crossed reset", none, false)
        .check(&other)
        .await;
    // The device verified the identity, as comparing emoji with another
    // device does, and still has none of its keys.
    other
        .encryption()
        .get_user_identity(&user_id)
        .await
        .expect("the crypto store")
        .expect("the account's identity")
        .verify()
        .await
        .expect("the identity is verified");
    let handle = plain_reset(&other).await;
    handle.cancel().await;
    kept("verified without keys, after a canceled reset", none, true)
        .check(&other)
        .await;
    let handle = crossed_reset(&other).await;
    handle.cancel().await;
    kept("verified without keys, after a crossed reset", none, true)
        .check(&other)
        .await;
    // The device has the identity's self-signing and user-signing keys, not
    // its master key: a secret storage that holds only those hands them over.
    use matrix_sdk::ruma::events::secret::request::SecretName;
    let full = client
        .encryption()
        .secret_storage()
        .create_secret_store()
        .await
        .expect("a secret storage with the first device's keys");
    let secret = async |name: SecretName| {
        full.get_secret(name)
            .await
            .expect("the secret storage")
            .expect("the key")
    };
    let self_signing = secret(SecretName::CrossSigningSelfSigningKey).await;
    let user_signing = secret(SecretName::CrossSigningUserSigningKey).await;
    let some_keys = other
        .encryption()
        .secret_storage()
        .create_secret_store()
        .await
        .expect("a secret storage for the second device");
    some_keys
        .put_secret(SecretName::CrossSigningSelfSigningKey, &self_signing)
        .await
        .expect("the self-signing key stored");
    some_keys
        .put_secret(SecretName::CrossSigningUserSigningKey, &user_signing)
        .await
        .expect("the user-signing key stored");
    some_keys
        .import_secrets()
        .await
        .expect("the two keys imported");
    let some = (false, true, true);
    kept("a device with some keys", some, true)
        .check(&other)
        .await;
    let handle = plain_reset(&other).await;
    handle
        .auth(password("not it", &handle))
        .await
        .expect_err("a wrong password is refused");
    kept("with some keys, after a wrong password", some, true)
        .check(&other)
        .await;
    let handle = plain_reset(&other).await;
    handle.cancel().await;
    kept("with some keys, after a canceled reset", some, true)
        .check(&other)
        .await;
    let handle = crossed_reset(&other).await;
    handle.cancel().await;
    kept("with some keys, after a crossed reset", some, true)
        .check(&other)
        .await;

    other.logout().await.expect("the logout");
    client.logout().await.expect("the logout");
}

/// What a device holds of the account's identity, read from its store
/// without asking the homeserver: a key query would hide an identity the
/// device made up.
struct Kept {
    what: &'static str,
    master: String,
    /// Which private keys it has: master, self-signing, user-signing.
    keys: (bool, bool, bool),
    verified: bool,
    /// A device of the account that the identity signed.
    signed_device: matrix_sdk::ruma::OwnedDeviceId,
}

impl Kept {
    async fn check(&self, client: &matrix_sdk::Client) {
        let what = self.what;
        let encryption = client.encryption();
        let user_id = client.user_id().expect("logged in");
        let status = encryption
            .cross_signing_status()
            .await
            .expect("an encryption machine");
        assert_eq!(
            (
                status.has_master,
                status.has_self_signing,
                status.has_user_signing
            ),
            self.keys,
            "{what}: the device has {status:?}"
        );
        let identity = encryption
            .get_user_identity(user_id)
            .await
            .expect("the crypto store")
            .expect("the account's identity");
        let master = identity
            .master_key()
            .get_first_key()
            .expect("a master key")
            .to_base64();
        assert_eq!(master, self.master, "{what}: the identity is the account's");
        assert_eq!(identity.is_verified(), self.verified, "{what}: verified");
        let device = encryption
            .get_device(user_id, &self.signed_device)
            .await
            .expect("the crypto store")
            .expect("the other device");
        assert!(
            device.is_cross_signed_by_owner(),
            "{what}: the other device is signed by the account's identity"
        );
    }
}

/// A backend whose reset fails after the homeserver took the new identity
/// goes on with that identity, also after a restart, and keeps the old key
/// backup until the new one is in use; two resets asked for at once make
/// one; and a reset keeps the key backup off when the user turned it off.
///
/// The backend talks to the homeserver through a proxy that can refuse one
/// upload of signatures, the step after the homeserver took the new keys,
/// and one creation of a key backup.
async fn reset_through_a_proxy(homeserver: &str, account: &TestAccount) {
    let proxy = KeyQueryHold::start(homeserver).await;
    let dir = data_dir("export-third");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let heidi = login(&mut ui, &proxy.url, account).await;
    let mut session = ui
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    ui.wait(session, "the third device to be unverified", |r| {
        (r.value["verified"] == false && r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    let settled = |r: &support::Replica| {
        (r.value["recovery"] == "enabled" && r.value["verified"] == true).then_some(())
    };
    let reset = || ResetIdentityParams {
        passphrase: None,
        ..Default::default()
    };
    let password = json!({ "stage": "m.login.password", "password": account.password });
    let with_password = |_: p::AskKind, _: &Value| password.clone();

    // The homeserver takes the new identity, and the signature of this
    // device that comes after is refused. The reset has happened all the
    // same: the device signs itself again and sets recovery up.
    let before = master_key(&mut ui, &heidi).await;
    proxy.refuse_next_signatures();
    let key = ui
        .try_request_answering::<p::CryptoResetIdentity>(Some(&heidi), reset(), with_password)
        .await
        .expect("the reset");
    keep_key(&mut ui, &heidi, &key).await;
    assert!(
        proxy.refused_signatures(),
        "the proxy refused the signatures"
    );
    let taken = master_key(&mut ui, &heidi).await;
    assert!(taken.is_object(), "{taken}");
    assert_ne!(taken, before, "the identity is a new one");
    ui.wait(session, "the new identity with recovery", settled)
        .await;

    // The homeserver takes another new identity, and the new key backup
    // cannot be made once its recovery key is kept. The old backup and the
    // old recovery stay, and recovery reads as not set up, also after a
    // restart, until setting it up finishes the reset.
    let (old_backup, old_recovery) = backup_and_recovery(&mut ui, &heidi).await;
    let old_backup = old_backup.as_str().expect("a key backup").to_owned();
    let key = ui
        .try_request_answering::<p::CryptoResetIdentity>(Some(&heidi), reset(), with_password)
        .await
        .expect("the second reset");
    let change = KeyChangeParams {
        change: key
            .change
            .clone()
            .expect("the new key waits beside the old one"),
    };
    proxy.refuse_next_backup();
    let failed = ui
        .try_request::<p::CryptoKeepRecoveryKey>(Some(&heidi), change)
        .await
        .expect_err("the key backup cannot be made");
    assert!(
        failed.message.contains("making the new key backup"),
        "{failed:?}"
    );
    assert_eq!(
        backup_and_recovery(&mut ui, &heidi).await,
        (json!(old_backup), old_recovery.clone()),
        "the old backup and recovery stay"
    );
    let unfinished = master_key(&mut ui, &heidi).await;
    assert_ne!(unfinished, taken, "the identity is a new one");
    let (backup, _) = backup_and_recovery(&mut ui, &heidi).await;
    assert_eq!(backup, json!(old_backup), "the old key backup stays");
    let unfinished_recovery = |r: &support::Replica| {
        (r.value["recovery"] == "disabled" && r.value["verified"] == true).then_some(())
    };
    ui.wait(
        session,
        "recovery to read as not set up",
        unfinished_recovery,
    )
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let restored = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    ui.wait(restored, "the account restored", |r| {
        r.keyed
            .values()
            .any(|s| s["phase"] == "ready")
            .then_some(())
    })
    .await;
    session = ui
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    ui.wait(
        session,
        "recovery to read as not set up after a restart",
        unfinished_recovery,
    )
    .await;
    let key = ui
        .request::<p::CryptoEnableRecovery>(Some(&heidi), EnableRecoveryParams { passphrase: None })
        .await;
    keep_key(&mut ui, &heidi, &key).await;
    ui.wait(session, "the reset finished with recovery", settled)
        .await;
    assert_eq!(master_key(&mut ui, &heidi).await, unfinished);
    let (backup, recovery) = backup_and_recovery(&mut ui, &heidi).await;
    assert!(backup.is_string(), "a new key backup: {backup}");
    assert_ne!(backup, json!(old_backup), "the key backup is a new one");
    assert_ne!(recovery, old_recovery, "recovery has a new key");
    let gone = raw_get(
        &mut ui,
        &heidi,
        format!("/_matrix/client/v3/room_keys/version/{old_backup}"),
    )
    .await;
    assert!(
        gone["error"].is_string(),
        "the old key backup is gone: {gone}"
    );
    let taken = unfinished;

    // The user turns the key backup off in another client, which deletes
    // the backup. Backups of earlier resets whose room keys no device could
    // carry over are still there, and the homeserver would name the newest
    // of them as the backup: they go too.
    let raw = |method: &str, path: String, body: Option<Value>| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body,
    };
    let (backup, _) = backup_and_recovery(&mut ui, &heidi).await;
    assert!(backup.is_string(), "a key backup: {backup}");
    let mut backup = backup;
    for _ in 0..10 {
        let Some(version) = backup.as_str() else {
            break;
        };
        ui.request::<p::RawRequest>(
            Some(&heidi),
            raw(
                "DELETE",
                format!("/_matrix/client/v3/room_keys/version/{version}"),
                None,
            ),
        )
        .await;
        backup = backup_and_recovery(&mut ui, &heidi).await.0;
    }
    assert!(backup.is_null(), "every key backup is deleted: {backup}");
    ui.request::<p::RawRequest>(
        Some(&heidi),
        raw(
            "PUT",
            format!("/_matrix/client/v3/user/{heidi}/account_data/m.key_backup"),
            Some(json!({ "enabled": false })),
        ),
    )
    .await;

    // Two windows ask for a reset at once. One resets the identity, and the
    // other is told, so that the recovery key the first shows stays good.
    let mut other_window = Ui::connect(&backend);
    let (one, two) = tokio::join!(
        ui.try_request_answering::<p::CryptoResetIdentity>(Some(&heidi), reset(), with_password),
        other_window.try_request_answering::<p::CryptoResetIdentity>(
            Some(&heidi),
            reset(),
            with_password
        ),
    );
    let (recovery_key, refused) = match (one, two) {
        (Ok(key), Err(refused)) | (Err(refused), Ok(key)) => (key, refused),
        other => panic!("one reset and one refusal: {other:?}"),
    };
    assert_eq!(refused.code, ErrorCode::Conflict, "{refused:?}");
    keep_key(&mut ui, &heidi, &recovery_key).await;
    let recovery_key = recovery_key.recovery_key;
    let new_master = master_key(&mut ui, &heidi).await;
    assert_ne!(new_master, taken, "the identity is a new one");

    // Recovery holds the identity's keys, without a key backup.
    let (backup, default_key) = backup_and_recovery(&mut ui, &heidi).await;
    assert!(backup.is_null(), "no key backup: {backup}");
    assert!(default_key["key"].is_string(), "recovery: {default_key}");
    let disabled = raw_get(
        &mut ui,
        &heidi,
        format!("/_matrix/client/v3/user/{heidi}/account_data/m.org.matrix.custom.backup_disabled"),
    )
    .await;
    assert_eq!(disabled, json!({ "disabled": true }));
    ui.wait(session, "recovery without a key backup", settled)
        .await;

    // A fourth device opens recovery; it has no key backup to connect to.
    let fourth_dir = data_dir("export-fourth");
    let fourth_backend = start(&fourth_dir).await;
    let mut fourth = Ui::connect(&fourth_backend);
    assert_eq!(login(&mut fourth, homeserver, account).await, heidi);
    let fourth_session = fourth
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    fourth
        .wait(fourth_session, "the fourth device's recovery", |r| {
            (r.value["recovery"] == "incomplete").then_some(())
        })
        .await;
    fourth
        .request::<p::CryptoRecover>(Some(&heidi), RecoverParams { key: recovery_key })
        .await;
    fourth
        .wait(fourth_session, "the fourth device to be verified", settled)
        .await;

    // Another client turns recovery off as well, which the fourth device
    // finds when it next starts. Setting recovery up there again keeps the
    // key backup off, as the user left it.
    fourth
        .request::<p::RawRequest>(
            Some(&heidi),
            raw(
                "PUT",
                format!(
                    "/_matrix/client/v3/user/{heidi}/account_data/m.secret_storage.default_key"
                ),
                Some(json!({})),
            ),
        )
        .await;
    drop(fourth);
    fourth_backend.shutdown().await;
    drop(fourth_backend);
    let fourth_backend = start(&fourth_dir).await;
    let mut fourth = Ui::connect(&fourth_backend);
    let fourth_session = fourth
        .subscribe::<p::SessionStream>(Some(&heidi), Empty {})
        .await;
    fourth
        .wait(fourth_session, "recovery to be off", |r| {
            (r.value["recovery"] == "disabled" && r.value["verified"] == true).then_some(())
        })
        .await;
    fourth
        .request::<p::CryptoEnableRecovery>(Some(&heidi), EnableRecoveryParams { passphrase: None })
        .await;
    fourth
        .wait(
            fourth_session,
            "recovery again, without a key backup",
            settled,
        )
        .await;
    let (backup, default_key) = backup_and_recovery(&mut fourth, &heidi).await;
    assert!(backup.is_null(), "no key backup: {backup}");
    assert!(default_key["key"].is_string(), "recovery: {default_key}");
    let setting = raw_get(
        &mut fourth,
        &heidi,
        format!("/_matrix/client/v3/user/{heidi}/account_data/m.key_backup"),
    )
    .await;
    assert_eq!(setting, json!({ "enabled": false }));
    drop(fourth);
    fourth_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&fourth_dir);

    drop(ui);
    drop(other_window);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A reverse proxy in front of the homeserver that can hold back the answer
/// to one `/keys/query` request. It has the homeserver close each connection
/// after one request, so that it sees every request's head.
///
/// It can also record the answer to a key query and give it again later, and
/// refuse the next upload of signatures. It has no well-known file, so that a
/// client that looks for one stays with the proxy.
struct KeyQueryHold {
    url: String,
    armed: std::sync::Arc<std::sync::atomic::AtomicBool>,
    held: std::sync::Arc<tokio::sync::Notify>,
    released: std::sync::Arc<tokio::sync::Notify>,
    refuse_signatures: std::sync::Arc<std::sync::atomic::AtomicBool>,
    refuse_backup: std::sync::Arc<std::sync::atomic::AtomicBool>,
    record: std::sync::Arc<std::sync::atomic::AtomicBool>,
    replay: std::sync::Arc<std::sync::atomic::AtomicBool>,
    recorded: std::sync::Arc<std::sync::Mutex<Option<Vec<u8>>>>,
}

/// What the proxy's connections share.
#[derive(Clone)]
struct ProxyState {
    upstream: String,
    armed: std::sync::Arc<std::sync::atomic::AtomicBool>,
    held: std::sync::Arc<tokio::sync::Notify>,
    released: std::sync::Arc<tokio::sync::Notify>,
    refuse_signatures: std::sync::Arc<std::sync::atomic::AtomicBool>,
    refuse_backup: std::sync::Arc<std::sync::atomic::AtomicBool>,
    record: std::sync::Arc<std::sync::atomic::AtomicBool>,
    replay: std::sync::Arc<std::sync::atomic::AtomicBool>,
    recorded: std::sync::Arc<std::sync::Mutex<Option<Vec<u8>>>>,
}

impl KeyQueryHold {
    async fn start(homeserver: &str) -> Self {
        let upstream = url::Url::parse(homeserver).expect("the homeserver's URL");
        let upstream = format!(
            "{}:{}",
            upstream.host_str().expect("the homeserver's host"),
            upstream
                .port_or_known_default()
                .expect("the homeserver's port")
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port for the proxy");
        let proxy = Self {
            url: format!(
                "http://{}",
                listener.local_addr().expect("the proxy's port")
            ),
            armed: Default::default(),
            held: Default::default(),
            released: Default::default(),
            refuse_signatures: Default::default(),
            refuse_backup: Default::default(),
            record: Default::default(),
            replay: Default::default(),
            recorded: Default::default(),
        };
        let state = ProxyState {
            upstream,
            armed: proxy.armed.clone(),
            held: proxy.held.clone(),
            released: proxy.released.clone(),
            refuse_signatures: proxy.refuse_signatures.clone(),
            refuse_backup: proxy.refuse_backup.clone(),
            record: proxy.record.clone(),
            replay: proxy.replay.clone(),
            recorded: proxy.recorded.clone(),
        };
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                tokio::spawn(Self::relay(client, state.clone()));
            }
        });
        proxy
    }

    /// Refuses the next upload of signatures with an error.
    fn refuse_next_signatures(&self) {
        self.refuse_signatures
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Whether the upload of signatures it was told to refuse came.
    fn refused_signatures(&self) -> bool {
        !self
            .refuse_signatures
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Refuses the next creation of a key backup with an error.
    fn refuse_next_backup(&self) {
        self.refuse_backup
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Records the homeserver's answer to the next key query.
    fn record_next(&self) {
        self.record.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Answers the next key query with the recorded answer.
    fn replay_next(&self) {
        assert!(
            self.recorded.lock().expect("the recording").is_some(),
            "an answer was recorded"
        );
        self.replay.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Whether the recorded answer was given again.
    fn replayed(&self) -> bool {
        !self.replay.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Holds back the answer to the next key query.
    fn hold_next(&self) {
        self.armed.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Waits until the homeserver has answered the key query that is held.
    async fn wait_for_held(&self) {
        tokio::time::timeout(support::PATIENCE, self.held.notified())
            .await
            .expect("timed out waiting for the key query to be held");
    }

    fn release(&self) {
        self.released.notify_one();
    }

    async fn relay(mut client: tokio::net::TcpStream, state: ProxyState) -> std::io::Result<()> {
        use std::sync::atomic::Ordering::SeqCst;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let answer = async |client: &mut tokio::net::TcpStream, status: &str, body: &str| {
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            client.write_all(response.as_bytes()).await
        };
        let mut server = tokio::net::TcpStream::connect(&state.upstream).await?;
        // The request's head says what it is.
        let mut head = Vec::new();
        let mut buffer = [0; 8192];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            let read = client.read(&mut buffer).await?;
            if read == 0 {
                return Ok(());
            }
            head.extend_from_slice(&buffer[..read]);
        }
        let line = head.split(|b| *b == b'\r').next().unwrap_or_default();
        let has = |part: &[u8]| line.windows(part.len()).any(|w| w == part);
        if line.starts_with(b"GET /.well-known/") {
            return answer(&mut client, "404 Not Found", r#"{"errcode":"M_NOT_FOUND"}"#).await;
        }
        if line.starts_with(b"POST ")
            && has(b"/keys/signatures/upload")
            && state.refuse_signatures.swap(false, SeqCst)
        {
            let refusal = r#"{"errcode":"M_UNKNOWN","error":"refused by the test proxy"}"#;
            return answer(&mut client, "400 Bad Request", refusal).await;
        }
        if line.starts_with(b"POST ")
            && has(b"/room_keys/version ")
            && state.refuse_backup.swap(false, SeqCst)
        {
            let refusal = r#"{"errcode":"M_UNKNOWN","error":"refused by the test proxy"}"#;
            return answer(&mut client, "400 Bad Request", refusal).await;
        }
        let key_query = line.starts_with(b"POST ") && has(b"/keys/query ");
        if key_query && state.replay.swap(false, SeqCst) {
            let recorded = state.recorded.lock().expect("the recording").clone();
            let recorded = recorded.expect("an answer was recorded");
            return client.write_all(&recorded).await;
        }
        let hold = key_query && state.armed.swap(false, SeqCst);
        let record = key_query && !hold && state.record.swap(false, SeqCst);
        let end = head
            .windows(2)
            .position(|w| w == b"\r\n")
            .expect("the request line");
        let mut close = head[..end].to_vec();
        close.extend_from_slice(b"\r\nConnection: close");
        close.extend_from_slice(&head[end..]);
        server.write_all(&close).await?;
        if !hold && !record {
            tokio::io::copy_bidirectional(&mut client, &mut server).await?;
            return Ok(());
        }
        let (mut client_read, mut client_write) = client.into_split();
        let (mut server_read, mut server_write) = server.into_split();
        tokio::spawn(async move { tokio::io::copy(&mut client_read, &mut server_write).await });
        if record {
            // The homeserver closes the connection after its answer.
            let mut whole = Vec::new();
            server_read.read_to_end(&mut whole).await?;
            *state.recorded.lock().expect("the recording") = Some(whole.clone());
            return client_write.write_all(&whole).await;
        }
        // Once the answer starts, the homeserver has made it.
        let mut first = [0; 1];
        server_read.read_exact(&mut first).await?;
        state.held.notify_one();
        state.released.notified().await;
        client_write.write_all(&first).await?;
        tokio::io::copy(&mut server_read, &mut client_write).await?;
        Ok(())
    }
}

/// A proxy to the homeserver that counts the sync requests made on the
/// backend's own state connection and can hold every sync request without
/// answering, and passes everything else on. It has no well-known file, so
/// that a client that looks for one stays with it.
struct SyncProxy {
    url: String,
    counts: std::sync::Arc<SyncProxyCounts>,
}

#[derive(Default)]
struct SyncProxyCounts {
    /// Sync requests on the backend's state connection.
    state: std::sync::atomic::AtomicUsize,
    /// Whether sync requests are held.
    hold: std::sync::atomic::AtomicBool,
    /// Sync requests held.
    held: std::sync::atomic::AtomicUsize,
}

impl SyncProxy {
    async fn start(homeserver: &str) -> Self {
        let upstream = url::Url::parse(homeserver).expect("the homeserver's URL");
        let upstream = format!(
            "{}:{}",
            upstream.host_str().expect("the homeserver's host"),
            upstream
                .port_or_known_default()
                .expect("the homeserver's port")
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port for the proxy");
        let proxy = Self {
            url: format!(
                "http://{}",
                listener.local_addr().expect("the proxy's port")
            ),
            counts: Default::default(),
        };
        let counts = proxy.counts.clone();
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                tokio::spawn(Self::relay(client, upstream.clone(), counts.clone()));
            }
        });
        proxy
    }

    /// The sync requests made on the backend's state connection so far.
    fn count(&self) -> usize {
        self.counts.state.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Holds every sync request from now on, without an answer.
    fn hold_syncs(&self) {
        self.counts
            .hold
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// The sync requests held so far.
    fn held(&self) -> usize {
        self.counts.held.load(std::sync::atomic::Ordering::SeqCst)
    }

    async fn relay(
        mut client: tokio::net::TcpStream,
        upstream: String,
        counts: std::sync::Arc<SyncProxyCounts>,
    ) -> std::io::Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let mut request = Vec::new();
        let mut buffer = [0; 8192];
        let head_end = loop {
            if let Some(at) = request.windows(4).position(|w| w == b"\r\n\r\n") {
                break at + 4;
            }
            let read = client.read(&mut buffer).await?;
            if read == 0 {
                return Ok(());
            }
            request.extend_from_slice(&buffer[..read]);
        };
        let head = String::from_utf8_lossy(&request[..head_end]).to_ascii_lowercase();
        if head.starts_with("get /.well-known/") {
            let body = r#"{"errcode":"M_NOT_FOUND"}"#;
            let response = format!(
                "HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            return client.write_all(response.as_bytes()).await;
        }
        // The whole body, to see which connection a sync request is for.
        let length = head
            .lines()
            .find_map(|line| line.strip_prefix("content-length:"))
            .and_then(|value| value.trim().parse::<usize>().ok())
            .unwrap_or(0);
        while request.len() < head_end + length {
            let read = client.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
        }
        let body = String::from_utf8_lossy(&request[head_end..]);
        let sync = head.contains("/sync");
        if sync && body.contains(r#""conn_id":"dirac-state""#) {
            counts
                .state
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
        if sync && counts.hold.load(std::sync::atomic::Ordering::SeqCst) {
            counts
                .held
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            // No answer: the connection stays open until the client gives up.
            while client.read(&mut buffer).await? > 0 {}
            return Ok(());
        }
        let line_end = request
            .windows(2)
            .position(|w| w == b"\r\n")
            .expect("the request line");
        let mut server = tokio::net::TcpStream::connect(&upstream).await?;
        server.write_all(&request[..line_end]).await?;
        server.write_all(b"\r\nConnection: close").await?;
        server.write_all(&request[line_end..]).await?;
        tokio::io::copy_bidirectional(&mut client, &mut server).await?;
        Ok(())
    }
}

/// What the upload gate does with the uploads that reach it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Uploads {
    /// To the homeserver.
    Pass,
    /// Taken in and never answered, until the gate is told to cut them.
    Hold,
    /// Answered with this status, as the homeserver might.
    Answer(u16),
}

/// A reverse proxy in front of the homeserver that passes everything but
/// uploads, which it holds, answers or passes as it is told, and sync
/// requests, which it can hold back. Like `KeyQueryHold`, it has the
/// homeserver close each connection after one request, and no well-known
/// file.
#[derive(Clone)]
struct UploadGate {
    url: String,
    mode: Arc<std::sync::Mutex<Uploads>>,
    /// Uploads held so far.
    held: tokio::sync::watch::Sender<u32>,
    /// Bumped to cut every held upload.
    cut: tokio::sync::watch::Sender<u32>,
    /// Held uploads that their client gave up on.
    abandoned: tokio::sync::watch::Sender<u32>,
    /// Uploads passed to the homeserver.
    passed: Arc<std::sync::atomic::AtomicU32>,
    /// Whether sync requests wait before they are passed.
    syncs_held: tokio::sync::watch::Sender<bool>,
    /// Whether requests that send an event to a room wait before they are
    /// passed.
    sends_held: tokio::sync::watch::Sender<bool>,
    /// Whether the backup key's secret is refused when a client saves it to
    /// recovery.
    backup_key_refused: Arc<std::sync::atomic::AtomicBool>,
    backup_secret_held: tokio::sync::watch::Sender<bool>,
    /// Whether verification messages to devices wait before they are
    /// passed, and how many waited so far.
    verification_held: tokio::sync::watch::Sender<bool>,
    verification_waited: tokio::sync::watch::Sender<u32>,
    /// Whether encrypted messages to devices, room keys among them, are
    /// answered as sent but kept here, and those kept so far.
    keys_kept: Arc<std::sync::atomic::AtomicBool>,
    kept: Arc<std::sync::Mutex<Vec<Vec<u8>>>>,
    /// Whether the room keys of one room or one message are answered as not
    /// in the backup.
    single_keys_refused: Arc<std::sync::atomic::AtomicBool>,
    /// Whether requests for every room key of a backup wait before they are
    /// passed.
    whole_backup_held: tokio::sync::watch::Sender<bool>,
    /// The backup versions every room key was asked for of, in order.
    whole_backup_asked: tokio::sync::watch::Sender<Vec<String>>,
    /// What the gate answers for the homeserver's account management
    /// metadata, as status and body, instead of passing the request.
    auth_metadata: Arc<std::sync::Mutex<Option<(u16, String)>>>,
}

impl UploadGate {
    async fn start(homeserver: &str) -> Self {
        let upstream = url::Url::parse(homeserver).expect("the homeserver's URL");
        let upstream = format!(
            "{}:{}",
            upstream.host_str().expect("the homeserver's host"),
            upstream
                .port_or_known_default()
                .expect("the homeserver's port")
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port for the gate");
        let gate = Self {
            url: format!("http://{}", listener.local_addr().expect("the gate's port")),
            mode: Arc::new(std::sync::Mutex::new(Uploads::Pass)),
            held: tokio::sync::watch::channel(0).0,
            cut: tokio::sync::watch::channel(0).0,
            abandoned: tokio::sync::watch::channel(0).0,
            passed: Default::default(),
            syncs_held: tokio::sync::watch::channel(false).0,
            sends_held: tokio::sync::watch::channel(false).0,
            backup_key_refused: Default::default(),
            backup_secret_held: tokio::sync::watch::channel(false).0,
            verification_held: tokio::sync::watch::channel(false).0,
            verification_waited: tokio::sync::watch::channel(0).0,
            keys_kept: Default::default(),
            kept: Default::default(),
            single_keys_refused: Default::default(),
            whole_backup_held: tokio::sync::watch::channel(false).0,
            whole_backup_asked: tokio::sync::watch::channel(Vec::new()).0,
            auth_metadata: Default::default(),
        };
        let relay = gate.clone();
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let relay = relay.clone();
                let upstream = upstream.clone();
                tokio::spawn(async move { relay.relay(client, &upstream).await });
            }
        });
        gate
    }

    fn set(&self, mode: Uploads) {
        *self.mode.lock().unwrap() = mode;
    }

    /// Refuses the backup key's secret when a client saves it to recovery,
    /// or passes it again.
    fn refuse_backup_key(&self, refused: bool) {
        self.backup_key_refused
            .store(refused, std::sync::atomic::Ordering::SeqCst);
    }

    /// Waits until `count` uploads have been held in all.
    async fn wait_held(&self, count: u32) {
        let mut held = self.held.subscribe();
        tokio::time::timeout(support::PATIENCE, held.wait_for(|held| *held >= count))
            .await
            .expect("timed out waiting for an upload to be held")
            .expect("the gate is there");
    }

    /// Waits until the client has given up on `count` held uploads in all.
    async fn wait_abandoned(&self, count: u32) {
        let mut abandoned = self.abandoned.subscribe();
        tokio::time::timeout(
            support::PATIENCE,
            abandoned.wait_for(|abandoned| *abandoned >= count),
        )
        .await
        .expect("timed out waiting for the client to give up an upload")
        .expect("the gate is there");
    }

    /// Ends the connections of the uploads held so far.
    fn cut_held(&self) {
        self.cut.send_modify(|cut| *cut += 1);
    }

    /// Holds sync requests back, or lets them and the held ones through.
    fn hold_syncs(&self, held: bool) {
        self.syncs_held.send_replace(held);
    }

    /// Holds requests that send an event to a room back, or lets them and
    /// the held ones through.
    fn hold_sends(&self, held: bool) {
        self.sends_held.send_replace(held);
    }

    /// Holds verification messages to devices back, or lets them and the
    /// held ones through.
    fn hold_verification(&self, held: bool) {
        self.verification_held.send_replace(held);
    }

    /// Keeps encrypted messages to devices, answering them as sent.
    fn keep_keys(&self) {
        self.keys_kept
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Passes the encrypted messages to devices kept so far, and those that
    /// follow. Says how many were kept.
    async fn pass_keys(&self, upstream: &str) -> usize {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        self.keys_kept
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let kept = std::mem::take(&mut *self.kept.lock().unwrap());
        let upstream = url::Url::parse(upstream).expect("the homeserver's URL");
        let address = format!(
            "{}:{}",
            upstream.host_str().expect("the homeserver's host"),
            upstream
                .port_or_known_default()
                .expect("the homeserver's port")
        );
        for request in &kept {
            let mut server = tokio::net::TcpStream::connect(&address)
                .await
                .expect("the homeserver");
            server.write_all(request).await.expect("the kept message");
            let mut answer = Vec::new();
            server.read_to_end(&mut answer).await.expect("an answer");
            assert!(
                answer.starts_with(b"HTTP/1.1 200"),
                "{}",
                String::from_utf8_lossy(&answer)
            );
        }
        kept.len()
    }

    /// Waits until `count` verification messages have been held in all.
    async fn wait_verification_held(&self, count: u32) {
        let mut waited = self.verification_waited.subscribe();
        tokio::time::timeout(support::PATIENCE, waited.wait_for(|n| *n >= count))
            .await
            .expect("verification messages to be held")
            .expect("the gate");
    }

    fn passed(&self) -> u32 {
        self.passed.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Answers the homeserver's account management metadata with this status
    /// and body, or passes it again.
    fn answer_auth_metadata(&self, answer: Option<(u16, Value)>) {
        *self.auth_metadata.lock().unwrap() =
            answer.map(|(status, body)| (status, body.to_string()));
    }

    /// Answers requests for the room keys of one room or one message from
    /// the backup as if it held none, or passes them again.
    fn refuse_single_keys(&self, refused: bool) {
        self.single_keys_refused
            .store(refused, std::sync::atomic::Ordering::SeqCst);
    }

    /// Holds requests for every room key of a backup back, or lets them and
    /// the held ones through.
    fn hold_whole_backup(&self, held: bool) {
        self.whole_backup_held.send_replace(held);
    }

    fn hold_backup_secret(&self, held: bool) {
        self.backup_secret_held.send_replace(held);
    }

    /// The backup versions every room key was asked for of so far.
    fn whole_backup_asked(&self) -> Vec<String> {
        self.whole_backup_asked.borrow().clone()
    }

    /// Waits until every room key of a backup has been asked for `count`
    /// times in all, and returns the versions asked for.
    async fn wait_whole_backup_asked(&self, count: usize) -> Vec<String> {
        let mut asked = self.whole_backup_asked.subscribe();
        tokio::time::timeout(
            support::PATIENCE,
            asked.wait_for(|asked| asked.len() >= count),
        )
        .await
        .unwrap_or_else(|_| panic!("every key of a backup asked for {count} times"))
        .expect("the gate")
        .clone()
    }

    async fn relay(self, mut client: tokio::net::TcpStream, upstream: &str) -> std::io::Result<()> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let mut head = Vec::new();
        let mut buffer = [0; 8192];
        while !head.windows(4).any(|w| w == b"\r\n\r\n") {
            let read = client.read(&mut buffer).await?;
            if read == 0 {
                return Ok(());
            }
            head.extend_from_slice(&buffer[..read]);
        }
        let line = head.split(|b| *b == b'\r').next().unwrap_or_default();
        let answer = async |client: &mut tokio::net::TcpStream, status: &str, body: &str| {
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n\
                 Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            client.write_all(response.as_bytes()).await
        };
        if line.starts_with(b"GET /.well-known/") {
            return answer(&mut client, "404 Not Found", r#"{"errcode":"M_NOT_FOUND"}"#).await;
        }
        let has = |part: &[u8]| line.windows(part.len()).any(|w| w == part);
        if self
            .backup_key_refused
            .load(std::sync::atomic::Ordering::SeqCst)
            && line.starts_with(b"PUT ")
            && has(b"/account_data/m.megolm_backup.v1")
        {
            // A refusal the client does not try again, as it would a 500.
            let body = r#"{"errcode":"M_FORBIDDEN","error":"refused by the test gate"}"#;
            return answer(&mut client, "403 Forbidden", body).await;
        }
        let upload = line.starts_with(b"POST ") && has(b"/media/") && has(b"/upload");
        if upload {
            let mode = *self.mode.lock().unwrap();
            match mode {
                Uploads::Pass => {
                    self.passed
                        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                }
                Uploads::Hold => {
                    let mut cut = self.cut.subscribe();
                    cut.mark_unchanged();
                    self.held.send_modify(|held| *held += 1);
                    // Takes the file in and never answers.
                    let drain = async {
                        while client.read(&mut buffer).await.unwrap_or(0) > 0 {}
                        // The client closed the connection.
                        self.abandoned.send_modify(|abandoned| *abandoned += 1);
                        std::future::pending::<()>().await;
                    };
                    tokio::select! {
                        _ = drain => {}
                        _ = cut.changed() => {}
                    }
                    return Ok(());
                }
                Uploads::Answer(status) => {
                    let (status, body) = match status {
                        413 => (
                            "413 Payload Too Large",
                            r#"{"errcode":"M_TOO_LARGE","error":"refused by the test gate"}"#,
                        ),
                        _ => (
                            "503 Service Unavailable",
                            r#"{"errcode":"M_UNKNOWN","error":"down for the test"}"#,
                        ),
                    };
                    return answer(&mut client, status, body).await;
                }
            }
        }
        if line.starts_with(b"GET ") && has(b"/auth_metadata") {
            let mocked = self.auth_metadata.lock().unwrap().clone();
            if let Some((status, body)) = mocked {
                let status = match status {
                    200 => "200 OK",
                    503 => "503 Service Unavailable",
                    _ => "404 Not Found",
                };
                return answer(&mut client, status, &body).await;
            }
        }
        if line.starts_with(b"GET ") && has(b"/room_keys/keys") {
            let line = String::from_utf8_lossy(line);
            let path = line.split(' ').nth(1).unwrap_or_default();
            let after = path.split("/room_keys/keys").nth(1).unwrap_or_default();
            if after.starts_with('/') {
                if self
                    .single_keys_refused
                    .load(std::sync::atomic::Ordering::SeqCst)
                {
                    let body = r#"{"errcode":"M_NOT_FOUND","error":"refused by the test gate"}"#;
                    return answer(&mut client, "404 Not Found", body).await;
                }
            } else {
                let version = after
                    .split(['?', '&'])
                    .find_map(|part| part.strip_prefix("version="))
                    .unwrap_or_default()
                    .to_owned();
                self.whole_backup_asked
                    .send_modify(|asked| asked.push(version));
                let mut held = self.whole_backup_held.subscribe();
                if held.wait_for(|held| !*held).await.is_err() {
                    return Ok(());
                }
            }
        }
        if line.starts_with(b"GET ") && has(b"/account_data/m.megolm_backup.v1") {
            let mut held = self.backup_secret_held.subscribe();
            if held.wait_for(|held| !*held).await.is_err() {
                return Ok(());
            }
        }
        if has(b"/sync") {
            let mut held = self.syncs_held.subscribe();
            if held.wait_for(|held| !*held).await.is_err() {
                return Ok(());
            }
        }
        if line.starts_with(b"PUT ") && has(b"/send/") {
            let mut held = self.sends_held.subscribe();
            if held.wait_for(|held| !*held).await.is_err() {
                return Ok(());
            }
        }
        if self.keys_kept.load(std::sync::atomic::Ordering::SeqCst)
            && line.starts_with(b"PUT ")
            && has(b"/sendToDevice/m.room.encrypted/")
        {
            let end = head
                .windows(4)
                .position(|w| w == b"\r\n\r\n")
                .expect("the end of the head")
                + 4;
            let length = String::from_utf8_lossy(&head[..end])
                .lines()
                .find_map(|header| {
                    let (name, value) = header.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().ok())
                        .flatten()
                })
                .expect("the length of the message");
            while head.len() < end + length {
                let read = client.read(&mut buffer).await?;
                if read == 0 {
                    return Ok(());
                }
                head.extend_from_slice(&buffer[..read]);
            }
            let line_end = head
                .windows(2)
                .position(|w| w == b"\r\n")
                .expect("the request line");
            let mut kept = head[..line_end].to_vec();
            kept.extend_from_slice(b"\r\nConnection: close");
            kept.extend_from_slice(&head[line_end..]);
            self.kept.lock().unwrap().push(kept);
            return answer(&mut client, "200 OK", "{}").await;
        }
        if line.starts_with(b"PUT ") && has(b"/sendToDevice/m.key.verification.") {
            let mut held = self.verification_held.subscribe();
            if *held.borrow_and_update() {
                self.verification_waited.send_modify(|n| *n += 1);
                if held.wait_for(|held| !*held).await.is_err() {
                    return Ok(());
                }
            }
        }
        let mut server = tokio::net::TcpStream::connect(upstream).await?;
        let end = head
            .windows(2)
            .position(|w| w == b"\r\n")
            .expect("the request line");
        let mut close = head[..end].to_vec();
        close.extend_from_slice(b"\r\nConnection: close");
        close.extend_from_slice(&head[end..]);
        server.write_all(&close).await?;
        tokio::io::copy_bidirectional(&mut client, &mut server).await?;
        Ok(())
    }
}

/// The attachment items of a timeline replica with this file name.
fn attachments<'a>(list: &'a [Value], filename: &str) -> Vec<&'a Value> {
    list.iter()
        .filter(|item| {
            item["kind"] == "event"
                && item["body"]["t"] == "message"
                && (item["body"]["content"]["filename"] == filename
                    || item["body"]["content"]["body"] == filename)
        })
        .collect()
}

fn attachment(
    room_id: &str,
    focus: Focus,
    file: &str,
    filename: &str,
    content: Value,
) -> SendAttachmentParams {
    SendAttachmentParams {
        room_id: room_id.to_owned(),
        focus,
        show_hidden: false,
        file: FileRef {
            id: file.to_owned(),
        },
        filename: filename.to_owned(),
        mime_type: "image/png".to_owned(),
        content,
        thumbnail: None,
        reply_to: None,
        txn_id: None,
        direct: None,
    }
}

/// A file large enough that its upload takes a moment.
fn some_bytes(len: usize, seed: u8) -> Vec<u8> {
    (0..len)
        .map(|i| (i as u8).wrapping_mul(31) ^ seed)
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn attachments_go_through_the_send_queue() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Bob of `two_accounts_talk_and_survive_a_restart`, who only ever looks
    // at the rooms of that test by their IDs.
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let gate = UploadGate::start(&homeserver).await;
    let dir = data_dir("uploads");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let bob = login(&mut ui, &gate.url, &accounts[1]).await;
    // The index below takes in nothing until the account has its choice.
    stored_index_choice(&mut ui, &bob, true).await;

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&bob),
            CreateRoomParams {
                request: json!({
                    "name": "Darkroom",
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
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    ui.wait(rooms, "the new room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    let text = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    ui.request::<p::TimelineSend>(Some(&bob), text("the negatives"))
        .await;
    let root_id = ui
        .wait(timeline, "the thread's first message", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "the negatives")
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        })
        .await;
    let thread = Focus::Thread {
        root_id: root_id.clone(),
    };
    let extra = json!({
        "info": { "w": 3, "h": 2, "xyz.amorgan.blurhash": "LEHV6nWB2yk8" },
        "page.dirac.test": "kept",
        "m.mentions": {},
    });

    // An upload the homeserver never answers is cut off by the app closing.
    // The local echo shows the file from the device, and how far it got.
    gate.set(Uploads::Hold);
    host.put_file("first", some_bytes(4 * 1024 * 1024, 1));
    ui.request::<p::TimelineSendAttachment>(
        Some(&bob),
        attachment(
            &room_id,
            thread.clone(),
            "first",
            "first.png",
            extra.clone(),
        ),
    )
    .await;
    gate.wait_held(1).await;
    let thread_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&bob),
            TimelineParams {
                room_id: room_id.clone(),
                focus: thread.clone(),
                show_hidden: false,
            },
        )
        .await;
    let local = ui
        .wait(thread_timeline, "the local echo of the file", |r| {
            let echo = *attachments(&r.list, "first.png").first()?;
            let url = echo["body"]["content"]["url"].as_str()?;
            (url.starts_with("mxc://send-queue.localhost/")
                && echo["body"]["content"]["page.dirac.test"] == "kept"
                && echo["sendState"]["t"] == "pending")
                .then(|| url.to_owned())
        })
        .await;
    // Its file comes from the device, also when a thumbnail is asked for.
    let local = matrix_sdk::ruma::OwnedMxcUri::from(local);
    for format in [
        MediaFormat::File,
        MediaFormat::Thumbnail(matrix_sdk::media::MediaThumbnailSettings::new(
            800u32.into(),
            600u32.into(),
        )),
    ] {
        let served = backend
            .media_content(
                &bob,
                &MediaRequestParameters {
                    source: MediaSource::Plain(local.clone()),
                    format,
                },
            )
            .await
            .expect("the queued file is served");
        assert!(
            served == some_bytes(4 * 1024 * 1024, 1),
            "the file as queued"
        );
    }
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    // The held upload is left hanging, as the closed app would leave it: in
    // this process the old client lives on and would try again otherwise.
    gate.set(Uploads::Pass);

    // The next start sends it, once, into the thread, with its fields.
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let thread_timeline = ui
        .subscribe::<p::Timeline>(
            Some(&bob),
            TimelineParams {
                room_id: room_id.clone(),
                focus: thread.clone(),
                show_hidden: false,
            },
        )
        .await;
    let sent = ui
        .wait(
            thread_timeline,
            "the file to be sent after the restart",
            |r| {
                let sent = *attachments(&r.list, "first.png").first()?;
                sent["eventId"].is_string().then(|| sent.clone())
            },
        )
        .await;
    let content = &sent["body"]["content"];
    let url = content["file"]["url"].as_str().expect("an encrypted file");
    assert!(!url.starts_with("mxc://send-queue.localhost/"), "{content}");
    assert_eq!(content["info"]["w"], 3, "{content}");
    assert_eq!(content["info"]["xyz.amorgan.blurhash"], "LEHV6nWB2yk8");
    assert_eq!(content["info"]["mimetype"], "image/png");
    assert_eq!(content["page.dirac.test"], "kept");
    assert_eq!(content["m.relates_to"]["rel_type"], "m.thread");
    assert_eq!(content["m.relates_to"]["event_id"], root_id.as_str());
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    ui.wait(thread_timeline, "the file to be there once", |r| {
        (attachments(&r.list, "first.png").len() == 1).then_some(())
    })
    .await;
    assert_eq!(gate.passed(), 1, "the file went up once after the restart");

    // A homeserver that is down stops the room's queue, and it starts again
    // by itself once the homeserver is back.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    gate.set(Uploads::Answer(503));
    host.put_file("second", some_bytes(1024, 2));
    ui.request::<p::TimelineSendAttachment>(
        Some(&bob),
        attachment(&room_id, Focus::Live, "second", "second.png", extra.clone()),
    )
    .await;
    ui.wait(timeline, "the upload to fail for now", |r| {
        let echo = *attachments(&r.list, "second.png").first()?;
        (echo["sendState"]["t"] == "failed" && echo["sendState"]["recoverable"] == true)
            .then_some(())
    })
    .await;
    gate.set(Uploads::Pass);
    ui.wait(
        timeline,
        "the file to go out once the homeserver is back",
        |r| {
            let sent = *attachments(&r.list, "second.png").first()?;
            sent["eventId"].is_string().then_some(())
        },
    )
    .await;

    // Canceling an upload under way stops it; nothing reaches the room.
    gate.set(Uploads::Hold);
    host.put_file("third", some_bytes(1024 * 1024, 3));
    ui.request::<p::TimelineSendAttachment>(
        Some(&bob),
        attachment(&room_id, Focus::Live, "third", "third.png", extra.clone()),
    )
    .await;
    gate.wait_held(2).await;
    let item_id = ui
        .wait(timeline, "the third file's local echo", |r| {
            attachments(&r.list, "third.png")
                .first()
                .and_then(|echo| echo["id"].as_str().map(str::to_owned))
        })
        .await;
    ui.request::<p::TimelineCancel>(
        Some(&bob),
        ItemParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
        },
    )
    .await;
    ui.wait(timeline, "the cancelled file to be gone", |r| {
        attachments(&r.list, "third.png").is_empty().then_some(())
    })
    .await;
    gate.cut_held();
    gate.set(Uploads::Pass);

    // A file the homeserver refuses holds back what comes after it in the
    // room, until it is removed.
    gate.set(Uploads::Answer(413));
    host.put_file("fourth", some_bytes(1024, 4));
    ui.request::<p::TimelineSendAttachment>(
        Some(&bob),
        attachment(&room_id, Focus::Live, "fourth", "fourth.png", extra.clone()),
    )
    .await;
    ui.request::<p::TimelineSend>(Some(&bob), text("after the refused file"))
        .await;
    let item_id = ui
        .wait(timeline, "the refused file", |r| {
            let echo = *attachments(&r.list, "fourth.png").first()?;
            (echo["sendState"]["t"] == "failed" && echo["sendState"]["recoverable"] == false)
                .then(|| echo["id"].as_str().unwrap().to_owned())
        })
        .await;
    gate.set(Uploads::Pass);
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    ui.wait(timeline, "the text to wait behind the refused file", |r| {
        let (text, _) = *messages(&r.list)
            .iter()
            .find(|(_, body)| *body == "after the refused file")?;
        text["eventId"].is_null().then_some(())
    })
    .await;
    ui.request::<p::TimelineCancel>(
        Some(&bob),
        ItemParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
        },
    )
    .await;
    ui.wait(timeline, "the text to go out", |r| {
        let (text, _) = *messages(&r.list)
            .iter()
            .find(|(_, body)| *body == "after the refused file")?;
        text["eventId"].is_string().then_some(())
    })
    .await;

    // Nothing of the canceled or refused files reached the room: the
    // account's search index, which takes in all the room says, has the text
    // that came after them and not them.
    let said = indexed_bodies(&mut ui, &bob, &room_id, "after the refused file").await;
    for gone in ["third.png", "fourth.png"] {
        assert!(
            !said.iter().any(|body| body == gone),
            "{gone} is not in the room"
        );
    }

    // A file the device cannot keep goes up at once, with its progress, and
    // only its event is queued. Canceled while it goes up, nothing of it
    // reaches the room; let through, it is sent encrypted, once.
    let direct = |file: &str, filename: &str| SendAttachmentParams {
        direct: Some(format!("direct-{file}")),
        ..attachment(&room_id, Focus::Live, file, filename, extra.clone())
    };
    gate.set(Uploads::Hold);
    host.put_file("dropped", some_bytes(1024 * 1024, 7));
    let held = ui.start::<p::TimelineSendAttachment>(Some(&bob), direct("dropped", "dropped.png"));
    gate.wait_held(3).await;
    ui.request::<p::MediaCancelUpload>(
        Some(&bob),
        CancelUploadParams {
            progress: "direct-dropped".to_owned(),
        },
    )
    .await;
    let error = ui
        .answer::<p::TimelineSendAttachment>(held)
        .await
        .expect_err("the upload was cancelled");
    assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
    gate.cut_held();
    gate.set(Uploads::Pass);
    host.put_file("direct", some_bytes(1024 * 1024, 8));
    ui.request::<p::TimelineSendAttachment>(Some(&bob), direct("direct", "direct.png"))
        .await;
    let sent = ui
        .wait(timeline, "the direct file to be sent", |r| {
            let sent = *attachments(&r.list, "direct.png").first()?;
            sent["eventId"].is_string().then(|| sent.clone())
        })
        .await;
    assert!(
        sent["body"]["content"]["file"]["url"].is_string(),
        "an encrypted file: {sent}"
    );
    ui.until("the direct upload's progress", |ui| {
        ui.events
            .iter()
            .any(|(account, kind, data)| {
                account.as_deref() == Some(bob.as_str())
                    && kind == "uploadProgress"
                    && data["progress"] == "direct-direct"
                    && data["total"].as_u64() > Some(0)
                    && data["current"] == data["total"]
            })
            .then_some(())
    })
    .await;
    let said = indexed_bodies(&mut ui, &bob, &room_id, "direct.png").await;
    assert!(
        !said.iter().any(|body| body == "dropped.png"),
        "the cancelled direct file is not in the room"
    );

    // A room that turned encryption on while the app was closed, though this
    // device last saw it in the clear: a file that goes up straight away
    // waits for the next start's first sync, which tells, and goes up
    // encrypted. Until then nothing of it leaves the device.
    let plain_room = ui
        .request::<p::RoomCreate>(
            Some(&bob),
            CreateRoomParams {
                request: json!({ "name": "Contact sheet" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    ui.wait(rooms, "the plain room", |r| {
        r.keyed.get(&plain_room).map(|_| ())
    })
    .await;
    let plain_timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&plain_room))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&bob),
        SendParams {
            room_id: plain_room.clone(),
            ..text("in the clear")
        },
    )
    .await;
    ui.wait(plain_timeline, "the message in the clear", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, body)| *body == "in the clear" && item["eventId"].is_string())
            .map(|_| ())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    gate.hold_syncs(true);
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    ui.request::<p::RawRequest>(
        Some(&bob),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!("/_matrix/client/v3/rooms/{plain_room}/state/m.room.encryption/"),
            query: None,
            body: Some(json!({ "algorithm": "m.megolm.v1.aes-sha2" })),
        },
    )
    .await;
    let passed = gate.passed();
    host.put_file("late", some_bytes(256 * 1024, 9));
    let late = ui.start::<p::TimelineSendAttachment>(
        Some(&bob),
        SendAttachmentParams {
            direct: Some("direct-late".to_owned()),
            ..attachment(&plain_room, Focus::Live, "late", "late.png", extra.clone())
        },
    );
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    // Before the first sync the device knows the room must be encrypted
    // from its own write of the encryption: the file is decided at its last
    // moment and may go up already, encrypted, never in clear and never
    // twice (checked below once it is sent). Holding it until the first
    // sync was this check's way to the same end before.
    assert!(
        gate.passed() <= passed + 1,
        "at most the one file goes up before the first sync"
    );
    gate.hold_syncs(false);
    ui.answer::<p::TimelineSendAttachment>(late)
        .await
        .expect("the late file is sent");
    let plain_timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&plain_room))
        .await;
    let sent = ui
        .wait(plain_timeline, "the late file to be sent", |r| {
            let sent = *attachments(&r.list, "late.png").first()?;
            sent["eventId"].is_string().then(|| sent.clone())
        })
        .await;
    assert!(
        sent["body"]["content"]["file"]["url"].is_string()
            && sent["body"]["content"]["url"].is_null(),
        "an encrypted file: {sent}"
    );
    assert_eq!(gate.passed(), passed + 1, "the file went up once");
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;

    // A file handed over twice at once under the transaction ID the caller
    // chose (as when a restart and another tab take the same submission up)
    // goes up and is queued once: the other call hears that the room's
    // queue has it already. Another message under that ID is refused, and
    // the ID is its room's own: calling it back from another room calls
    // nothing back here. Its event is held on its way meanwhile.
    gate.hold_sends(true);
    let txn_id = format!(
        "dirac-twice-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    let chosen = |file: &str| SendAttachmentParams {
        txn_id: Some(txn_id.clone()),
        ..direct(file, "twice.png")
    };
    host.put_file("twice-a", some_bytes(256 * 1024, 9));
    host.put_file("twice-b", some_bytes(256 * 1024, 9));
    let passed = gate.passed();
    let first = ui.start::<p::TimelineSendAttachment>(Some(&bob), chosen("twice-a"));
    let second = ui.start::<p::TimelineSendAttachment>(Some(&bob), chosen("twice-b"));
    let first = ui
        .answer::<p::TimelineSendAttachment>(first)
        .await
        .expect("the first call");
    let second = ui
        .answer::<p::TimelineSendAttachment>(second)
        .await
        .expect("the second call");
    assert_eq!(
        (first.txn_id.as_str(), second.txn_id.as_str()),
        (txn_id.as_str(), txn_id.as_str())
    );
    assert!(
        first.already != second.already,
        "one call queued the file: {first:?}, {second:?}"
    );
    assert_eq!(gate.passed(), passed + 1, "the file went up once");
    let other = ui.start::<p::TimelineSend>(
        Some(&bob),
        SendParams {
            txn_id: Some(txn_id.clone()),
            ..text("not the file")
        },
    );
    let error = ui
        .answer::<p::TimelineSend>(other)
        .await
        .expect_err("another message under the ID is refused");
    assert_eq!(error.code, ErrorCode::BadRequest, "{error:?}");
    let elsewhere = ui.start::<p::TimelineCancel>(
        Some(&bob),
        ItemParams {
            room_id: plain_room.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: txn_id.clone(),
        },
    );
    ui.answer::<p::TimelineCancel>(elsewhere)
        .await
        .expect_err("the other room has nothing under the ID");
    gate.hold_sends(false);
    let echoes = ui
        .wait(timeline, "the file sent under the chosen ID", |r| {
            let all = attachments(&r.list, "twice.png");
            all.iter()
                .any(|item| item["eventId"].is_string())
                .then_some(all.len())
        })
        .await;
    assert_eq!(echoes, 1, "one message in the timeline");

    // A session that ends while the account stays takes what it queued
    // with it: signing in again on the same stores sends none of it, and
    // its files are gone from the device.
    gate.set(Uploads::Hold);
    host.put_file("fifth", some_bytes(1024 * 1024, 5));
    ui.request::<p::TimelineSendAttachment>(
        Some(&bob),
        attachment(&room_id, Focus::Live, "fifth", "fifth.png", extra.clone()),
    )
    .await;
    gate.wait_held(4).await;
    // And a file going up straight away, past the queue.
    host.put_file("sixth", some_bytes(1024 * 1024, 6));
    let sixth = ui.start::<p::TimelineSendAttachment>(Some(&bob), direct("sixth", "sixth.png"));
    gate.wait_held(5).await;
    let abandoned = *gate.abandoned.borrow();
    let fifth = ui
        .wait(timeline, "the fifth file's local echo", |r| {
            let echo = *attachments(&r.list, "fifth.png").first()?;
            let url = echo["body"]["content"]["url"].as_str()?;
            url.starts_with("mxc://send-queue.localhost/")
                .then(|| matrix_sdk::ruma::OwnedMxcUri::from(url.to_owned()))
        })
        .await;
    let accounts_stream = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let slot = ui.replica(accounts_stream).keyed[&bob]["slot"]
        .as_str()
        .expect("the account's slot")
        .to_owned();
    ui.request::<p::AuthLogout>(Some(&bob), Empty {}).await;
    // Both uploads stopped: nothing more of either leaves the device.
    gate.wait_abandoned(abandoned + 2).await;
    let error = ui
        .answer::<p::TimelineSendAttachment>(sixth)
        .await
        .expect_err("the direct upload was stopped");
    assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
    let stores = matrix_sdk::Client::builder()
        .homeserver_url(&homeserver)
        .sqlite_store(dir.join("stores").join(&slot), None)
        .build()
        .await
        .expect("the account's stores open");
    let unsent = stores
        .state_store()
        .load_rooms_with_unsent_requests()
        .await
        .expect("the send queue is readable");
    assert!(unsent.is_empty(), "nothing is left queued: {unsent:?}");
    let kept = stores
        .media_store()
        .lock()
        .await
        .expect("the media store opens")
        .get_media_content(&MediaRequestParameters {
            source: MediaSource::Plain(fifth),
            format: MediaFormat::File,
        })
        .await
        .expect("the media store is readable");
    assert!(kept.is_none(), "the queued file is gone from the device");
    drop(stores);

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Files named `name` anywhere under `dir`.
fn files_named(dir: &std::path::Path, name: &str) -> Vec<std::path::PathBuf> {
    let mut found = Vec::new();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return found;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(files_named(&path, name));
        } else if path.file_name().is_some_and(|n| n == name) {
            found.push(path);
        }
    }
    found
}

/// The bodies a search finds, newest first, once they are what `want`
/// says: the index takes in what arrives a moment after it arrives.
async fn search_until(
    ui: &mut Ui,
    account: &str,
    filter: p::search::SearchFilter,
    want: &[&str],
    what: &str,
) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let page = ui
            .request::<p::SearchMessages>(
                Some(account),
                p::search::SearchParams {
                    filter: filter.clone(),
                    order: p::search::SearchOrder::Newest,
                    limit: 50,
                    cursor: None,
                },
            )
            .await;
        let bodies: Vec<&str> = page
            .results
            .iter()
            .map(|hit| hit.event["content"]["body"].as_str().unwrap_or_default())
            .collect();
        if bodies == want {
            return page.results.iter().map(|hit| hit.event.clone()).collect();
        }
        if tokio::time::Instant::now() > deadline {
            panic!("timed out waiting for {what}: found {bodies:?}, want {want:?}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

/// The bodies of a room's messages in the account's search index, newest
/// first, once the index has `last`.
/// Hands the account the app's stored choice to index, as the UI does for
/// every account; until then it indexes nothing.
async fn stored_index_choice(ui: &mut Ui, account: &str, enabled: bool) {
    ui.request::<p::SearchSetIndexing>(
        Some(account),
        p::search::SetIndexingParams {
            enabled,
            only_if_unset: true,
        },
    )
    .await;
}

async fn indexed_bodies(ui: &mut Ui, account: &str, room_id: &str, last: &str) -> Vec<String> {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let page = ui
            .request::<p::SearchMessages>(
                Some(account),
                p::search::SearchParams {
                    filter: p::search::SearchFilter {
                        rooms: vec![room_id.to_owned()],
                        ..Default::default()
                    },
                    order: p::search::SearchOrder::Newest,
                    limit: 100,
                    cursor: None,
                },
            )
            .await;
        let bodies: Vec<String> = page
            .results
            .iter()
            .filter_map(|hit| hit.event["content"]["body"].as_str().map(str::to_owned))
            .collect();
        if bodies.iter().any(|body| body == last) {
            return bodies;
        }
        if tokio::time::Instant::now() > deadline {
            panic!("timed out waiting for {last:?} in the index: found {bodies:?}");
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

/// What the index holds of a room picked for its history, as the index's
/// state says: its message count, and whether its history is complete.
fn room_indexed(state: &Value, room_id: &str) -> Option<(u64, bool)> {
    let room = state["rooms"]
        .as_array()?
        .iter()
        .find(|room| room["roomId"] == room_id)?;
    Some((room["messages"].as_u64()?, room["history"] == "complete"))
}

/// The app stops, at moments the test does not choose, while the search
/// index fetches the history of a large encrypted room from a homeserver
/// that takes a while over each page, and starts again: a page of history
/// is almost always on its way then. Each start keeps
/// everything the index held of the room, and fetching goes on from where
/// it was, to the room's first message, each counted once. Says how many
/// stops lost the room's index, for the record.
#[tokio::test(flavor = "multi_thread")]
async fn stopping_while_history_is_fetched_keeps_the_room_index() {
    const TOTAL: u64 = 2500;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 15, "this test needs a fifteenth account");
    let account = &accounts[14];
    // Another device of the account writes the room's history first. A
    // rate limit is waited out.
    let http = matrix_sdk::reqwest::Client::new();
    let call =
        |method: matrix_sdk::reqwest::Method, path: String, token: Option<String>, body: Value| {
            let mut request = http
                .request(method, format!("{homeserver}/_matrix/client/v3{path}"))
                .header("Content-Type", "application/json")
                .body(body.to_string());
            if let Some(token) = token {
                request = request.bearer_auth(token);
            }
            async move {
                loop {
                    let answer = request.try_clone().unwrap().send().await.unwrap();
                    let status = answer.status().as_u16();
                    let body: Value = serde_json::from_slice(&answer.bytes().await.unwrap())
                        .unwrap_or(Value::Null);
                    if status == 429 {
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        continue;
                    }
                    assert_eq!(status, 200, "{path}: {body}");
                    return body;
                }
            }
        };
    let session = call(
        matrix_sdk::reqwest::Method::POST,
        "/login".to_owned(),
        None,
        json!({
            "type": "m.login.password",
            "identifier": { "type": "m.id.user", "user": account.user },
            "password": account.password,
        }),
    )
    .await;
    let token = session["access_token"].as_str().unwrap().to_owned();
    let created = call(
        matrix_sdk::reqwest::Method::POST,
        "/createRoom".to_owned(),
        Some(token.clone()),
        json!({
            "name": "Logbook",
            "preset": "private_chat",
            "initial_state": [{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }],
        }),
    )
    .await;
    let room_id = created["room_id"].as_str().unwrap().to_owned();
    let run = dirac_core::util::random_id();
    let send = |n: u64| {
        call(
            matrix_sdk::reqwest::Method::PUT,
            format!(
                "/rooms/{}/send/m.room.message/stop-{run}-{n}",
                urlencoding(&room_id)
            ),
            Some(token.clone()),
            json!({ "msgtype": "m.text", "body": format!("Logbook entry {n}") }),
        )
    };
    for first in (1..=TOTAL).step_by(25) {
        futures_util::future::join_all((first..(first + 25).min(TOTAL + 1)).map(&send)).await;
    }

    let proxy = Proxy::start(&homeserver, |request| {
        if request.method == "GET"
            && request.path.ends_with("/messages")
            && request.query.contains("limit=100")
        {
            Verdict::Hold(std::time::Duration::from_millis(300))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("search-stops");
    let mut backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, account).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.unsubscribe(rooms);
    let mut index = ui
        .subscribe::<p::SearchIndexStream>(Some(&me), Empty {})
        .await;
    stored_index_choice(&mut ui, &me, true).await;
    ui.wait(index, "the index to be on", |r| {
        (r.value.get("unavailable").is_none_or(Value::is_null)
            && r.value["settled"] == true
            && r.value["enabled"] == true)
            .then_some(())
    })
    .await;
    pick_for_search(&mut ui, &me, &room_id).await;
    ui.until_within(
        std::time::Duration::from_secs(300),
        "history to be fetched",
        |ui| {
            room_indexed(&ui.replica(index).value, &room_id)
                .filter(|(messages, _)| *messages >= 300)
        },
    )
    .await;

    let mut lost = Vec::new();
    for (stop, after_ms) in [150u64, 900, 400, 1300, 650, 50, 1100, 300, 800, 500]
        .into_iter()
        .enumerate()
    {
        tokio::time::sleep(std::time::Duration::from_millis(after_ms)).await;
        let (before, complete) = room_indexed(&ui.replica(index).value, &room_id).unwrap();
        if complete {
            break;
        }
        backend.shutdown().await;
        drop(ui);
        drop(backend);
        backend = start(&dir).await;
        ui = Ui::connect(&backend);
        index = ui
            .subscribe::<p::SearchIndexStream>(Some(&me), Empty {})
            .await;
        ui.wait(index, "the index to open again", |r| {
            room_indexed(&r.value, &room_id)
        })
        .await;
        // The fewest it holds over the next seconds, as what the start
        // finds waiting is applied.
        let fewest = std::cell::Cell::new(u64::MAX);
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(6),
            ui.wait(index, "nothing", |r| {
                if let Some((messages, _)) = room_indexed(&r.value, &room_id) {
                    fewest.set(fewest.get().min(messages));
                }
                None::<()>
            }),
        )
        .await;
        let after = fewest.get();
        eprintln!(
            "stop {}: {before} messages indexed, then at least {after}",
            stop + 1
        );
        if after < before {
            lost.push((before, after));
        }
    }
    eprintln!(
        "{} stops while history was fetched lost the room's index: {lost:?}",
        lost.len()
    );
    // How much of the time a page is on its way, at least: what a hard stop
    // (the process killed) meets, for the record.
    let asked: Vec<std::time::Instant> = proxy
        .lines("/messages")
        .into_iter()
        .filter(|(_, line)| line.contains("limit=100"))
        .map(|(at, _)| at)
        .collect();
    let mut gaps: Vec<u128> = asked
        .windows(2)
        .map(|pair| (pair[1] - pair[0]).as_millis())
        .filter(|gap| *gap < 5_000)
        .collect();
    gaps.sort_unstable();
    if let Some(median) = gaps.get(gaps.len() / 2) {
        eprintln!(
            "a page of history asked for every {median} ms, each on its way at least 300 ms of it"
        );
    }
    assert!(lost.is_empty(), "stops lost the room's index: {lost:?}");
    let (messages, _) = ui
        .until_within(
            std::time::Duration::from_secs(600),
            "the room's history to be complete",
            |ui| room_indexed(&ui.replica(index).value, &room_id).filter(|(_, complete)| *complete),
        )
        .await;
    assert_eq!(messages, TOTAL);
    backend.shutdown().await;
}

fn urlencoding(text: &str) -> String {
    text.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (byte as char).to_string()
            }
            _ => format!("%{byte:02X}"),
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn the_search_index_keeps_what_the_rooms_say() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 10, "this test needs a tenth account");
    let dir = data_dir("search");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[9]).await;
    let index = ui
        .subscribe::<p::SearchIndexStream>(Some(&me), Empty {})
        .await;
    assert_eq!(ui.replica(index).value["enabled"], true);
    // The index opens once the redactions waiting for it are known.
    ui.wait(index, "the index to open", |r| {
        r.value.get("unavailable").is_none().then_some(())
    })
    .await;
    // Nothing is indexed until the account has its choice to index or not,
    // and what came meanwhile goes in once it has.
    assert_eq!(ui.replica(index).value["settled"], false);
    // The diary waits a few seconds after its message, which the sync
    // has brought by then.
    let room_id = diary(&mut ui, &me).await;
    let early = ui
        .request::<p::SearchCount>(
            Some(&me),
            p::search::SearchFilter {
                terms: "diary".to_owned(),
                ..Default::default()
            },
        )
        .await;
    assert_eq!(early.count, 0, "indexed before the choice was known");
    stored_index_choice(&mut ui, &me, true).await;
    // A later stored choice does not undo the account's own.
    stored_index_choice(&mut ui, &me, false).await;
    ui.wait(index, "the choice to be known", |r| {
        (r.value["settled"] == true && r.value["enabled"] == true).then_some(())
    })
    .await;
    let in_room = |terms: &str| p::search::SearchFilter {
        rooms: vec![room_id.clone()],
        terms: terms.to_owned(),
        ..Default::default()
    };
    // What the sync brings of an encrypted room goes in, read: whole words,
    // in any case.
    search_until(&mut ui, &me, in_room("DIARY"), &["dear diary"], "the diary").await;

    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    ui.request::<p::TimelineSend>(Some(&me), send("teh quick brown fox"))
        .await;
    ui.request::<p::TimelineSend>(Some(&me), send("a secret to take back"))
        .await;
    let fox = ui
        .wait(timeline, "the fox to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, b)| *b == "teh quick brown fox" && item["eventId"].is_string())
                .map(|(item, _)| item["id"].as_str().unwrap().to_owned())
        })
        .await;
    let secret = ui
        .wait(timeline, "the secret to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, b)| *b == "a secret to take back" && item["eventId"].is_string())
                .map(|(item, _)| item["id"].as_str().unwrap().to_owned())
        })
        .await;
    search_until(
        &mut ui,
        &me,
        in_room("quick"),
        &["teh quick brown fox"],
        "the fox",
    )
    .await;

    // An edit replaces what the message says; a reaction is counted on it.
    ui.request::<p::TimelineEdit>(
        Some(&me),
        EditParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: fox.clone(),
            content: json!({ "msgtype": "m.text", "body": "the quick brown fox" }),
            mentions: None,
            edit_id: None,
        },
    )
    .await;
    ui.request::<p::TimelineReact>(
        Some(&me),
        ReactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: fox.clone(),
            key: "🦊".to_owned(),
            shortcode: None,
            join: None,
        },
    )
    .await;
    search_until(
        &mut ui,
        &me,
        in_room("teh"),
        &[],
        "the edit to replace the typo",
    )
    .await;
    let edited = search_until(
        &mut ui,
        &me,
        p::search::SearchFilter {
            reactions: vec![p::search::ReactionPredicate {
                keys: vec!["🦊".to_owned()],
                sender: None,
            }],
            ..in_room("the")
        },
        &["the quick brown fox"],
        "the edited fox with its reaction",
    )
    .await;
    assert!(edited[0]["event_id"].is_string());

    // A message taken back is gone from the index.
    search_until(
        &mut ui,
        &me,
        in_room("secret"),
        &["a secret to take back"],
        "the secret",
    )
    .await;
    ui.request::<p::TimelineRedact>(
        Some(&me),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: secret,
            reason: None,
        },
    )
    .await;
    search_until(&mut ui, &me, in_room("secret"), &[], "the secret to go").await;

    // With indexing off nothing goes in, but what is taken back still goes
    // out; a room picked has its history fetched once it is on again.
    ui.request::<p::TimelineSend>(Some(&me), send("a note to take back while off"))
        .await;
    let note = ui
        .wait(timeline, "the note to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, b)| {
                    *b == "a note to take back while off" && item["eventId"].is_string()
                })
                .map(|(item, _)| item["id"].as_str().unwrap().to_owned())
        })
        .await;
    search_until(
        &mut ui,
        &me,
        in_room("note"),
        &["a note to take back while off"],
        "the note",
    )
    .await;
    ui.request::<p::SearchSetIndexing>(
        Some(&me),
        p::search::SetIndexingParams {
            enabled: false,
            only_if_unset: false,
        },
    )
    .await;
    ui.wait(index, "indexing to be off", |r| {
        (r.value["enabled"] == false).then_some(())
    })
    .await;
    ui.request::<p::TimelineRedact>(
        Some(&me),
        RedactParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: note,
            reason: None,
        },
    )
    .await;
    search_until(
        &mut ui,
        &me,
        in_room("note"),
        &[],
        "the note to go while off",
    )
    .await;
    ui.request::<p::TimelineSend>(Some(&me), send("written while nobody indexed"))
        .await;
    ui.wait(timeline, "the unindexed message to be sent", |r| {
        messages(&r.list)
            .iter()
            .find(|(item, b)| *b == "written while nobody indexed" && item["eventId"].is_string())
            .map(|_| ())
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    search_until(&mut ui, &me, in_room("nobody"), &[], "nothing while off").await;
    ui.request::<p::SearchSetIndexing>(
        Some(&me),
        p::search::SetIndexingParams {
            enabled: true,
            only_if_unset: false,
        },
    )
    .await;
    ui.request::<p::SearchPickRoom>(
        Some(&me),
        p::search::PickRoomParams {
            room_id: room_id.clone(),
            picked: true,
        },
    )
    .await;
    search_until(
        &mut ui,
        &me,
        in_room("nobody"),
        &["written while nobody indexed"],
        "the room's history",
    )
    .await;
    ui.wait(index, "the room's history to be complete", |r| {
        r.value["rooms"]
            .as_array()?
            .iter()
            .find(|room| room["roomId"] == room_id.as_str())
            .filter(|room| room["history"] == "complete" && room["picked"] == true)
            .map(|_| ())
    })
    .await;
    // The history did not bring back what was taken back, nor the edit as
    // a message of its own.
    search_until(
        &mut ui,
        &me,
        in_room("secret"),
        &[],
        "the secret to stay gone",
    )
    .await;
    search_until(
        &mut ui,
        &me,
        in_room("fox"),
        &["the quick brown fox"],
        "one fox",
    )
    .await;

    // A room that is not encrypted goes in only when picked.
    let open_room = ui
        .request::<p::RoomCreate>(
            Some(&me),
            CreateRoomParams {
                request: json!({ "name": "Open" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "the open room", |r| {
        r.keyed.get(&open_room).map(|_| ())
    })
    .await;
    ui.request::<p::TimelineSend>(
        Some(&me),
        SendParams {
            room_id: open_room.clone(),
            ..send("an open letter")
        },
    )
    .await;
    let in_open = p::search::SearchFilter {
        rooms: vec![open_room.clone()],
        terms: "letter".to_owned(),
        ..Default::default()
    };
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    search_until(
        &mut ui,
        &me,
        in_open.clone(),
        &[],
        "nothing of the open room",
    )
    .await;
    ui.request::<p::SearchPickRoom>(
        Some(&me),
        p::search::PickRoomParams {
            room_id: open_room.clone(),
            picked: true,
        },
    )
    .await;
    search_until(
        &mut ui,
        &me,
        in_open.clone(),
        &["an open letter"],
        "the open room's history",
    )
    .await;

    // A room left is not searched, whoever asks for it; a room forgotten
    // leaves the index.
    ui.request::<p::RoomLeave>(
        Some(&me),
        RoomParams {
            room_id: open_room.clone(),
        },
    )
    .await;
    search_until(
        &mut ui,
        &me,
        in_open.clone(),
        &[],
        "the left room unsearched",
    )
    .await;
    ui.request::<p::RoomForget>(
        Some(&me),
        RoomParams {
            room_id: open_room.clone(),
        },
    )
    .await;
    ui.wait(index, "the forgotten room to leave the index", |r| {
        (!r.value["rooms"]
            .as_array()?
            .iter()
            .any(|room| room["roomId"] == open_room.as_str()))
        .then_some(())
    })
    .await;

    // The index lives with the account's stores and goes with them.
    assert_eq!(files_named(&dir, "search.sqlite3").len(), 1);
    ui.request::<p::AuthLogout>(Some(&me), Empty {}).await;
    assert!(
        files_named(&dir, "search.sqlite3").is_empty(),
        "the index is deleted with the stores"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Not a test: measures a restore of a large key backup, phase by phase, to
/// see where its time goes. Run it alone, with `--ignored`; the number of
/// keys is `DIRAC_MEASURE_KEYS` (20000 if unset).
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn measure_a_large_backup_restore() {
    use dirac_core::protocol::crypto::ImportKeysParams;
    use matrix_sdk_base::crypto::{
        encrypt_room_key_export,
        olm::ExportedRoomKey,
        vodozemac::{
            Curve25519SecretKey, Ed25519SecretKey,
            megolm::{GroupSession, InboundGroupSession, SessionConfig},
        },
    };
    use std::time::{Duration, Instant};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let count: usize = std::env::var("DIRAC_MEASURE_KEYS")
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(20_000);
    let account = &accounts[0];
    let first_dir = data_dir("measure-first");
    let (first_backend, first_host) = start_with_host(&first_dir).await;
    let mut first = Ui::connect(&first_backend);
    let user = login(&mut first, &homeserver, account).await;
    let session = first
        .subscribe::<p::SessionStream>(Some(&user), Empty {})
        .await;
    first
        .wait(session, "the first device to be verified", |r| {
            (r.value["verified"] == true).then_some(())
        })
        .await;
    let recovery_key = first
        .request::<p::CryptoEnableRecovery>(Some(&user), EnableRecoveryParams::default())
        .await
        .recovery_key;

    // Room keys of 100 rooms, as an export of another client.
    let made = Instant::now();
    let sender = Curve25519SecretKey::new();
    let sender = matrix_sdk_base::crypto::vodozemac::Curve25519PublicKey::from(&sender);
    let signing = Ed25519SecretKey::new().public_key();
    let keys: Vec<ExportedRoomKey> = (0..count)
        .map(|index| {
            let outbound = GroupSession::new(SessionConfig::version_1());
            let inbound =
                InboundGroupSession::new(&outbound.session_key(), SessionConfig::version_1());
            serde_json::from_value(json!({
                "algorithm": "m.megolm.v1.aes-sha2",
                "room_id": format!("!measure{}:example.org", index % 100),
                "sender_key": sender.to_base64(),
                "session_id": outbound.session_id(),
                "session_key": inbound.export_at_first_known_index().to_base64(),
                "sender_claimed_keys": { "ed25519": signing.to_base64() },
                "forwarding_curve25519_key_chain": [],
            }))
            .expect("an exported room key")
        })
        .collect();
    let export = encrypt_room_key_export(&keys, "measure", 1000).expect("the export");
    eprintln!("MEASURE made {count} keys in {:?}", made.elapsed());
    first_host.put_file("keys", export.into_bytes());
    let imported = Instant::now();
    let result = first
        .request::<p::CryptoImportKeys>(
            Some(&user),
            ImportKeysParams {
                passphrase: "measure".to_owned(),
                file: FileRef {
                    id: "keys".to_owned(),
                },
            },
        )
        .await;
    eprintln!("MEASURE imported {result:?} in {:?}", imported.elapsed());

    // The first device backs every key up.
    let uploaded = Instant::now();
    let backup = first
        .subscribe::<p::KeyBackupStream>(Some(&user), Empty {})
        .await;
    loop {
        let waiting = first.replica(backup).value["waiting"].as_u64();
        if waiting == Some(0)
            && first.replica(backup).value["state"] == "enabled"
            && uploaded.elapsed() > Duration::from_secs(5)
        {
            break;
        }
        assert!(
            first.pump(Duration::from_secs(600)).await,
            "the upload stalled: {}",
            first.replica(backup).value
        );
    }
    eprintln!("MEASURE uploaded in {:?}", uploaded.elapsed());

    // A second device fetches them all.
    let second_dir = data_dir("measure-second");
    let second_backend = start(&second_dir).await;
    let mut second = Ui::connect(&second_backend);
    login(&mut second, &homeserver, account).await;
    second
        .request::<p::CryptoRecover>(
            Some(&user),
            RecoverParams {
                key: recovery_key.clone(),
            },
        )
        .await;
    let info = second
        .request::<p::CryptoBackupInfo>(Some(&user), Empty {})
        .await;
    eprintln!("MEASURE backup {info:?}");
    let version = info.version.clone().expect("a backup");
    let fetched = Instant::now();
    let all = second
        .request::<p::RawRequest>(
            Some(&user),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/room_keys/keys".to_owned(),
                query: Some(vec![("version".to_owned(), version.clone())]),
                body: None,
            },
        )
        .await;
    eprintln!(
        "MEASURE GET of every key, as raw JSON to the UI: {:?}, {} bytes",
        fetched.elapsed(),
        all.to_string().len()
    );
    drop(all);
    let backup = second
        .subscribe::<p::KeyBackupStream>(Some(&user), Empty {})
        .await;
    let started = Instant::now();
    let restore = second.start::<p::CryptoRestoreBackup>(Some(&user), Empty {});
    let mut last = Value::Null;
    let mut seen = false;
    loop {
        let now = second.replica(backup).value.get("restore").cloned();
        if let Some(progress) = &now {
            seen = true;
            if *progress != last {
                eprintln!("MEASURE {:?} restore {progress}", started.elapsed());
                last = progress.clone();
            }
        } else if seen {
            break;
        }
        if !second.pump(Duration::from_secs(1200)).await {
            panic!("the restore stalled at {last}");
        }
    }
    eprintln!("MEASURE restore over after {:?}", started.elapsed());
    let restored = second
        .answer::<p::CryptoRestoreBackup>(restore)
        .await
        .expect("the restore");
    eprintln!("MEASURE restored {restored:?} in {:?}", started.elapsed());

    drop(first);
    drop(second);
    first_backend.shutdown().await;
    second_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

fn presence_of(r: &support::Replica, user: &str) -> Option<String> {
    r.keyed
        .get(user)
        .and_then(|p| p["presence"].as_str())
        .map(str::to_owned)
}

/// Whether the homeserver is Tuwunel, whose sliding sync tells the
/// account's presence by itself, so that Dirac tells it nothing.
async fn is_tuwunel(homeserver: &str) -> bool {
    match matrix_sdk::reqwest::get(format!("{homeserver}/_tuwunel/server_version")).await {
        Ok(answer) if answer.status().is_success() => {
            answer.text().await.is_ok_and(|t| t.contains("Tuwunel"))
        }
        _ => false,
    }
}

/// A proxy's answer for a homeserver that is not Tuwunel.
/// Whether a request asks a homeserver to name itself, as Dirac asks
/// Tuwunel and Continuwuity, which take the account's presence each in a
/// way of their own.
fn names_itself(seen: &support::Seen) -> bool {
    seen.path.starts_with("/_tuwunel/") || seen.path.starts_with("/_continuwuity/")
}

fn not_tuwunel() -> Verdict {
    Verdict::Answer(
        404,
        json!({ "errcode": "M_UNRECOGNIZED", "error": "Not found" }),
    )
}

/// The accounts only the presence tests use, one test each, and the test
/// of a removed account, which takes
/// turns with the first: another test's sessions and rooms would change
/// what they count, and theirs what the others see.
const PRESENCE_ACCOUNTS: std::ops::Range<usize> = 10..15;

/// Held by each test that uses the first two presence accounts: the first
/// presence test, and the test of a removed account. Each leaves nothing
/// behind for the other.
static FIRST_PRESENCE_ACCOUNTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Leaves nothing of a test on its accounts and disk, however the test
/// ends: every room left and forgotten, every session signed out, every
/// data directory removed. Declared first, it runs last, once the backend
/// is gone. Only for accounts no other test uses at the same time.
struct CleanUp {
    homeserver: String,
    accounts: Vec<support::TestAccount>,
    dirs: Vec<std::path::PathBuf>,
}

impl CleanUp {
    fn new(homeserver: &str, accounts: &[&support::TestAccount]) -> Self {
        Self {
            homeserver: homeserver.to_owned(),
            accounts: accounts.iter().map(|a| (*a).clone()).collect(),
            dirs: Vec::new(),
        }
    }

    fn dir(&mut self, name: &str) -> std::path::PathBuf {
        let dir = data_dir(name);
        self.dirs.push(dir.clone());
        dir
    }
}

impl Drop for CleanUp {
    fn drop(&mut self) {
        let (homeserver, accounts) = (self.homeserver.clone(), self.accounts.clone());
        let failed: Vec<String> = tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current().block_on(async move {
                let mut failed = Vec::new();
                for account in &accounts {
                    if let Err(error) = clean_account(&homeserver, account).await {
                        failed.push(format!("could not clean up {}: {error}", account.user));
                    }
                }
                failed
            })
        });
        for dir in &self.dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
        // A test that passed fails when it left something behind; one that
        // failed already says why.
        if !failed.is_empty() {
            if std::thread::panicking() {
                eprintln!("{failed:?}");
            } else {
                panic!("{failed:?}");
            }
        }
    }
}

/// Leaves and forgets every room of the account, and signs out every one of
/// its sessions; any request the homeserver refuses is an error. Never
/// panics: it runs while a failed test unwinds.
async fn clean_account(homeserver: &str, account: &support::TestAccount) -> Result<(), String> {
    let http = matrix_sdk::reqwest::Client::new();
    let call =
        |method: matrix_sdk::reqwest::Method, path: String, token: Option<String>, body: Value| {
            let what = format!("{method} {path}");
            let mut request = http
                .request(method, format!("{homeserver}/_matrix/client/v3{path}"))
                .header("Content-Type", "application/json")
                .body(body.to_string());
            if let Some(token) = token {
                request = request.bearer_auth(token);
            }
            async move {
                // A limit (Synapse's on logins) is waited out.
                let mut tries = 0;
                let (status, body) = loop {
                    let answer = request
                        .try_clone()
                        .expect("a body in memory")
                        .send()
                        .await
                        .map_err(|e| e.to_string())?;
                    let status = answer.status().as_u16();
                    let bytes = answer.bytes().await.map_err(|e| e.to_string())?;
                    let body = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
                    tries += 1;
                    if status != 429 || tries == 5 {
                        break (status, body);
                    }
                    let wait = body["retry_after_ms"].as_u64().unwrap_or(1_000);
                    tokio::time::sleep(std::time::Duration::from_millis(wait + 100)).await;
                };
                // The homeserver asks for the password again to sign out
                // other sessions: the caller answers that.
                if (200..300).contains(&status) || (status == 401 && body["session"].is_string()) {
                    Ok::<_, String>((status, body))
                } else {
                    Err(format!("{what}: {status} {body}"))
                }
            }
        };
    use matrix_sdk::reqwest::Method;
    let identifier = json!({ "type": "m.id.user", "user": account.user });
    let (_, login) = call(
        Method::POST,
        "/login".to_owned(),
        None,
        json!({ "type": "m.login.password", "identifier": identifier, "password": account.password }),
    )
    .await?;
    let token = login["access_token"]
        .as_str()
        .ok_or_else(|| format!("no login: {login}"))?
        .to_owned();
    let (_, rooms) = call(
        Method::GET,
        "/joined_rooms".to_owned(),
        Some(token.clone()),
        json!({}),
    )
    .await?;
    for room in rooms["joined_rooms"].as_array().into_iter().flatten() {
        let room = room
            .as_str()
            .unwrap_or_default()
            .replace('!', "%21")
            .replace(':', "%3A");
        call(
            Method::POST,
            format!("/rooms/{room}/leave"),
            Some(token.clone()),
            json!({}),
        )
        .await?;
        call(
            Method::POST,
            format!("/rooms/{room}/forget"),
            Some(token.clone()),
            json!({}),
        )
        .await?;
    }
    // Every other session goes, with the password if the homeserver asks.
    let (_, devices) = call(
        Method::GET,
        "/devices".to_owned(),
        Some(token.clone()),
        json!({}),
    )
    .await?;
    let others: Vec<Value> = devices["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["device_id"] != login["device_id"])
        .map(|d| d["device_id"].clone())
        .collect();
    if !others.is_empty() {
        let (status, asked) = call(
            Method::POST,
            "/delete_devices".to_owned(),
            Some(token.clone()),
            json!({ "devices": others }),
        )
        .await?;
        if status == 401 {
            let auth = json!({
                "type": "m.login.password",
                "identifier": identifier,
                "password": account.password,
                "session": asked["session"],
            });
            let (status, _) = call(
                Method::POST,
                "/delete_devices".to_owned(),
                Some(token.clone()),
                json!({ "devices": others, "auth": auth }),
            )
            .await?;
            if status == 401 {
                return Err("the password was refused for signing out".to_owned());
            }
        }
    }
    call(Method::POST, "/logout".to_owned(), Some(token), json!({})).await?;
    Ok(())
}

/// Presence requests that passed a proxy.
fn presence_requests(proxy: &Proxy) -> usize {
    proxy.count("/presence/")
}

/// The most requests in any span of `span` among `times`.
fn most_within(times: &[std::time::Instant], span: std::time::Duration) -> usize {
    times
        .iter()
        .map(|start| {
            times
                .iter()
                .filter(|t| **t >= *start && t.duration_since(*start) < span)
                .count()
        })
        .max()
        .unwrap_or(0)
}

/// How long each of `rounds` changes of `changer`'s presence, made by
/// another client, takes to show in the stream `row`, which shows them:
/// online and offline by turns, a change every 22 to 23 s: Synapse takes one
/// change of a user's presence in about ten seconds, and answers one it
/// does not take with a 200 all the same (seen at 12 s apart).
async fn presence_delays(
    ui: &mut Ui,
    row: u32,
    changer: &OtherClient,
    rounds: usize,
) -> Vec<std::time::Duration> {
    // Synapse answers the second change of a user's presence with a 200 and
    // does not apply it, however long after the first (seen in every run on
    // the test homeserver, 12 s and 22 s apart; the third and later are
    // applied): two changes first that are not measured.
    // Takes in what the backend sends until `until`, so that nothing waits
    // in the queue to be counted later.
    async fn take_in_until(ui: &mut Ui, until: std::time::Instant) {
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            ui.pump(left).await;
        }
    }
    let user = changer.user_id.clone();
    for state in ["unavailable", "offline"] {
        changer.set_presence(json!({ "presence": state })).await;
        take_in_until(
            ui,
            std::time::Instant::now() + std::time::Duration::from_secs(22),
        )
        .await;
    }
    let mut delays = Vec::new();
    for round in 0..rounds {
        let state = if round % 2 == 0 { "online" } else { "offline" };
        let before = presence_of(ui.replica(row), &user);
        assert_ne!(before.as_deref(), Some(state), "shown before the change");
        let changed = std::time::Instant::now();
        changer.set_presence(json!({ "presence": state })).await;
        ui.until_within(
            std::time::Duration::from_secs(60),
            "the change of presence shown",
            |ui| (presence_of(ui.replica(row), &user).as_deref() == Some(state)).then_some(()),
        )
        .await;
        delays.push(changed.elapsed());
        // Up to a second more, at random: changes spaced evenly would fall
        // at the same point of the checks every time, and measure that.
        let jitter = {
            use std::hash::{BuildHasher, Hasher};
            std::collections::hash_map::RandomState::new()
                .build_hasher()
                .finish()
                % 1_000_000_000
        };
        let spacing = std::time::Duration::from_secs(22) + std::time::Duration::from_nanos(jitter);
        take_in_until(ui, changed + spacing).await;
    }
    delays
}

fn median(delays: &[std::time::Duration]) -> std::time::Duration {
    let mut sorted = delays.to_vec();
    sorted.sort();
    sorted[sorted.len() / 2]
}

#[tokio::test(flavor = "multi_thread")]
async fn presence_follows_another_account_and_stops_when_hidden() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= 15,
        "the presence tests need fifteen accounts"
    );
    let _turn = FIRST_PRESENCE_ACCOUNTS.lock().await;
    let viewer_account = &accounts[PRESENCE_ACCOUNTS.start];
    let other_account = &accounts[PRESENCE_ACCOUNTS.start + 1];
    let mut clean = CleanUp::new(&homeserver, &[viewer_account, other_account]);
    let dir = clean.dir("presence");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    // Everything the viewer sends passes the proxy, which counts it.
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let viewer = login(&mut ui, &proxy.url, viewer_account).await;
    // The other account's requests pass a proxy of their own.
    let other_proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let other = login(&mut ui, &other_proxy.url, other_account).await;
    let tuwunel = is_tuwunel(&homeserver).await;
    let continuwuity =
        matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success());

    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&viewer),
            CreateRoomParams {
                request: json!({ "name": "Who is around", "invite": [other.as_str()] }),
            },
        )
        .await
        .room_id;
    let other_rooms = ui.subscribe::<p::Rooms>(Some(&other), Empty {}).await;
    ui.wait(other_rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(&other),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let viewer_rooms = ui.subscribe::<p::Rooms>(Some(&viewer), Empty {}).await;
    ui.wait(viewer_rooms, "the room on the viewer's side", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;

    // The viewer opens the member list, with the other account's row in
    // view.
    let viewer_window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    let list = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: Some(room_id.clone()),
                users: vec![],
            },
        )
        .await;
    let row = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: None,
                users: vec![other.clone()],
            },
        )
        .await;
    // Answered for with a presence: right after the join, Synapse may still
    // refuse (403) to tell about someone it does not see in a room yet.
    ui.wait(row, "the other account answered for", |r| {
        presence_of(r, &other)
            .filter(|p| p != "unknown")
            .map(|_| ())
    })
    .await;

    // Another client of the other account changes its presence, while no
    // Dirac window shows that account: the row follows within about a
    // second. Dirac 1.9 had it from its classic sync, 11 to 16 ms after the
    // change on Synapse, and only at the end of the sync's 30 s long poll on
    // Tuwunel and Continuwuity, which wake none for presence.
    {
        let changer = OtherClient::login(&homeserver, other_account).await;
        let delays = presence_delays(&mut ui, row, &changer, 6).await;
        eprintln!(
            "MEASURE presence delay, a row in view of a room of 2: {:?} (median {:?})",
            delays,
            median(&delays)
        );
        assert!(
            median(&delays) <= std::time::Duration::from_millis(1500),
            "{delays:?}"
        );
        assert!(
            delays
                .iter()
                .all(|d| *d <= std::time::Duration::from_secs(3)),
            "{delays:?}"
        );
    }

    // A window shows the other account: it is online.
    let other_window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&other), Empty {})
        .await;
    ui.wait(other_window, "the other account told it is online", |r| {
        (r.value["presence"] == "online").then_some(())
    })
    .await;
    let opened = std::time::Instant::now();
    ui.wait(row, "the other account online", |r| {
        (presence_of(r, &other).as_deref() == Some("online")).then_some(())
    })
    .await;
    // The viewer's own row shows it online, as the homeserver answers for
    // it: on Tuwunel too, whose sync went out saying offline before the
    // window showed the account.
    ui.wait(list, "the list shows both members online", |r| {
        (presence_of(r, &other).as_deref() == Some("online")
            && presence_of(r, &viewer).as_deref() == Some("online"))
        .then_some(())
    })
    .await;
    eprintln!("online seen {:?} after the window opened", opened.elapsed());

    // The other account's window is hidden, or nobody uses it, for longer
    // than Synapse keeps a device it does not hear from: still online, as
    // Dirac 1.9 was while it synced. Nothing tells the backend a window is
    // hidden; its subscription stays.
    let puts = || other_proxy.count("PUT /_matrix/client/v3/presence/");
    let beats = || other_proxy.count("/read_markers");
    let (told_before, beats_before) = (puts(), beats());
    let own_before = other_proxy.count("/presence/");
    let checks_before = proxy.count("GET /_matrix/client/v3/presence/");
    tokio::time::sleep(std::time::Duration::from_secs(70)).await;
    let checked = std::time::Instant::now();
    ui.wait(row, "the other account still online, checked again", |r| {
        let item = r.keyed.get(&other)?;
        (item["presence"] == "online" && !item["stale"].as_bool().unwrap_or(false)).then_some(())
    })
    .await;
    assert!(checked.elapsed() < std::time::Duration::from_secs(3));
    // Its row was asked about about once a second all along.
    let checks = proxy.count("GET /_matrix/client/v3/presence/") - checks_before;
    assert!(checks >= 50, "{checks} checks in 70 s");
    // The account's status message is never changed: Tuwunel takes the
    // presence from the sync, and nothing is told; Continuwuity takes it
    // from an empty read marker every two minutes; on Synapse a read marker
    // every 20 s keeps the device online, and only one change was needed,
    // when the window first showed the account while it read as offline.
    // Hidden or not, as Dirac 1.9's sync, the account's own presence costs
    // a few requests a minute at most (master: twelve).
    let own_requests = other_proxy.count("/read_markers") + other_proxy.count("/presence/")
        - beats_before
        - own_before;
    eprintln!("MEASURE the account's own presence: {own_requests} requests in 70 s");
    assert_eq!(puts(), told_before, "{:?}", other_proxy.lines("/presence/"));
    if tuwunel {
        assert_eq!(told_before, 0, "{:?}", other_proxy.lines("/presence/"));
        assert_eq!(own_requests, 0, "{:?}", other_proxy.lines(""));
    } else if continuwuity {
        assert_eq!(told_before, 0, "{:?}", other_proxy.lines("/presence/"));
        assert!(own_requests <= 2, "{:?}", other_proxy.lines(""));
    } else {
        assert!(told_before <= 1, "{:?}", other_proxy.lines("/presence/"));
        assert!(
            (3..=6).contains(&own_requests),
            "the beat: {:?}",
            other_proxy.lines("")
        );
    }

    // No window: nothing more is told, offline included; the homeserver's
    // own timeout takes the account offline (Synapse's in about half a
    // minute; Tuwunel and Continuwuity take minutes, as for Dirac 1.9).
    ui.unsubscribe(other_window);
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let told_last = (puts(), beats());
    let left = std::time::Instant::now();
    if !tuwunel && !continuwuity {
        ui.until_within(
            std::time::Duration::from_secs(120),
            "the other account offline",
            |ui| (presence_of(ui.replica(row), &other).as_deref() == Some("offline")).then_some(()),
        )
        .await;
        eprintln!("offline seen {:?} after the window closed", left.elapsed());
    } else {
        tokio::time::sleep(std::time::Duration::from_secs(40)).await;
    }
    assert_eq!((puts(), beats()), told_last, "{:?}", other_proxy.lines(""));

    // Every check kept to the pace.
    let checks = proxy.times("GET /_matrix/client/v3/presence/");
    assert!(most_within(&checks, std::time::Duration::from_secs(1)) <= 12);

    // The viewer's last window closes: its streams close, and nothing more
    // about presence is sent, the account's own state included.
    ui.unsubscribe(row);
    ui.unsubscribe(list);
    ui.unsubscribe(viewer_window);
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    let before = presence_requests(&proxy);
    let syncs = proxy.count("sync");
    tokio::time::sleep(std::time::Duration::from_secs(60)).await;
    assert_eq!(
        presence_requests(&proxy),
        before,
        "a hidden page asks nothing: {:?}",
        proxy.lines("/presence/")
    );
    assert!(proxy.count("sync") > syncs, "the sync goes on");
    eprintln!(
        "presence requests while open: {before}, while hidden for a minute: 0; {:?}",
        proxy.lines("/presence/")
    );
}

/// One pause covers every presence request of the account: a limit on a
/// member check holds the checks, and the heartbeat's change when its read
/// was out at the time; the homeserver's discovery is asked again after a
/// limit; a delay given only in the `Retry-After` header counts.
#[tokio::test(flavor = "multi_thread")]
async fn presence_checks_pause_while_the_homeserver_limits_them() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering::SeqCst};
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= 15,
        "the presence tests need fifteen accounts"
    );
    let account = &accounts[PRESENCE_ACCOUNTS.start + 2];
    let mut clean = CleanUp::new(&homeserver, &[account]);
    let limited = |seconds: u64| {
        Verdict::AnswerWith(
            429,
            vec![("Retry-After", seconds.to_string())],
            json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Slow down" }),
        )
    };

    // The homeserver's discovery is limited once: it is asked again when the
    // pause is over, and nothing about presence goes out before.
    {
        let dir = clean.dir("presence-limited-discovery");
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        let asked = Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        let proxy = Proxy::start(&homeserver, move |seen| {
            if seen.path.starts_with("/_tuwunel/") && count.fetch_add(1, SeqCst) == 0 {
                limited(5)
            } else {
                Verdict::Forward
            }
        })
        .await;
        let viewer = login(&mut ui, &proxy.url, account).await;
        // In a room: Continuwuity tells nothing of an account in none.
        ui.request::<p::RoomCreate>(
            Some(&viewer),
            CreateRoomParams {
                request: json!({ "name": "Slow down" }),
            },
        )
        .await;
        let window = ui
            .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
            .await;
        ui.wait(window, "online", |r| {
            (r.value["presence"] == "online" || r.value["disabled"] == true).then_some(())
        })
        .await;
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while proxy.count("/_tuwunel/") < 2 {
            assert!(
                std::time::Instant::now() < deadline,
                "{:?}",
                proxy.lines("/_tuwunel/")
            );
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let discovery = proxy.times("/_tuwunel/");
        assert_eq!(discovery.len(), 2, "{:?}", proxy.lines("/_tuwunel/"));
        assert!(
            discovery[1].duration_since(discovery[0]) >= std::time::Duration::from_millis(4900)
        );
        // Only the account's own read goes before: nothing is written
        // while the homeserver is not known.
        let writes: Vec<_> = proxy
            .times("PUT /_matrix/client/v3/presence/")
            .into_iter()
            .chain(proxy.times("/read_markers"))
            .collect();
        assert!(
            writes.iter().all(|t| *t > discovery[1]),
            "{:?}",
            proxy.lines("")
        );
        if is_tuwunel(&homeserver).await {
            // Found to be Tuwunel after all: the sync tells, and nothing is
            // changed.
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            assert_eq!(
                proxy.count("PUT /_matrix/client/v3/presence/"),
                0,
                "{:?}",
                proxy.lines("/presence/")
            );
        }
    }

    // A limited member check pauses every presence request of the account,
    // its own included, for as long as the homeserver says.
    let dir = clean.dir("presence-limited");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let limiting = Arc::new(AtomicBool::new(true));
    let limits = limiting.clone();
    let proxy = Proxy::start(&homeserver, move |seen| {
        if !seen.path.contains("nobody-") {
            Verdict::Forward
        } else if limits.load(SeqCst) {
            limited(12)
        } else {
            Verdict::Forward
        }
    })
    .await;
    let viewer = login(&mut ui, &proxy.url, account).await;
    let server = viewer.split_once(':').unwrap().1.to_owned();
    let users: Vec<String> = (0..8).map(|n| format!("@nobody-{n}:{server}")).collect();
    // In a room: nothing is told of an account in none.
    ui.request::<p::RoomCreate>(
        Some(&viewer),
        CreateRoomParams {
            request: json!({ "name": "Hold on" }),
        },
    )
    .await;
    let window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    ui.wait(window, "online", |r| {
        (r.value["presence"] == "online").then_some(())
    })
    .await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let shown = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: None,
                users: users.clone(),
            },
        )
        .await;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while proxy.count("/presence/%40nobody-") + proxy.count("/presence/@nobody-") == 0 {
        assert!(std::time::Instant::now() < deadline, "no check");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let limited_at = std::time::Instant::now();
    let presence_from = proxy.count("/presence/") + proxy.count("/read_markers");
    tokio::time::sleep(std::time::Duration::from_secs(9)).await;
    assert_eq!(
        proxy.count("/presence/") + proxy.count("/read_markers"),
        presence_from,
        "one limited check, then a pause for everything: {:?}",
        proxy.lines("")
    );
    limiting.store(false, SeqCst);
    // After the pause the checks go on, and every user gets an answer
    // (nobody shares a room with these: their presence is unknown).
    ui.wait(shown, "every user answered after the pause", |r| {
        users
            .iter()
            .all(|u| presence_of(r, u).as_deref() == Some("unknown"))
            .then_some(())
    })
    .await;
    let after: Vec<std::time::Instant> = proxy
        .times("/presence/")
        .into_iter()
        .filter(|at| *at > limited_at)
        .collect();
    let first = after.first().expect("checks after the pause");
    // The header's 12 s, not the 30 s of a limit that gives no delay.
    assert!(
        first.duration_since(limited_at) >= std::time::Duration::from_millis(11_500),
        "the delay in the header: {:?}",
        proxy.lines("/presence/")
    );
    assert!(
        first.duration_since(limited_at) < std::time::Duration::from_secs(25),
        "{:?}",
        proxy.lines("/presence/")
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_homeserver_without_presence_costs_one_look() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= 15,
        "the presence tests need fifteen accounts"
    );
    let account = &accounts[PRESENCE_ACCOUNTS.start + 3];
    let mut clean = CleanUp::new(&homeserver, &[account]);
    // Synapse with presence off answers every read with a bare `offline`
    // and takes every change without keeping it; Tuwunel and Continuwuity
    // refuse both. The third time, the account's first two changes fail
    // (a homeserver in trouble): the checks wait for them all the same.
    for (synapse_like, failing) in [(true, 0), (false, 0), (true, 2)] {
        let dir = clean.dir(match (synapse_like, failing) {
            (true, 0) => "presence-off-synapse",
            (false, _) => "presence-off-refused",
            (true, _) => "presence-off-synapse-failing",
        });
        let backend = start(&dir).await;
        let mut ui = Ui::connect(&backend);
        let changes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let proxy = Proxy::start(&homeserver, move |seen| {
            if names_itself(seen) && synapse_like {
                not_tuwunel()
            } else if !seen.path.contains("/presence/") {
                Verdict::Forward
            } else if seen.method == "PUT"
                && changes.fetch_add(1, std::sync::atomic::Ordering::SeqCst) < failing
            {
                Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "Try again" }))
            } else if !synapse_like {
                Verdict::Answer(
                    403,
                    json!({ "errcode": "M_FORBIDDEN", "error": "Presence is disabled on this server" }),
                )
            } else if seen.method == "PUT" {
                Verdict::Answer(200, json!({}))
            } else {
                Verdict::Answer(200, json!({ "presence": "offline" }))
            }
        })
        .await;
        let viewer = login(&mut ui, &proxy.url, account).await;
        let server = viewer.split_once(':').unwrap().1.to_owned();
        // In a room: nothing is told of an account in none.
        ui.request::<p::RoomCreate>(
            Some(&viewer),
            CreateRoomParams {
                request: json!({ "name": "Nobody home" }),
            },
        )
        .await;
        let window = ui
            .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
            .await;
        let mut users: Vec<String> = (0..8).map(|n| format!("@nobody-{n}:{server}")).collect();
        users.push(viewer.clone());
        let shown = ui
            .subscribe::<p::PresenceStream>(
                Some(&viewer),
                p::presence::PresenceParams {
                    room_id: None,
                    users,
                },
            )
            .await;
        ui.wait(window, "presence found off", |r| {
            (r.value["disabled"] == true).then_some(())
        })
        .await;
        // Takes in what the backend sends meanwhile: the window hears of it
        // before the list may.
        let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
        while let Some(left) = until.checked_duration_since(std::time::Instant::now()) {
            ui.pump(left).await;
        }
        // The account itself shows no presence: nothing made up from what
        // it told stays once the homeserver is found to keep none.
        let own = presence_of(ui.replica(shown), &viewer);
        assert!(
            own.as_deref().is_none_or(|p| p == "unknown"),
            "{own:?} ({synapse_like}, {failing}): {:?}",
            proxy.lines("/presence/")
        );
        // Read the account's own twice (before and after the homeserver is
        // known), change it, read it back; or one refusal. Every failed
        // change costs a read and the change again. The checks of others
        // no longer wait for the account's own: the nine shown are asked
        // about meanwhile, at most six times a second, for as long as it
        // takes (up to some 15 s with the two failed changes).
        let least = if synapse_like { 4 + 2 * failing } else { 1 };
        let requests = presence_requests(&proxy);
        assert!(
            (least..=least + 6 * 20).contains(&requests),
            "{requests}: {:?}",
            proxy.lines("/presence/")
        );
        // Nothing more once it is known.
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        assert_eq!(
            presence_requests(&proxy),
            requests,
            "{:?}",
            proxy.lines("/presence/")
        );
    }

    // A homeserver that does not say plainly what it is (its answers fail,
    // as a browser sees a 404 without the headers it needs): what it does
    // decides. On Tuwunel and Continuwuity the account is online after an
    // empty read marker (the sync, the marker), and nothing is ever
    // changed; only a homeserver where it stays offline (Synapse) is.
    let dir = clean.dir("presence-undecided");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let proxy = Proxy::start(&homeserver, move |seen| {
        if names_itself(seen) {
            Verdict::Answer(502, json!({ "error": "Bad gateway" }))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let viewer = login(&mut ui, &proxy.url, account).await;
    ui.request::<p::RoomCreate>(
        Some(&viewer),
        CreateRoomParams {
            request: json!({ "name": "Who are you" }),
        },
    )
    .await;
    let _window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    // Found out by what it does within a retry or two (30 s, then 60 s).
    tokio::time::sleep(std::time::Duration::from_secs(75)).await;
    let conduit_like = is_tuwunel(&homeserver).await
        || matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success());
    let changes = proxy.count("PUT /_matrix/client/v3/presence/");
    if conduit_like {
        assert_eq!(changes, 0, "{:?}", proxy.lines(""));
        assert!(proxy.count("/read_markers") >= 1, "{:?}", proxy.lines(""));
    } else {
        // Synapse: one change once the account reads offline after a
        // marker; none while it reads online by another device.
        assert!(changes <= 1, "{:?}", proxy.lines("/presence/"));
    }
}

/// A session of a test account outside Dirac, as another client of the
/// account's would be. It logs out when it ends, however the test ends.
struct OtherClient {
    homeserver: String,
    token: String,
    user_id: String,
    http: matrix_sdk::reqwest::Client,
}

impl OtherClient {
    async fn login(homeserver: &str, account: &support::TestAccount) -> Self {
        let http = matrix_sdk::reqwest::Client::new();
        let answer = json_of(
            http.post(format!("{homeserver}/_matrix/client/v3/login"))
                .header("Content-Type", "application/json")
                .body(
                    json!({
                        "type": "m.login.password",
                        "identifier": { "type": "m.id.user", "user": account.user },
                        "password": account.password,
                        "initial_device_display_name": "Another client",
                    })
                    .to_string(),
                )
                .send()
                .await
                .expect("the other client logs in"),
        )
        .await;
        Self {
            homeserver: homeserver.to_owned(),
            token: answer["access_token"].as_str().expect("a token").to_owned(),
            user_id: answer["user_id"].as_str().expect("a user").to_owned(),
            http,
        }
    }

    fn presence_url(&self, user: &str) -> String {
        format!(
            "{}/_matrix/client/v3/presence/{}/status",
            self.homeserver,
            user.replace('@', "%40").replace(':', "%3A")
        )
    }

    async fn presence(&self, user: &str) -> Value {
        json_of(
            self.http
                .get(self.presence_url(user))
                .bearer_auth(&self.token)
                .send()
                .await
                .expect("a presence read"),
        )
        .await
    }

    /// Changes the account's presence as another client would, waiting out
    /// a limit: Synapse allows one change of a user's presence in about ten
    /// seconds, and the backend's heartbeat may just have made one.
    async fn set_presence(&self, body: Value) {
        for _ in 0..5 {
            let answer = self
                .http
                .put(self.presence_url(&self.user_id))
                .bearer_auth(&self.token)
                .header("Content-Type", "application/json")
                .body(body.to_string())
                .send()
                .await
                .expect("a presence change");
            if answer.status().as_u16() != 429 {
                assert!(answer.status().is_success(), "{answer:?}");
                return;
            }
            let wait = json_of(answer).await["retry_after_ms"]
                .as_u64()
                .unwrap_or(10_000);
            tokio::time::sleep(std::time::Duration::from_millis(wait + 100)).await;
        }
        panic!("the presence change was limited five times");
    }
}

async fn json_of(answer: matrix_sdk::reqwest::Response) -> Value {
    let bytes = answer.bytes().await.expect("an answer");
    serde_json::from_slice(&bytes).expect("a JSON answer")
}

impl Drop for OtherClient {
    fn drop(&mut self) {
        let (http, url, token) = (
            self.http.clone(),
            format!("{}/_matrix/client/v3/logout", self.homeserver),
            self.token.clone(),
        );
        tokio::task::block_in_place(|| {
            tokio::runtime::Handle::current().block_on(async move {
                let _ = http
                    .post(url)
                    .bearer_auth(token)
                    .header("Content-Type", "application/json")
                    .body("{}")
                    .send()
                    .await;
            })
        });
    }
}

/// The account's status message, set in another client while Dirac is in
/// use, stays on the homeserver, as it did with Dirac 1.9, whose classic
/// sync never touched it: nothing is told of an account in no room; a read
/// the homeserver cannot answer (404) is followed by no change; the beats
/// change nothing (Tuwunel takes the state from the sync, Continuwuity from
/// the read marker, and Synapse keeps the device online from it); after a
/// lapse on Synapse, the one change carries the status just read, and never
/// follows a read that failed; signing out tells nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_status_set_elsewhere_stays() {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= 15,
        "the presence tests need fifteen accounts"
    );
    let account = &accounts[PRESENCE_ACCOUNTS.start + 4];
    let mut clean = CleanUp::new(&homeserver, &[account]);
    let dir = clean.dir("presence-status");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let told: Arc<std::sync::Mutex<Vec<Value>>> = Arc::default();
    let fail_read = Arc::new(AtomicBool::new(false));
    // Continuwuity's answer for the presence of an account in no room.
    let not_found = Arc::new(AtomicBool::new(true));
    let block_beats = Arc::new(AtomicBool::new(false));
    // Reads answered a second and a half late: their status message may be
    // old by then.
    let slow_reads = Arc::new(AtomicBool::new(false));
    let (record, fail, missing, blocked, slow) = (
        told.clone(),
        fail_read.clone(),
        not_found.clone(),
        block_beats.clone(),
        slow_reads.clone(),
    );
    let proxy = Proxy::start(&homeserver, move |seen| {
        if seen.path.ends_with("/read_markers") && blocked.load(SeqCst) {
            Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "Try again" }))
        } else if !seen.path.contains("/presence/") {
            Verdict::Forward
        } else if seen.method == "PUT" {
            record.lock().unwrap().push(seen.body.clone());
            Verdict::Forward
        } else if missing.load(SeqCst) {
            Verdict::Answer(
                404,
                json!({ "errcode": "M_NOT_FOUND", "error": "Presence not found" }),
            )
        } else if fail.swap(false, SeqCst) {
            Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "Try again" }))
        } else if slow.load(SeqCst) {
            Verdict::Hold(std::time::Duration::from_millis(1500))
        } else {
            Verdict::Forward
        }
    })
    .await;
    let viewer = login(&mut ui, &proxy.url, account).await;
    let synapse = !is_tuwunel(&homeserver).await
        && !matrix_sdk::reqwest::get(format!("{homeserver}/_continuwuity/server_version"))
            .await
            .is_ok_and(|a| a.status().is_success());
    let reads = || proxy.count("GET /_matrix/client/v3/presence/");
    let puts = || told.lock().unwrap().len();

    // In no room nobody can see the account's presence: nothing is told,
    // nor read.
    let window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    tokio::time::sleep(std::time::Duration::from_secs(25)).await;
    assert_eq!(puts(), 0, "{:?}", proxy.lines("/presence/"));
    assert_eq!(proxy.count("/read_markers"), 0, "{:?}", proxy.lines(""));

    // In a room, a read the homeserver cannot answer is followed by no
    // change: one would clear a status message set elsewhere.
    ui.request::<p::RoomCreate>(
        Some(&viewer),
        CreateRoomParams {
            request: json!({ "name": "Out and about" }),
        },
    )
    .await;
    tokio::time::sleep(std::time::Duration::from_secs(25)).await;
    assert!(reads() >= 1, "{:?}", proxy.lines("/presence/"));
    assert_eq!(puts(), 0, "a change after a 404: {told:?}");
    not_found.store(false, SeqCst);
    ui.wait(window, "online", |r| {
        (r.value["presence"] == "online" || r.value["disabled"] == true).then_some(())
    })
    .await;
    if ui.replica(window).value["disabled"] == true {
        eprintln!("skipped: the homeserver keeps no presence");
        return;
    }
    // Synapse alone took a change, once, when the window first showed the
    // account; the account had no status message yet.
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    assert_eq!(puts(), usize::from(synapse), "{told:?}");

    // Another client of the account sets a status, on the homeserver. For
    // longer than Synapse keeps the other client's device without hearing
    // from it, the account is online through Dirac alone, and nothing is
    // changed: the status is still the one set elsewhere.
    let elsewhere = OtherClient::login(&homeserver, account).await;
    elsewhere
        .set_presence(json!({ "presence": "online", "status_msg": "Out to lunch" }))
        .await;
    let from = puts();
    tokio::time::sleep(std::time::Duration::from_secs(45)).await;
    assert_eq!(puts(), from, "a change in a steady state: {told:?}");
    let seen = elsewhere.presence(&elsewhere.user_id).await;
    assert_eq!(seen["presence"], "online", "{seen}");
    assert_eq!(seen["status_msg"], "Out to lunch", "{seen}");

    // A lapse: the beats fail for longer than Synapse keeps a device, and
    // the reads come late meanwhile. A read answered late is followed by no
    // change, though the account reads as offline: its status message may
    // be old by then. Once the reads are quick again, the change Synapse
    // needs carries the status just read; a read that fails is followed by
    // none.
    block_beats.store(true, SeqCst);
    slow_reads.store(true, SeqCst);
    tokio::time::sleep(std::time::Duration::from_secs(75)).await;
    assert_eq!(puts(), from, "a change after a late read: {told:?}");
    if synapse {
        let seen = elsewhere.presence(&elsewhere.user_id).await;
        assert_eq!(seen["presence"], "offline", "the lapse: {seen}");
    }
    fail_read.store(true, SeqCst);
    slow_reads.store(false, SeqCst);
    block_beats.store(false, SeqCst);
    if synapse {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(70);
        while puts() == from {
            assert!(
                std::time::Instant::now() < deadline,
                "no change after the lapse"
            );
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        let last = told.lock().unwrap().last().cloned().unwrap();
        assert_eq!(last["presence"], "online", "{last}");
        assert_eq!(last["status_msg"], "Out to lunch", "{last}");
        let lines = proxy.lines("/presence/");
        let windows: Vec<u128> = lines
            .windows(2)
            .filter(|pair| pair[0].1.starts_with("GET ") && pair[1].1.starts_with("PUT "))
            .map(|pair| pair[1].0.duration_since(pair[0].0).as_millis())
            .collect();
        eprintln!("MEASURE read to change (ms): {windows:?}");
    } else {
        tokio::time::sleep(std::time::Duration::from_secs(40)).await;
        assert_eq!(puts(), from, "{told:?}");
    }
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    let seen = elsewhere.presence(&elsewhere.user_id).await;
    assert_eq!(seen["presence"], "online", "{seen}");
    assert_eq!(seen["status_msg"], "Out to lunch", "{seen}");

    // A state set by hand wins: the window closes for longer than Synapse
    // keeps this device, the other client sets the account unavailable, the
    // window opens again. Dirac reads it and stands back: no change, no
    // read marker on Continuwuity, and Tuwunel's sync says offline, so the
    // account stays unavailable, with its status.
    ui.unsubscribe(window);
    tokio::time::sleep(std::time::Duration::from_secs(40)).await;
    // Synapse answers a change it does not take with a 200 all the same
    // (`presence_delays`): asked again until it shows.
    for attempt in 0..4 {
        elsewhere
            .set_presence(json!({ "presence": "unavailable", "status_msg": "In a meeting" }))
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        if elsewhere.presence(&elsewhere.user_id).await["presence"] == "unavailable" {
            break;
        }
        assert!(attempt < 3, "the other client's change never took");
        tokio::time::sleep(std::time::Duration::from_secs(11)).await;
    }
    let (hand_puts, hand_markers) = (puts(), proxy.count("/read_markers"));
    let window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    tokio::time::sleep(std::time::Duration::from_secs(20)).await;
    let seen = elsewhere.presence(&elsewhere.user_id).await;
    assert_eq!(
        seen["presence"], "unavailable",
        "a state set by hand: {seen}"
    );
    assert_eq!(seen["status_msg"], "In a meeting", "{seen}");
    assert_eq!(puts(), hand_puts, "{told:?}");
    if !synapse {
        // Synapse's read markers keep only this device alive, which a state
        // set on another device outranks while this one is not online.
        assert_eq!(
            proxy.count("/read_markers"),
            hand_markers,
            "{:?}",
            proxy.lines("")
        );
    }
    let _ = window;

    // Signing out tells nothing: the homeserver's own timeout takes the
    // account offline, as it did for Dirac 1.9.
    let before = puts();
    ui.request::<p::AuthLogout>(Some(&viewer), Empty {}).await;
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    assert_eq!(puts(), before, "{told:?}");
    let seen = elsewhere.presence(&elsewhere.user_id).await;
    assert_eq!(seen["status_msg"], "In a meeting", "{seen}");
}

/// How long a change of presence takes to show for one of twenty rows in
/// view of a member list of a room of about a thousand, on a real
/// homeserver. Not run by default: it needs a room made for it
/// (`DIRAC_PRESENCE_ROOM`, a JSON object with the room's `room` ID and the
/// `viewer` and `changer` accounts that are in it, as `DIRAC_TEST_ACCOUNTS`
/// names them).
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn presence_follows_a_row_in_view_of_a_big_room() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let Ok(fixture) = std::env::var("DIRAC_PRESENCE_ROOM") else {
        eprintln!("skipped: no DIRAC_PRESENCE_ROOM");
        return;
    };
    let fixture: Value = serde_json::from_str(&fixture).expect("DIRAC_PRESENCE_ROOM is JSON");
    let room_id = fixture["room"].as_str().unwrap().to_owned();
    let viewer_account: support::TestAccount =
        serde_json::from_value(fixture["viewer"].clone()).expect("a viewer account");
    let changer_account: support::TestAccount =
        serde_json::from_value(fixture["changer"].clone()).expect("a changer account");
    let dir = data_dir("presence-big-delay");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let viewer = login(&mut ui, &proxy.url, &viewer_account).await;
    let changer = OtherClient::login(&homeserver, &changer_account).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&viewer), Empty {}).await;
    ui.wait(rooms, "the big room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let members = ui
        .subscribe::<p::Members>(
            Some(&viewer),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let joined = ui
        .wait(members, "the member list", |r| {
            let joined: Vec<String> = r
                .keyed
                .values()
                .filter(|m| m["membership"] == "joined")
                .map(|m| m["userId"].as_str().unwrap().to_owned())
                .collect();
            (joined.len() >= 100).then_some(joined)
        })
        .await;
    let _window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    let list = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: Some(room_id.clone()),
                users: vec![],
            },
        )
        .await;
    // Twenty rows in view, the changer's among them.
    let mut in_view: Vec<String> = joined
        .iter()
        .filter(|u| **u != changer.user_id)
        .take(19)
        .cloned()
        .collect();
    in_view.push(changer.user_id.clone());
    let rows = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: None,
                users: in_view,
            },
        )
        .await;
    let user = changer.user_id.clone();
    ui.wait(rows, "the changer answered for", |r| {
        presence_of(r, &user).filter(|p| p != "unknown").map(|_| ())
    })
    .await;
    let delays = presence_delays(&mut ui, rows, &changer, 6).await;
    let checks = proxy.times("GET /_matrix/client/v3/presence/");
    eprintln!(
        "MEASURE presence delay, one of 20 rows in view of a room of {}: {:?} (median {:?}); \
         {} members answered for; most checks in a second {}",
        joined.len(),
        delays,
        median(&delays),
        ui.replica(list).keyed.len(),
        most_within(&checks, std::time::Duration::from_secs(1)),
    );
    assert!(
        median(&delays) <= std::time::Duration::from_secs(4),
        "{delays:?}"
    );
    assert!(most_within(&checks, std::time::Duration::from_secs(1)) <= 12);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A member list of a few hundred members on a real homeserver: how fast it
/// fills and what it costs. Not run by default: it needs a room made for it
/// (`DIRAC_PRESENCE_ROOM`, a JSON object with the room's `room` ID and the
/// `viewer` account that is in it, as `DIRAC_TEST_ACCOUNTS` names one). The
/// list stays open for `DIRAC_PRESENCE_MINUTES` (default 2), then the page is
/// hidden for as long.
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn presence_fills_a_big_room_at_the_pace() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let Ok(fixture) = std::env::var("DIRAC_PRESENCE_ROOM") else {
        eprintln!("skipped: no DIRAC_PRESENCE_ROOM");
        return;
    };
    let fixture: Value = serde_json::from_str(&fixture).expect("DIRAC_PRESENCE_ROOM is JSON");
    let room_id = fixture["room"].as_str().unwrap().to_owned();
    let account: support::TestAccount =
        serde_json::from_value(fixture["viewer"].clone()).expect("a viewer account");
    let minutes: u64 = std::env::var("DIRAC_PRESENCE_MINUTES")
        .ok()
        .and_then(|m| m.parse().ok())
        .unwrap_or(2);
    let dir = data_dir("presence-big");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let viewer = login(&mut ui, &proxy.url, &account).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&viewer), Empty {}).await;
    ui.wait(rooms, "the big room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let members = ui
        .subscribe::<p::Members>(
            Some(&viewer),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let joined = ui
        .wait(members, "the member list", |r| {
            let joined: Vec<String> = r
                .keyed
                .values()
                .filter(|m| m["membership"] == "joined")
                .map(|m| m["userId"].as_str().unwrap().to_owned())
                .collect();
            (joined.len() >= 100).then_some(joined)
        })
        .await;
    let window = ui
        .subscribe::<p::OwnPresenceStream>(Some(&viewer), Empty {})
        .await;
    let list = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: Some(room_id.clone()),
                users: vec![],
            },
        )
        .await;
    // The rows in view.
    let mut in_view = joined.clone();
    in_view.sort();
    in_view.truncate(25);
    let rows = ui
        .subscribe::<p::PresenceStream>(
            Some(&viewer),
            p::presence::PresenceParams {
                room_id: None,
                users: in_view,
            },
        )
        .await;
    let opened = std::time::Instant::now();
    let total = joined.len();
    ui.until_within(
        std::time::Duration::from_secs(180),
        "the list filled",
        |ui| (ui.replica(list).keyed.len() >= total).then_some(()),
    )
    .await;
    let filled = opened.elapsed();
    let deadline = opened + std::time::Duration::from_secs(60 * minutes);
    while std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    }
    let checks = proxy.times("GET /_matrix/client/v3/presence/");
    let puts = proxy.count("PUT /_matrix/client/v3/presence/");
    let online = ui
        .replica(list)
        .keyed
        .values()
        .filter(|p| p["presence"] != "offline" && p["presence"] != "unknown")
        .count();
    eprintln!(
        "{total} members filled in {filled:?}; in {minutes} min: {} checks, {puts} own \
         presence updates; most checks in a second {}, in a minute after the fill {}; \
         {online} not offline",
        checks.len(),
        most_within(&checks, std::time::Duration::from_secs(1)),
        most_within(
            &checks
                .iter()
                .copied()
                .filter(|t| t.duration_since(opened) > filled + std::time::Duration::from_secs(1))
                .collect::<Vec<_>>(),
            std::time::Duration::from_secs(60)
        ),
    );
    // The busiest second, request by request.
    let busiest = checks
        .iter()
        .max_by_key(|start| {
            checks
                .iter()
                .filter(|t| {
                    **t >= **start && t.duration_since(**start) < std::time::Duration::from_secs(1)
                })
                .count()
        })
        .copied();
    if let Some(start) = busiest {
        let lines: Vec<String> = proxy
            .lines("/presence/")
            .into_iter()
            .filter(|(t, _)| {
                *t >= start && t.duration_since(start) < std::time::Duration::from_secs(1)
            })
            .map(|(t, line)| format!("+{}ms {line}", t.duration_since(start).as_millis()))
            .collect();
        eprintln!("busiest second: {lines:#?}");
    }
    let most_in_a_second = most_within(&checks, std::time::Duration::from_secs(1));

    // Hidden for as long: once the account's state is told, nothing.
    ui.unsubscribe(rows);
    ui.unsubscribe(list);
    ui.unsubscribe(window);
    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
    let before = presence_requests(&proxy);
    let syncs = proxy.count("sync");
    tokio::time::sleep(std::time::Duration::from_secs(60 * minutes)).await;
    let hidden = presence_requests(&proxy) - before;
    eprintln!(
        "hidden for {minutes} min: {hidden} presence requests, {} sync requests",
        proxy.count("sync") - syncs
    );
    assert_eq!(hidden, 0, "{:?}", proxy.lines("/presence/"));
    assert!(
        most_in_a_second <= 12,
        "{most_in_a_second} checks in a second"
    );
}

/// The widget's messages of a call, as the `call` stream delivered them.
fn to_widget(r: &support::Replica) -> Vec<Value> {
    r.values
        .iter()
        .filter(|v| v["t"] == "toWidget")
        .filter_map(|v| serde_json::from_str(v["message"].as_str()?).ok())
        .collect()
}

/// The driver's answer to the widget's request `id`, once it came.
async fn answer_to(ui: &mut Ui, call: u32, id: &str) -> Value {
    let id = id.to_owned();
    ui.wait(call, &format!("the answer to {id}"), |r| {
        to_widget(r).into_iter().find(|m| {
            m["api"] == "fromWidget" && m["requestId"] == id.as_str() && m.get("response").is_some()
        })
    })
    .await["response"]
        .clone()
}

/// A call ends with the account's place in its room: a leave no one else
/// sees ends it at once, and so does a leave and a join again, though the
/// account is in the room again by the time the call looks. And a call
/// membership as Element Call reads one, with no `expires`, counts in the
/// room's summary as the call counts it.
#[tokio::test(flavor = "multi_thread")]
async fn a_call_ends_with_the_accounts_place_in_its_room() {
    const MEMBER: &str = "org.matrix.msc3401.call.member";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("call-place");
    let (backend, _host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let whoami = raw_get(
        &mut ui,
        &alice,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await;
    let user_id = whoami["user_id"].as_str().unwrap().to_owned();
    let device_id = whoami["device_id"].as_str().unwrap().to_owned();
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "Call place", "preset": "public_chat" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(rooms, "the room to be joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    // Someone else stays in the room: a homeserver whose last member left
    // a room cannot join it again.
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;
    ui.request::<p::RoomJoin>(
        Some(&bob),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let raw = |method: &str, path: String, body: Value| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body: Some(body),
    };

    // A membership with no `expires`: Element Call takes four hours.
    let key = format!("_{user_id}_{device_id}_m.call");
    let state_path = format!(
        "/_matrix/client/v3/rooms/{room_id}/state/{MEMBER}/{}",
        urlencode(&key)
    );
    ui.request::<p::RawRequest>(
        Some(&alice),
        raw(
            "PUT",
            state_path.clone(),
            json!({
                "application": "m.call", "call_id": "", "scope": "m.room",
                "device_id": device_id, "membershipID": format!("{user_id}:{device_id}"),
                "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                "foci_preferred": [],
            }),
        ),
    )
    .await;
    ui.wait(rooms, "the call in the room's summary", |r| {
        let room = r.keyed.get(&room_id)?;
        (room["hasActiveCall"] == true && room["call"]["devices"] == 1).then_some(())
    })
    .await;
    ui.request::<p::RawRequest>(Some(&alice), raw("PUT", state_path, json!({})))
        .await;
    ui.wait(rooms, "no call in the room's summary", |r| {
        (r.keyed.get(&room_id)?["hasActiveCall"] == false).then_some(())
    })
    .await;

    let leave = format!("/_matrix/client/v3/rooms/{room_id}/leave");
    let join = format!("/_matrix/client/v3/rooms/{room_id}/join");
    for rejoin in [false, true] {
        let call = ui
            .subscribe::<p::Call>(
                Some(&alice),
                p::calls::CallParams {
                    room_id: room_id.clone(),
                    widget_id: "live-place".to_owned(),
                    url: "https://call.example.org/".to_owned(),
                    answering: None,
                    launch: None,
                },
            )
            .await;
        // Nothing of the widget's: no message wakes the call.
        ui.request::<p::RawRequest>(Some(&alice), raw("POST", leave.clone(), json!({})))
            .await;
        if rejoin {
            ui.request::<p::RawRequest>(Some(&alice), raw("POST", join.clone(), json!({})))
                .await;
        }
        // Checked as the UI checks the room on screen, half a minute after
        // each answer: some homeservers never sync a leave.
        let what = format!("the call to end with its place (joined again: {rejoin})");
        let mut found = None;
        for _ in 0..4 {
            let next = std::time::Duration::from_secs(31);
            if let Ok(ended) =
                tokio::time::timeout(next, ui.until(&what, |ui| ui.replica(call).ended.clone()))
                    .await
            {
                found = Some(ended);
                break;
            }
            ui.request::<p::RoomCheckMembership>(
                Some(&alice),
                RoomParams {
                    room_id: room_id.clone(),
                },
            )
            .await;
        }
        let ended = found.unwrap_or_else(|| panic!("timed out waiting for {what}"));
        assert!(
            ended.message.contains("no longer in the call's room"),
            "{ended:?}"
        );
        if !rejoin {
            // As the app joins.
            ui.request::<p::RoomJoin>(
                Some(&alice),
                JoinParams {
                    id_or_alias: room_id.clone(),
                    via: vec![],
                },
            )
            .await;
            ui.wait(rooms, "the room to be joined again", |r| {
                (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
            })
            .await;
        }
    }
}

/// A call that runs through the backend as Element Call drives it: what the
/// widget sends goes through the same checks and on to the SDK's driver.
/// The call writes only this device's membership, over nothing of another
/// device's, keeps its record of it on the native host (one per user, named
/// by a hash of the user ID, with this device and the exact key written),
/// refuses a request whose data is no object before the driver reads it
/// (also when a field comes twice, or a redaction names two events), and
/// leaves when it ends.
#[tokio::test(flavor = "multi_thread")]
async fn a_call_writes_only_its_own_membership_through_the_driver() {
    const MEMBER: &str = "org.matrix.msc3401.call.member";
    const WIDGET: &str = "live-call";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("call-boundary");
    let (backend, _host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let whoami = raw_get(
        &mut ui,
        &alice,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await;
    let user_id = whoami["user_id"].as_str().unwrap().to_owned();
    let device_id = whoami["device_id"].as_str().unwrap().to_owned();
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "Call boundary", "preset": "private_chat" }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(rooms, "the room to be joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    let create = raw_get(
        &mut ui,
        &alice,
        format!("/_matrix/client/v3/rooms/{room_id}/state/m.room.create"),
    )
    .await;
    let version = create["room_version"].as_str().unwrap_or("1");
    let tied = ["org.matrix.msc3757", "org.matrix.msc3779"]
        .iter()
        .any(|v| version.starts_with(v));
    let key = format!(
        "{}{user_id}_{device_id}_m.call",
        if tied { "" } else { "_" }
    );
    let state_path = format!(
        "/_matrix/client/v3/rooms/{room_id}/state/{MEMBER}/{}",
        urlencode(&key)
    );
    let put = |body: Value| RawRequestParams {
        method: "PUT".to_owned(),
        path: state_path.clone(),
        query: None,
        body: Some(body),
    };
    // Another device's membership under this device's key: a device named
    // as this device's key also reads (`D_m.call`'s short key).
    ui.request::<p::RawRequest>(
        Some(&alice),
        put(json!({
            "application": "m.call", "call_id": "", "scope": "m.room",
            "device_id": format!("{device_id}_m.call"),
            "membershipID": format!("{user_id}:{device_id}_m.call"),
            "expires": 14_400_000,
            "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
            "foci_preferred": [],
        })),
    )
    .await;

    let call = ui
        .subscribe::<p::Call>(
            Some(&alice),
            p::calls::CallParams {
                room_id: room_id.clone(),
                widget_id: WIDGET.to_owned(),
                url: "https://call.example.org/".to_owned(),
                answering: None,
                launch: None,
            },
        )
        .await;
    let call_id = ui.replica(call).values[0]["callId"]
        .as_str()
        .unwrap()
        .to_owned();
    let say = |message: String| p::calls::FromWidgetParams {
        call_id: call_id.clone(),
        message,
    };
    let request = |id: &str, action: &str, data: Value| {
        json!({ "api": "fromWidget", "widgetId": WIDGET, "requestId": id, "action": action, "data": data })
            .to_string()
    };
    ui.request::<p::CallFromWidget>(
        Some(&alice),
        say(request("loaded", "content_loaded", json!({}))),
    )
    .await;
    // The driver asks what the widget wants, and says what it got.
    let asked = ui
        .wait(call, "the driver to ask for capabilities", |r| {
            to_widget(r)
                .into_iter()
                .find(|m| m["api"] == "toWidget" && m["action"] == "capabilities")
        })
        .await;
    let mut reply = asked.clone();
    reply["response"] = json!({ "capabilities": [
        format!("org.matrix.msc2762.send.state_event:{MEMBER}#{key}"),
        "org.matrix.msc2762.send.event:m.room.redaction",
    ] });
    ui.request::<p::CallFromWidget>(Some(&alice), say(reply.to_string()))
        .await;
    let told = ui
        .wait(call, "the capabilities to be told", |r| {
            to_widget(r)
                .into_iter()
                .find(|m| m["api"] == "toWidget" && m["action"] == "notify_capabilities")
        })
        .await;
    let mut reply = told.clone();
    reply["response"] = json!({});
    ui.request::<p::CallFromWidget>(Some(&alice), say(reply.to_string()))
        .await;

    let own = json!({
        "application": "m.call", "call_id": "", "scope": "m.room",
        "device_id": device_id, "membershipID": format!("{user_id}:{device_id}"),
        "expires": 14_400_000, "m.call.intent": "audio",
        "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
        "foci_preferred": [],
    });
    let write = json!({ "type": MEMBER, "state_key": key, "content": own });

    // Data that is no object is refused before the driver reads it, by the
    // backend's own check, whatever the action: the driver would read an
    // array field by field, and takes an empty one for a request without
    // fields.
    for (id, action, data) in [
        ("array", "send_event", json!([MEMBER, key, own])),
        ("text", "send_event", json!("text")),
        ("null", "send_to_device", Value::Null),
        ("empty", "supported_api_versions", json!([])),
    ] {
        ui.request::<p::CallFromWidget>(Some(&alice), say(request(id, action, data)))
            .await;
        let answered = answer_to(&mut ui, call, id).await;
        assert_eq!(
            answered["error"]["message"], "the request's data is not an object",
            "{id}: {answered}"
        );
    }
    // A field twice: the checks read the message as the driver would.
    let twice = format!(
        r#"{{"api":"fromWidget","widgetId":"{WIDGET}","requestId":"twice","action":"send_event","data":{{"type":"m.room.message","state_key":"{key}","type":"{MEMBER}","content":{{}},"state_key":"elsewhere"}}}}"#
    );
    ui.request::<p::CallFromWidget>(Some(&alice), say(twice))
        .await;
    assert!(answer_to(&mut ui, call, "twice").await["error"].is_object());
    // A redaction that names two events.
    ui.request::<p::CallFromWidget>(
        Some(&alice),
        say(request(
            "redact",
            "send_event",
            json!({ "type": "m.room.redaction", "content": { "redacts": "$a" }, "redacts": "$b" }),
        )),
    )
    .await;
    assert!(answer_to(&mut ui, call, "redact").await["error"].is_object());

    // Over another device's membership: refused, and it stays.
    ui.request::<p::CallFromWidget>(
        Some(&alice),
        say(request("over", "send_event", write.clone())),
    )
    .await;
    let refused = answer_to(&mut ui, call, "over").await;
    assert!(refused["error"].is_object(), "{refused}");
    let held = raw_get(&mut ui, &alice, state_path.clone()).await;
    assert_eq!(held["device_id"], format!("{device_id}_m.call"));

    // Over nothing: written, and recorded on the host under the user, with
    // this device and the exact key, as written.
    ui.request::<p::RawRequest>(Some(&alice), put(json!({})))
        .await;
    ui.request::<p::CallFromWidget>(
        Some(&alice),
        say(request("join", "send_event", write.clone())),
    )
    .await;
    let joined = answer_to(&mut ui, call, "join").await;
    assert!(joined["event_id"].is_string(), "{joined}");
    let record = {
        use sha2::Digest;
        let hash: String = sha2::Sha256::digest(user_id.as_bytes())
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        dir.join("values")
            .join(format!("call_memberships_{hash}.json"))
    };
    let recorded: Value = serde_json::from_str(
        &tokio::fs::read_to_string(&record)
            .await
            .expect("the record"),
    )
    .expect("the record is JSON");
    let entries = recorded.as_array().expect("the record's entries");
    assert!(
        entries.iter().any(|entry| entry["key"] == json!(key)
            && entry["device_id"] == json!(device_id)
            && entry["sent"].is_u64()),
        "{recorded}"
    );

    // The call ends without its widget leaving: the backend leaves what it
    // wrote, and keeps the room recorded for a later look.
    ui.unsubscribe(call);
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let held = raw_get(&mut ui, &alice, state_path.clone()).await;
        if held == json!({}) && record.exists() {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the call was not left: {held}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

fn urlencode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// What Developer Tools reads and writes. The account's client goes through
/// a proxy that refuses every classic sync, so nothing here can rest on one:
/// such a sync of its own could take the device's to-device messages away
/// from its running sync on some homeservers.
#[tokio::test(flavor = "multi_thread")]
async fn developer_tools_read_and_write_matrix_events() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |seen| {
        let path = seen.path.trim_end_matches('/');
        if path.ends_with("/v3/sync") || path.ends_with("/r0/sync") {
            Verdict::Answer(
                403,
                json!({ "errcode": "M_FORBIDDEN", "error": "no classic sync in this test" }),
            )
        } else {
            Verdict::Forward
        }
    })
    .await;
    let dir = data_dir("developer-tools");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = login(&mut ui, &proxy.url, &accounts[0]).await;

    let session = ui
        .subscribe::<p::SessionStream>(Some(&account), Empty {})
        .await;
    let device_id = ui
        .wait(session, "the current device ID", |r| {
            r.value["deviceId"].as_str().map(str::to_owned)
        })
        .await;

    // The host's writer receives the current device's credential. Only the
    // homeserver sees its value; a failure never prints it.
    let mut copied = None;
    backend
        .copy_access_token(&account, |token| {
            copied = Some(token);
            Ok(())
        })
        .unwrap();
    let token = copied.take().expect("the clipboard writer was called");
    let http = matrix_sdk::reqwest::Client::new();
    let identity = http
        .get(format!("{homeserver}/_matrix/client/v3/account/whoami"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let identity: Value = serde_json::from_slice(&identity).unwrap();
    assert_eq!(identity["user_id"], account);
    assert_eq!(identity["device_id"], device_id);

    let mut wrong_account_called = false;
    assert!(
        backend
            .copy_access_token("@missing:example.org", |_| {
                wrong_account_called = true;
                Ok(())
            })
            .is_err()
    );
    assert!(!wrong_account_called);

    // The page's own sync, classic or sliding, is refused before it reaches
    // the homeserver.
    for (method, path) in [
        ("GET", "/_matrix/client/v3/sync"),
        ("GET", "/_matrix/client/v3/%73ync/"),
        ("GET", "/_matrix/client/v3/joined_rooms/../sync"),
        (
            "POST",
            "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync",
        ),
    ] {
        let error = ui
            .try_request::<p::RawRequest>(
                Some(&account),
                RawRequestParams {
                    method: method.to_owned(),
                    path: path.to_owned(),
                    query: Some(vec![
                        ("timeout".to_owned(), "0".to_owned()),
                        ("dirac_devtools_probe".to_owned(), "1".to_owned()),
                    ]),
                    body: (method == "POST").then(|| json!({})),
                },
            )
            .await
            .expect_err("a sync of the page's own is refused");
        assert_eq!(error.code, ErrorCode::BadRequest, "{path}");
    }
    assert_eq!(proxy.count("dirac_devtools_probe"), 0);

    // A value another client of the account writes, straight to the
    // homeserver: the device learns of it from its running sync alone.
    let write_elsewhere = |path: String, content: Value| {
        let http = http.clone();
        let token = token.clone();
        let homeserver = homeserver.clone();
        async move {
            http.put(format!("{homeserver}{path}"))
                .bearer_auth(token)
                .header("content-type", "application/json")
                .body(content.to_string())
                .send()
                .await
                .unwrap()
                .error_for_status()
                .unwrap();
        }
    };
    let data_type = format!("com.example.devtools.{device_id}");
    let content = json!({ "flag": true, "nested": { "label": "diagnostics" } });
    let global = ui
        .subscribe::<p::AccountDataEvents>(Some(&account), ListAccountDataParams { room_id: None })
        .await;
    ui.request::<p::AccountSetData>(
        Some(&account),
        SetAccountDataParams {
            event_type: data_type.clone(),
            content: content.clone(),
            room_id: None,
        },
    )
    .await;
    ui.wait(global, "the global write", |r| {
        (r.keyed.get(&data_type)?["content"] == content).then_some(())
    })
    .await;
    listed(&mut ui, &account, None, &data_type, &content).await;
    let elsewhere = json!({ "flag": "changed by another client" });
    write_elsewhere(
        format!("/_matrix/client/v3/user/{account}/account_data/{data_type}"),
        elsewhere.clone(),
    )
    .await;
    ui.wait(global, "the global change another client made", |r| {
        (r.keyed.get(&data_type)?["content"] == elsewhere).then_some(())
    })
    .await;
    listed(&mut ui, &account, None, &data_type, &elsewhere).await;

    // A room the account is not in has nothing to list.
    let error = ui
        .try_request::<p::AccountListData>(
            Some(&account),
            ListAccountDataParams {
                room_id: Some("!nowhere:example.org".to_owned()),
            },
        )
        .await
        .expect_err("an unknown room is refused");
    assert_eq!(error.code, ErrorCode::NotFound);

    let rooms = ui.subscribe::<p::Rooms>(Some(&account), Empty {}).await;
    let room_type = format!("{data_type}.room");
    let room_content = json!({ "flag": false, "nested": { "label": "room diagnostics" } });
    for is_space in [false, true] {
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&account),
                CreateRoomParams {
                    request: if is_space {
                        json!({ "preset": "private_chat", "creation_content": { "type": "m.space" } })
                    } else {
                        json!({ "preset": "private_chat" })
                    },
                },
            )
            .await
            .room_id;
        // Room Settings is reachable once the backend knows the joined room.
        ui.wait(rooms, "the new room or space in the room list", |r| {
            (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
        })
        .await;
        let scoped = ui
            .subscribe::<p::AccountDataEvents>(
                Some(&account),
                ListAccountDataParams {
                    room_id: Some(room_id.clone()),
                },
            )
            .await;
        ui.request::<p::AccountSetData>(
            Some(&account),
            SetAccountDataParams {
                event_type: room_type.clone(),
                content: room_content.clone(),
                room_id: Some(room_id.clone()),
            },
        )
        .await;
        ui.wait(scoped, "the room write", |r| {
            (r.keyed.get(&room_type)?["content"] == room_content).then_some(())
        })
        .await;
        listed(&mut ui, &account, Some(&room_id), &room_type, &room_content).await;
        let elsewhere = json!({ "flag": "room changed by another client", "space": is_space });
        write_elsewhere(
            format!(
                "/_matrix/client/v3/user/{account}/rooms/{}/account_data/{room_type}",
                urlencode(&room_id)
            ),
            elsewhere.clone(),
        )
        .await;
        ui.wait(scoped, "the room change another client made", |r| {
            (r.keyed.get(&room_type)?["content"] == elsewhere).then_some(())
        })
        .await;
        listed(&mut ui, &account, Some(&room_id), &room_type, &elsewhere).await;
        // Each scope lists its own.
        assert!(!ui.replica(global).keyed.contains_key(&room_type));
        assert!(!ui.replica(scoped).keyed.contains_key(&data_type));
        ui.unsubscribe(scoped);

        let sent = ui
            .request::<p::RoomSetState>(
                Some(&account),
                SetStateParams {
                    room_id: room_id.clone(),
                    event_type: data_type.clone(),
                    state_key: "example/key".to_owned(),
                    content: content.clone(),
                },
            )
            .await;
        let events = ui
            .request::<p::RawRequest>(
                Some(&account),
                RawRequestParams {
                    method: "GET".to_owned(),
                    path: format!("/_matrix/client/v3/rooms/{room_id}/state"),
                    query: None,
                    body: None,
                },
            )
            .await;
        assert!(events.as_array().unwrap().iter().any(|event| {
            event["type"] == data_type
                && event["event_id"] == sent.event_id
                && event["state_key"] == "example/key"
                && event["content"] == content
        }));
    }
    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(dir);
}

/// Waits until `account.listData` reads this value from the device's store.
async fn listed(
    ui: &mut Ui,
    account: &str,
    room_id: Option<&str>,
    event_type: &str,
    content: &Value,
) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
    loop {
        let entries = ui
            .request::<p::AccountListData>(
                Some(account),
                ListAccountDataParams {
                    room_id: room_id.map(str::to_owned),
                },
            )
            .await;
        if entries
            .iter()
            .any(|entry| entry.event_type == event_type && &entry.content == content)
        {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "{event_type} = {content} never reached the store for {room_id:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
}

/// Raw events sent from Developer Tools into an encrypted room go out as
/// v1.9.3 sent them: a redaction as a redaction, and content that is already
/// encrypted as it is, both through the room's send queue; anything else is
/// encrypted.
#[tokio::test(flavor = "multi_thread")]
async fn developer_tools_send_raw_redactions_and_envelopes_as_given() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("developer-tools-raw");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let account = login(&mut ui, &homeserver, &accounts[0]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&account), Empty {}).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&account),
            CreateRoomParams {
                request: json!({
                    "preset": "private_chat",
                    "room_version": "11",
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
    ui.wait(rooms, "the new room", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;
    let raw = |event_type: &str, content: Value, txn_id: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content,
        event_type: Some(event_type.to_owned()),
        reply_to: None,
        txn_id: Some(txn_id.to_owned()),
    };
    let stamp = dirac_core::util::random_id();

    send_text_with_txn(
        &mut ui,
        &account,
        &room_id,
        "to be removed",
        &format!("dt-target-{stamp}"),
    )
    .await;
    let target = sent_event(&mut ui, &account, &room_id, &format!("dt-target-{stamp}")).await;
    assert_eq!(r_str(&target, "type"), "m.room.encrypted");
    let target_id = r_str(&target, "event_id").to_owned();

    // A redaction: the homeserver sees one, in the clear, as the spec has it.
    let reason = format!("removed from Developer Tools {stamp}");
    let txn = format!("dt-redaction-{stamp}");
    ui.request::<p::TimelineSend>(
        Some(&account),
        raw(
            "m.room.redaction",
            json!({ "redacts": target_id, "reason": reason }),
            &txn,
        ),
    )
    .await;
    let redaction = sent_event(&mut ui, &account, &room_id, &txn).await;
    assert_eq!(r_str(&redaction, "type"), "m.room.redaction");
    assert_eq!(redaction["content"]["redacts"], target_id);
    assert_eq!(redaction["content"]["reason"], reason);

    // Content that is already encrypted goes as it is, not in a second
    // envelope.
    let envelope = json!({
        "algorithm": "m.megolm.v1.aes-sha2",
        "ciphertext": format!("DevToolsCiphertext{stamp}"),
        "device_id": "DEVTOOLSDEVICE",
        "sender_key": "IlRMeOPX2e0MurIyfWEucYBRVOEEUMrOHqn8mLqMjA0",
        "session_id": format!("devtools-session-{stamp}"),
    });
    let txn = format!("dt-envelope-{stamp}");
    ui.request::<p::TimelineSend>(
        Some(&account),
        raw("m.room.encrypted", envelope.clone(), &txn),
    )
    .await;
    let sent = sent_event(&mut ui, &account, &room_id, &txn).await;
    assert_eq!(r_str(&sent, "type"), "m.room.encrypted");
    assert_eq!(sent["content"], envelope);

    // Anything else is encrypted, a custom type too.
    let txn = format!("dt-custom-{stamp}");
    ui.request::<p::TimelineSend>(
        Some(&account),
        raw(
            "org.example.devtools",
            json!({ "secret": format!("never in the clear {stamp}") }),
            &txn,
        ),
    )
    .await;
    let sent = sent_event(&mut ui, &account, &room_id, &txn).await;
    assert_eq!(r_str(&sent, "type"), "m.room.encrypted");
    assert!(!sent["content"].to_string().contains("never in the clear"));
    assert_eq!(sent["content"]["algorithm"], "m.megolm.v1.aes-sha2");

    ui.request::<p::RoomLeave>(Some(&account), RoomParams { room_id })
        .await;
    backend.shutdown().await;
    drop(ui);
    drop(backend);
    let _ = std::fs::remove_dir_all(dir);
}

/// A caller whose calls did not connect tries again: each new attempt rings,
/// up to three in ten minutes in one room, and the next is silent. The same
/// ring read again, as a sync can bring it, never rings again: not while it
/// rings, and not once it was declined.
#[tokio::test(flavor = "multi_thread")]
async fn a_few_attempts_at_a_call_ring_and_a_ring_read_again_does_not() {
    const MEMBER: &str = "org.matrix.msc3401.call.member";
    const RING: &str = "org.matrix.msc4075.rtc.notification";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // The callee's syncs pass a proxy, which brings a ring again when the
    // test says so, after the events of a sync of the room. Other answers
    // pass as the homeserver gave them.
    let replay: Arc<std::sync::Mutex<Option<(String, Value)>>> = Default::default();
    let replayed = Arc::new(tokio::sync::Notify::new());
    let proxy = {
        let (replay, replayed) = (replay.clone(), replayed.clone());
        Proxy::start(&homeserver, move |seen| {
            if !seen.path.ends_with("simplified_msc3575/sync") || replay.lock().unwrap().is_none() {
                return Verdict::Forward;
            }
            let (replay, replayed) = (replay.clone(), replayed.clone());
            Verdict::Edit(Box::new(move |status, mut body| {
                let mut wanted = replay.lock().unwrap();
                if let Some((room_id, event)) = wanted.as_ref()
                    && let Some(timeline) =
                        body["rooms"][room_id.as_str()]["timeline"].as_array_mut()
                    && !timeline.is_empty()
                {
                    timeline.push(event.clone());
                    *wanted = None;
                    replayed.notify_one();
                }
                drop(wanted);
                (status, body)
            }))
        })
        .await
    };

    let dir = data_dir("call-attempts");
    let (backend, _host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let caller = login(&mut ui, &homeserver, &accounts[7]).await;
    let callee = login(&mut ui, &proxy.url, &accounts[8]).await;
    let whoami = raw_get(
        &mut ui,
        &caller,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await;
    let caller_id = whoami["user_id"].as_str().unwrap().to_owned();
    let device_id = whoami["device_id"].as_str().unwrap().to_owned();
    let callee_id = raw_get(
        &mut ui,
        &callee,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await["user_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let raw = |method: &str, path: String, body: Value| RawRequestParams {
        method: method.to_owned(),
        path,
        query: None,
        body: Some(body),
    };

    // A direct chat of the two, and the callee's account says so.
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&caller),
            CreateRoomParams {
                request: json!({
                    "preset": "private_chat", "is_direct": true, "invite": [callee_id],
                }),
            },
        )
        .await
        .room_id;
    ui.request::<p::RoomJoin>(
        Some(&callee),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let direct_path = format!(
        "/_matrix/client/v3/user/{}/account_data/m.direct",
        urlencode(&callee_id)
    );
    let mut direct = raw_get(&mut ui, &callee, direct_path.clone()).await;
    if direct.get("error").is_some() || !direct.is_object() {
        direct = json!({});
    }
    let chats = direct
        .as_object_mut()
        .unwrap()
        .entry(caller_id.clone())
        .or_insert_with(|| json!([]));
    if !chats.is_array() {
        *chats = json!([]);
    }
    chats.as_array_mut().unwrap().push(json!(room_id));
    ui.request::<p::RawRequest>(Some(&callee), raw("PUT", direct_path, direct))
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&callee), Empty {}).await;
    ui.wait(rooms, "the direct chat with the caller", |r| {
        let room = r.keyed.get(&room_id)?;
        (room["membership"] == "joined"
            && room["directTargets"]
                .as_array()?
                .iter()
                .any(|target| target == caller_id.as_str()))
        .then_some(())
    })
    .await;
    // The callee knows the caller is in the room, as the member list loads
    // it: a homeserver that loads members lazily may not have sent it yet,
    // and a call of someone not known to be in the room does not count.
    let members = ui
        .subscribe::<p::Members>(
            Some(&callee),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    ui.wait(members, "the caller among the members", |r| {
        (r.keyed.get(&caller_id)?["membership"] == "joined").then_some(())
    })
    .await;
    ui.unsubscribe(members);
    let incoming = ui
        .subscribe::<p::IncomingCalls>(Some(&callee), Empty {})
        .await;

    let create = raw_get(
        &mut ui,
        &caller,
        format!("/_matrix/client/v3/rooms/{room_id}/state/m.room.create"),
    )
    .await;
    let version = create["room_version"].as_str().unwrap_or("1");
    let tied = ["org.matrix.msc3757", "org.matrix.msc3779"]
        .iter()
        .any(|v| version.starts_with(v));
    let key = format!(
        "{}{caller_id}_{device_id}_m.call",
        if tied { "" } else { "_" }
    );
    let state_path = format!(
        "/_matrix/client/v3/rooms/{room_id}/state/{MEMBER}/{}",
        urlencode(&key)
    );
    let ringing = |r: &Replica| -> Vec<Value> { r.value.as_array().cloned().unwrap_or_default() };

    // Four attempts within a minute or two, as a caller whose calls do not
    // connect makes them: each joins the call again and rings anew, but for
    // the fourth.
    let mut attempts = Vec::new();
    for attempt in 0..4 {
        let started = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64;
        let membership = ui
            .request::<p::RawRequest>(
                Some(&caller),
                raw(
                    "PUT",
                    state_path.clone(),
                    json!({
                        "application": "m.call", "call_id": "", "scope": "m.room",
                        "device_id": device_id,
                        "membershipID": format!("{caller_id}:{device_id}:{attempt}"),
                        "created_ts": started,
                        "expires": 14_400_000,
                        "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                        "foci_preferred": [],
                    }),
                ),
            )
            .await["event_id"]
            .as_str()
            .unwrap()
            .to_owned();
        let notification = ui
            .request::<p::RawRequest>(
                Some(&caller),
                raw(
                    "PUT",
                    format!(
                        "/_matrix/client/v3/rooms/{room_id}/send/{RING}/test-raw-attempt-{started}-{attempt}"
                    ),
                    json!({
                        "m.mentions": { "user_ids": [], "room": true },
                        "notification_type": "ring",
                        "m.relates_to": { "rel_type": "m.reference", "event_id": membership },
                        "sender_ts": started,
                        "lifetime": 30_000,
                        "m.call.intent": "audio",
                    }),
                ),
            )
            .await["event_id"]
            .as_str()
            .unwrap()
            .to_owned();
        if attempt == 3 {
            // Over the limit: the callee reads it, and nothing rings.
            ui.wait(rooms, "the fourth attempt read", |r| {
                (r.keyed.get(&room_id)?["latest"]["eventId"] == notification.as_str()).then_some(())
            })
            .await;
            let settle = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < settle {
                ui.pump(std::time::Duration::from_millis(250)).await;
                assert!(
                    ringing(ui.replica(incoming)).is_empty(),
                    "the fourth attempt in ten minutes rang"
                );
            }
            break;
        }
        let ring = ui
            .wait(incoming, &format!("attempt {} to ring", attempt + 1), |r| {
                ringing(r)
                    .into_iter()
                    .find(|ring| ring["notification"] == notification.as_str())
            })
            .await;
        assert_eq!(ring["roomId"], room_id.as_str());
        assert_eq!(ring["callerDevice"], device_id.as_str());
        assert_eq!(ring["generation"], started);
        attempts.push(ring);
        if attempt != 2 {
            continue;
        }

        // The third ring, read again through a sync while it rings: still
        // the one ring, unchanged.
        let ring = attempts[2].clone();
        let mut ring_events = BTreeMap::new();
        for which in [&attempts[0], &ring] {
            let id = which["notification"].as_str().unwrap().to_owned();
            let event = raw_get(
                &mut ui,
                &callee,
                format!("/_matrix/client/v3/rooms/{room_id}/event/{id}"),
            )
            .await;
            assert_eq!(event["event_id"], id.as_str(), "{event}");
            ring_events.insert(id, event);
        }
        let again = |what: &'static str, which: &Value| {
            let event = ring_events[which["notification"].as_str().unwrap()].clone();
            *replay.lock().unwrap() = Some((room_id.clone(), event));
            what
        };
        let what = again("the third ring read again", &ring);
        let mut sent = 0;
        let mut marker = |text: &str| {
            sent += 1;
            raw(
                "PUT",
                format!(
                    "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-marker-{started}-{sent}"
                ),
                json!({ "msgtype": "m.text", "body": text }),
            )
        };
        // A sync waiting since before is passed on as it was: messages
        // follow until a sync of the room brings the ring again.
        let deadline = std::time::Instant::now() + PATIENCE;
        loop {
            ui.request::<p::RawRequest>(Some(&caller), marker(what))
                .await;
            let step = std::time::Duration::from_secs(2);
            if tokio::time::timeout(step, replayed.notified())
                .await
                .is_ok()
            {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "timed out waiting for {what}"
            );
        }
        let settle = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while std::time::Instant::now() < settle {
            ui.pump(std::time::Duration::from_millis(250)).await;
            assert_eq!(ringing(ui.replica(incoming)), vec![ring.clone()], "{what}");
        }

        // Declined, then read again: it stays declined, and so does an
        // older attempt read again.
        let decline: p::calls::RingRef = serde_json::from_value(json!({
            "roomId": ring["roomId"], "caller": ring["sender"],
            "callerDevice": ring["callerDevice"], "generation": ring["generation"],
            "notification": ring["notification"],
        }))
        .unwrap();
        ui.request::<p::CallDecline>(Some(&callee), decline).await;
        ui.wait(incoming, "the declined ring to go", |r| {
            ringing(r).is_empty().then_some(())
        })
        .await;
        for (what, which) in [
            ("the declined ring read again", ring.clone()),
            ("an older attempt read again", attempts[0].clone()),
        ] {
            let what = again(what, &which);
            let deadline = std::time::Instant::now() + PATIENCE;
            loop {
                ui.request::<p::RawRequest>(Some(&caller), marker(what))
                    .await;
                let step = std::time::Duration::from_secs(2);
                if tokio::time::timeout(step, replayed.notified())
                    .await
                    .is_ok()
                {
                    break;
                }
                assert!(
                    std::time::Instant::now() < deadline,
                    "timed out waiting for {what}"
                );
            }
            let settle = std::time::Instant::now() + std::time::Duration::from_secs(5);
            while std::time::Instant::now() < settle {
                ui.pump(std::time::Duration::from_millis(250)).await;
                assert!(ringing(ui.replica(incoming)).is_empty(), "{what}");
            }
        }
    }
    // Each attempt was a ring of its own.
    let notifications: std::collections::BTreeSet<_> = attempts
        .iter()
        .map(|ring| ring["notification"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(notifications.len(), 3);
}

/// What a [`KeyShares`] proxy saw of one account's room keys and messages.
#[derive(Default)]
struct KeyTraffic {
    /// The devices each to-device message with a room key went to, in order.
    shares: Vec<std::collections::BTreeSet<(String, String)>>,
    /// The Megolm session of each encrypted message sent, in order.
    sessions: Vec<String>,
    /// The members fetched, by room.
    member_fetches: Vec<String>,
    /// How many encryption sync answers named each user's changed devices.
    device_changes: BTreeMap<String, usize>,
    /// How many encryption sync requests went out.
    encryption_syncs: usize,
    /// How many `/keys/query` and `/keys/claim` requests went out.
    key_requests: usize,
}

/// A proxy that records [`KeyTraffic`].
async fn key_shares(homeserver: &str) -> (Proxy, Arc<std::sync::Mutex<KeyTraffic>>) {
    let traffic = Arc::new(std::sync::Mutex::new(KeyTraffic::default()));
    let seen_traffic = traffic.clone();
    let proxy = Proxy::start(homeserver, move |seen| {
        let mut traffic = seen_traffic.lock().unwrap();
        if seen.method == "PUT" && seen.path.contains("/sendToDevice/m.room.encrypted/") {
            let devices = seen.body["messages"]
                .as_object()
                .into_iter()
                .flatten()
                .flat_map(|(user, devices)| {
                    devices
                        .as_object()
                        .into_iter()
                        .flatten()
                        .map(move |(device, _)| (user.clone(), device.clone()))
                })
                .collect();
            traffic.shares.push(devices);
        } else if seen.method == "PUT" && seen.path.contains("/send/m.room.encrypted/") {
            traffic.sessions.push(
                seen.body["session_id"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
            );
        } else if seen.method == "GET" && seen.path.ends_with("/members") {
            traffic.member_fetches.push(seen.path.to_owned());
        } else if seen.method == "POST"
            && (seen.path.ends_with("/keys/query") || seen.path.ends_with("/keys/claim"))
        {
            traffic.key_requests += 1;
        } else if seen.method == "POST"
            && seen.path.ends_with("/sync")
            && (seen.body["conn_id"] == "encryption"
                || seen.body["extensions"]["e2ee"]["enabled"] == true)
        {
            traffic.encryption_syncs += 1;
            let traffic = seen_traffic.clone();
            return Verdict::Edit(Box::new(move |status, body| {
                let changed = body["extensions"]["e2ee"]["device_lists"]["changed"].clone();
                let mut traffic = traffic.lock().unwrap();
                for user in changed.as_array().into_iter().flatten() {
                    if let Some(user) = user.as_str() {
                        *traffic.device_changes.entry(user.to_owned()).or_default() += 1;
                    }
                }
                (status, body)
            }));
        }
        Verdict::Forward
    })
    .await;
    (proxy, traffic)
}

/// Waits until `done` holds of what the proxy saw.
async fn until_traffic(
    traffic: &std::sync::Mutex<KeyTraffic>,
    what: &str,
    done: impl Fn(&KeyTraffic) -> bool,
) {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    while !done(&traffic.lock().unwrap()) {
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for: {what}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
}

/// Waits until the encryption sync told the account that `user`'s devices
/// changed (more than `before` times) and the account went on to its next
/// request, so that it has taken the change in.
async fn until_devices_changed(traffic: &std::sync::Mutex<KeyTraffic>, user: &str, before: usize) {
    until_traffic(traffic, "the change of devices to reach the sender", |t| {
        t.device_changes.get(user).copied().unwrap_or_default() > before
    })
    .await;
    let syncs = traffic.lock().unwrap().encryption_syncs;
    until_traffic(traffic, "the next encryption sync", |t| {
        t.encryption_syncs > syncs
    })
    .await;
}

async fn device_id_of(ui: &mut Ui, account: &str) -> String {
    let whoami = raw_get(ui, account, "/_matrix/client/v3/account/whoami".to_owned()).await;
    whoami["device_id"]
        .as_str()
        .unwrap_or_else(|| panic!("no device in {whoami}"))
        .to_owned()
}

/// The user writing in an encrypted room gets it ready for the message, as
/// v1.9.3 did: the members' devices have the room key before the message is
/// sent, and the message goes out with that key and nothing shared first.
/// The message still goes by the room as it is when it is sent: a device
/// that appeared since gets the key, a member who left or a device deleted
/// since makes the key change. A room not known to be encrypted is left
/// alone, and preparing again changes nothing.
#[tokio::test(flavor = "multi_thread")]
async fn an_encrypted_room_is_ready_before_the_first_message() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Accounts whose devices no other test signs out: a device signed out
    // of a member's account would change the room key on its own.
    assert!(accounts.len() >= 16, "this test needs a sixteenth account");
    let (proxy, traffic) = key_shares(&homeserver).await;
    let dir = data_dir("prepare-to-encrypt");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &proxy.url, &accounts[15]).await;
    let bob = login(&mut ui, &homeserver, &accounts[12]).await;
    let carol = login(&mut ui, &homeserver, &accounts[7]).await;
    for account in [&alice, &bob, &carol] {
        let session = ui
            .subscribe::<p::SessionStream>(Some(account), Empty {})
            .await;
        ui.wait(session, "the first sync", |r| {
            (r.value["roomListLoaded"] == true).then_some(())
        })
        .await;
        ui.unsubscribe(session);
    }
    let bob_device = device_id_of(&mut ui, &bob).await;
    let carol_device = device_id_of(&mut ui, &carol).await;
    let prepare = |room_id: &str| RoomParams {
        room_id: room_id.to_owned(),
    };

    // A room that is not encrypted: preparing it asks the homeserver
    // nothing about its members and shares nothing.
    let plain = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({ "name": "Notice board", "invite": [bob.clone()] }),
            },
        )
        .await
        .room_id;
    let alice_rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(alice_rooms, "the plain room", |r| {
        r.keyed
            .get(&plain)
            .filter(|room| room["encrypted"] == false && room["encryptionKnown"] == true)
            .map(|_| ())
    })
    .await;
    assert!(
        !ui.request::<p::RoomPrepareToEncrypt>(Some(&alice), prepare(&plain))
            .await,
        "nothing prepared in a room not encrypted"
    );
    {
        let traffic = traffic.lock().unwrap();
        assert!(
            !traffic
                .shares
                .iter()
                .any(|share| share.iter().any(|(user, _)| *user == bob)),
            "{:?}",
            traffic.shares
        );
        let encoded = plain.replace('!', "%21").replace(':', "%3A");
        assert!(
            !traffic
                .member_fetches
                .iter()
                .any(|path| path.contains(&plain) || path.contains(&encoded)),
            "{:?}",
            traffic.member_fetches
        );
    }

    // The encrypted room, with Bob and Carol in it.
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&alice),
            CreateRoomParams {
                request: json!({
                    "name": "Night shift",
                    "preset": "private_chat",
                    "invite": [bob.clone(), carol.clone()],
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
    for account in [&bob, &carol] {
        ui.request::<p::RoomJoin>(
            Some(account),
            JoinParams {
                id_or_alias: room_id.clone(),
                via: vec![],
            },
        )
        .await;
    }
    let members = ui
        .subscribe::<p::Members>(Some(&alice), prepare(&room_id))
        .await;
    ui.wait(members, "Bob and Carol in the room", |r| {
        [&bob, &carol]
            .iter()
            .all(|user| {
                r.keyed
                    .get(*user)
                    .is_some_and(|m| m["membership"] == "joined")
            })
            .then_some(())
    })
    .await;
    ui.wait(alice_rooms, "the encrypted room", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["encrypted"] == true)
            .map(|_| ())
    })
    .await;
    let send = |body: &str| SendParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    };
    let shared_with = |traffic: &KeyTraffic, from: usize, user: &str, device: &str| {
        traffic.shares[from..]
            .iter()
            .any(|share| share.contains(&(user.to_owned(), device.to_owned())))
    };

    // A window shows Alice's account, as the app's does: a room is kept
    // ready for a message only then.
    let _shown = ui
        .subscribe::<p::OwnPresenceStream>(Some(&alice), Empty {})
        .await;
    // Alice has the room open, as the app has before anyone writes: her
    // timeline subscribes to the room, and its first answer, which leaves
    // the member list to be loaded again, comes before the preparation. A
    // message Bob sends after she opened it shows that it came.
    let alice_timeline = ui
        .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
        .await;
    ui.request::<p::TimelineSend>(
        Some(&bob),
        SendParams {
            room_id: room_id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": "Bob is in" }),
            event_type: None,
            reply_to: None,
            txn_id: None,
        },
    )
    .await;
    ui.wait(alice_timeline, "Alice to see Bob's message", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "Bob is in")
            .then_some(())
    })
    .await;

    // Preparing gives Bob's and Carol's devices the room key.
    assert!(
        ui.request::<p::RoomPrepareToEncrypt>(Some(&alice), prepare(&room_id))
            .await
    );
    let prepared = traffic.lock().unwrap().shares.len();
    {
        let traffic = traffic.lock().unwrap();
        assert!(
            shared_with(&traffic, 0, &bob, &bob_device),
            "{:?}",
            traffic.shares
        );
        assert!(
            shared_with(&traffic, 0, &carol, &carol_device),
            "{:?}",
            traffic.shares
        );
        assert!(traffic.sessions.is_empty());
    }
    // Preparing again shares nothing more.
    assert!(
        ui.request::<p::RoomPrepareToEncrypt>(Some(&alice), prepare(&room_id))
            .await
    );
    assert_eq!(traffic.lock().unwrap().shares.len(), prepared);

    // The message goes out with the key already shared, and Bob reads it.
    // Unless a member's devices changed meanwhile (another test may sign in
    // to one of these accounts), it goes on what the preparation found: the
    // homeserver is asked nothing about the members or their devices.
    let bob_timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    let asked = |t: &KeyTraffic| {
        (
            t.member_fetches.len(),
            t.key_requests,
            t.device_changes.values().sum::<usize>(),
        )
    };
    let before = asked(&traffic.lock().unwrap());
    ui.request::<p::TimelineSend>(Some(&alice), send("the first round"))
        .await;
    until_traffic(&traffic, "the first message", |t| t.sessions.len() == 1).await;
    {
        let traffic = traffic.lock().unwrap();
        assert_eq!(
            traffic.shares.len(),
            prepared,
            "nothing is shared for the message"
        );
        let after = asked(&traffic);
        if after.2 == before.2 {
            assert_eq!(after, before, "nothing asked after the preparation");
        }
    }
    ui.wait(bob_timeline, "Bob to read the first message", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "the first round")
            .then_some(())
    })
    .await;
    let first_session = traffic.lock().unwrap().sessions[0].clone();

    // Bob signs in on a phone after another preparation: the next message
    // gives it the key, the same key, and it reads the message.
    assert!(
        ui.request::<p::RoomPrepareToEncrypt>(Some(&alice), prepare(&room_id))
            .await
    );
    let phone_dir = data_dir("prepare-to-encrypt-phone");
    let phone_backend = start(&phone_dir).await;
    let mut phone = Ui::connect(&phone_backend);
    let changes = traffic
        .lock()
        .unwrap()
        .device_changes
        .get(&bob)
        .copied()
        .unwrap_or_default();
    let bob_phone = login(&mut phone, &homeserver, &accounts[12]).await;
    let phone_device = device_id_of(&mut phone, &bob_phone).await;
    until_devices_changed(&traffic, &bob, changes).await;
    let phone_timeline = phone
        .subscribe::<p::Timeline>(Some(&bob_phone), live_timeline(&room_id))
        .await;
    let before = traffic.lock().unwrap().shares.len();
    ui.request::<p::TimelineSend>(Some(&alice), send("the second round"))
        .await;
    until_traffic(&traffic, "the second message", |t| t.sessions.len() == 2).await;
    {
        let traffic = traffic.lock().unwrap();
        assert!(
            shared_with(&traffic, before, &bob, &phone_device),
            "{:?}",
            traffic.shares
        );
        assert!(
            !shared_with(&traffic, before, &bob, &bob_device),
            "{:?}",
            traffic.shares
        );
        assert_eq!(traffic.sessions[1], first_session, "the same key");
    }
    phone
        .wait(
            phone_timeline,
            "the phone to read the second message",
            |r| {
                messages(&r.list)
                    .iter()
                    .any(|(_, body)| *body == "the second round")
                    .then_some(())
            },
        )
        .await;

    // Carol leaves after another preparation: the next message has a new
    // key, which her device does not get.
    assert!(
        ui.request::<p::RoomPrepareToEncrypt>(Some(&alice), prepare(&room_id))
            .await
    );
    ui.request::<p::RoomLeave>(Some(&carol), prepare(&room_id))
        .await;
    ui.wait(members, "Carol to have left", |r| {
        r.keyed
            .get(&carol)
            .is_none_or(|m| m["membership"] == "left")
            .then_some(())
    })
    .await;
    let before = traffic.lock().unwrap().shares.len();
    ui.request::<p::TimelineSend>(Some(&alice), send("the third round"))
        .await;
    until_traffic(&traffic, "the third message", |t| t.sessions.len() == 3).await;
    let third_session = {
        let traffic = traffic.lock().unwrap();
        assert_ne!(traffic.sessions[2], first_session, "a new key");
        assert!(
            shared_with(&traffic, before, &bob, &bob_device),
            "{:?}",
            traffic.shares
        );
        assert!(
            !shared_with(&traffic, before, &carol, &carol_device),
            "{:?}",
            traffic.shares
        );
        traffic.sessions[2].clone()
    };
    ui.wait(bob_timeline, "Bob to read the third message", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "the third round")
            .then_some(())
    })
    .await;

    // Bob's phone is signed out after another preparation: the next message
    // has a new key, which the phone does not get.
    assert!(
        ui.request::<p::RoomPrepareToEncrypt>(Some(&alice), prepare(&room_id))
            .await
    );
    let changes = traffic
        .lock()
        .unwrap()
        .device_changes
        .get(&bob)
        .copied()
        .unwrap_or_default();
    phone
        .request::<p::AuthLogout>(Some(&bob_phone), Empty {})
        .await;
    until_devices_changed(&traffic, &bob, changes).await;
    let before = traffic.lock().unwrap().shares.len();
    ui.request::<p::TimelineSend>(Some(&alice), send("the fourth round"))
        .await;
    until_traffic(&traffic, "the fourth message", |t| t.sessions.len() == 4).await;
    {
        let traffic = traffic.lock().unwrap();
        assert_ne!(traffic.sessions[3], third_session, "a new key");
        assert!(
            shared_with(&traffic, before, &bob, &bob_device),
            "{:?}",
            traffic.shares
        );
        assert!(
            !shared_with(&traffic, before, &bob, &phone_device),
            "{:?}",
            traffic.shares
        );
    }
    ui.wait(bob_timeline, "Bob to read the fourth message", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "the fourth round")
            .then_some(())
    })
    .await;

    drop(phone);
    phone_backend.shutdown().await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&phone_dir);
    let _ = std::fs::remove_dir_all(&dir);
}

/// A device that signs in looks for verification requests behind a join of
/// the account only if the join is recent enough for a request sent before
/// it to be still open: a new device's first sync brings many old joins, and
/// looking behind each one held back its room list and its first message.
#[tokio::test(flavor = "multi_thread")]
async fn only_recent_joins_are_looked_behind() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 4, "this test needs four accounts");
    let dir = data_dir("old-joins");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[2]).await;
    let bob = login(&mut ui, &homeserver, &accounts[3]).await;
    let mut chats = Vec::new();
    for name in ["Old chat", "New chat"] {
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&alice),
                CreateRoomParams {
                    request: json!({ "name": name, "invite": [bob.clone()] }),
                },
            )
            .await
            .room_id;
        let bob_rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
        ui.wait(bob_rooms, "the invitation", |r| {
            r.keyed
                .get(&room_id)
                .filter(|room| room["membership"] == "invited")
                .map(|_| ())
        })
        .await;
        ui.unsubscribe(bob_rooms);
        ui.request::<p::RoomJoin>(
            Some(&bob),
            JoinParams {
                id_or_alias: room_id.clone(),
                via: vec![],
            },
        )
        .await;
        chats.push(room_id);
    }
    let (old_chat, new_chat) = (chats[0].clone(), chats[1].clone());

    // Bob's new device sees his join of the old chat stamped an hour ago.
    let looked_behind = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let aged = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let proxy = {
        let (looked_behind, aged) = (looked_behind.clone(), aged.clone());
        let (old_chat, bob) = (old_chat.clone(), bob.clone());
        Proxy::start(&homeserver, move |seen| {
            // The look behind a join: the first page of the room's latest
            // events, as the read after a join asks for it (`joined.rs`,
            // twice its 20 events, to find the join among them), or as the
            // verifications read it without that.
            if seen.method == "GET"
                && seen.path.ends_with("/messages")
                && (seen.query.contains("limit=20") || seen.query.contains("limit=40"))
                && !seen.query.contains("from=")
            {
                looked_behind.lock().unwrap().push(seen.path.to_owned());
            }
            // The room list's requests, which bring the rooms' latest events.
            if seen.method == "POST"
                && seen.path.ends_with("/sync")
                && seen.body["lists"].is_object()
            {
                let (old_chat, bob, aged) = (old_chat.clone(), bob.clone(), aged.clone());
                return Verdict::Edit(Box::new(move |status, mut body| {
                    let an_hour_ago =
                        u64::from(matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now().get())
                            - 3_600_000;
                    if let Some(room) = body["rooms"].get_mut(&old_chat) {
                        for list in ["timeline", "required_state"] {
                            for event in room[list].as_array_mut().into_iter().flatten() {
                                if event["type"] == "m.room.member" && event["state_key"] == bob {
                                    event["origin_server_ts"] = json!(an_hour_ago);
                                    aged.lock().unwrap().push(format!(
                                        "{list} {}",
                                        event["event_id"].as_str().unwrap_or_default()
                                    ));
                                }
                            }
                        }
                    }
                    (status, body)
                }));
            }
            Verdict::Forward
        })
        .await
    };
    let phone_dir = data_dir("old-joins-phone");
    let phone_backend = start(&phone_dir).await;
    let mut phone = Ui::connect(&phone_backend);
    let bob_phone = login(&mut phone, &proxy.url, &accounts[3]).await;
    let session = phone
        .subscribe::<p::SessionStream>(Some(&bob_phone), Empty {})
        .await;
    phone
        .wait(session, "the first sync", |r| {
            (r.value["roomListLoaded"] == true).then_some(())
        })
        .await;

    // The new chat's join is looked behind, the old chat's is not.
    let encoded = |room_id: &str| room_id.replace('!', "%21").replace(':', "%3A");
    let deadline = tokio::time::Instant::now() + PATIENCE;
    while !looked_behind
        .lock()
        .unwrap()
        .iter()
        .any(|path| path.contains(&new_chat) || path.contains(&encoded(&new_chat)))
    {
        assert!(
            tokio::time::Instant::now() < deadline,
            "the new chat was not looked behind: {:?}",
            looked_behind.lock().unwrap()
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    assert!(
        !looked_behind
            .lock()
            .unwrap()
            .iter()
            .any(|path| path.contains(&old_chat) || path.contains(&encoded(&old_chat))),
        "looked behind: {:?}, aged: {:?}",
        looked_behind.lock().unwrap(),
        aged.lock().unwrap()
    );

    drop(phone);
    phone_backend.shutdown().await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&phone_dir);
    let _ = std::fs::remove_dir_all(&dir);
}

/// What the room list's sliding sync asked and was answered, in order.
#[derive(Default)]
struct ListTraffic {
    /// For each request: whether it subscribed to a room, and the end of its
    /// range.
    requests: Vec<(bool, u64)>,
    /// For each answer: the request it answers, and the number of rooms.
    answers: Vec<(usize, u64)>,
}

/// The recent rooms are readied only once the whole room list is there:
/// readying subscribes to a room, which cancels the request that would grow
/// the list, and held back the last rooms of a new device's list.
#[tokio::test(flavor = "multi_thread")]
async fn recent_rooms_are_readied_after_the_whole_list() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 3, "this test needs a third account");
    let dir = data_dir("warm-after-list");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let lena = login(&mut ui, &homeserver, &accounts[2]).await;
    // More rooms than the first part of the list holds, so that it grows.
    let mut made = Vec::new();
    for shelf in 0..25 {
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&lena),
                CreateRoomParams {
                    request: json!({ "name": format!("Shelf {shelf}") }),
                },
            )
            .await
            .room_id;
        made.push(room_id);
    }
    let rooms = ui.subscribe::<p::Rooms>(Some(&lena), Empty {}).await;
    ui.wait(rooms, "the new rooms", |r| {
        made.iter()
            .all(|room_id| r.keyed.contains_key(room_id))
            .then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;

    let traffic = Arc::new(std::sync::Mutex::new(ListTraffic::default()));
    let proxy = {
        let traffic = traffic.clone();
        Proxy::start(&homeserver, move |seen| {
            let Some(lists) = seen.body["lists"].as_object() else {
                return Verdict::Forward;
            };
            if !(seen.method == "POST" && seen.path.ends_with("/sync")) {
                return Verdict::Forward;
            }
            let end = lists
                .values()
                .flat_map(|list| list["ranges"].as_array().into_iter().flatten())
                .filter_map(|range| range[1].as_u64())
                .max()
                .unwrap_or_default();
            let subscribes = seen.body["room_subscriptions"]
                .as_object()
                .is_some_and(|subscriptions| !subscriptions.is_empty());
            let index = {
                let mut traffic = traffic.lock().unwrap();
                traffic.requests.push((subscribes, end));
                traffic.requests.len() - 1
            };
            let traffic = traffic.clone();
            Verdict::Edit(Box::new(move |status, body| {
                if let Some(count) = body["lists"]
                    .as_object()
                    .and_then(|lists| lists.values().filter_map(|l| l["count"].as_u64()).max())
                {
                    traffic.lock().unwrap().answers.push((index, count));
                }
                (status, body)
            }))
        })
        .await
    };
    let dir = data_dir("warm-after-list-new");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    login(&mut ui, &proxy.url, &accounts[2]).await;
    let deadline = tokio::time::Instant::now() + PATIENCE;
    let first_subscribing = loop {
        if let Some(index) = traffic
            .lock()
            .unwrap()
            .requests
            .iter()
            .position(|(subscribes, _)| *subscribes)
        {
            break index;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no room was readied: {:?}",
            traffic.lock().unwrap().requests
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    let (requests, answers) = {
        let traffic = traffic.lock().unwrap();
        (traffic.requests.clone(), traffic.answers.clone())
    };
    let whole_list_before = answers.iter().any(|(answered, count)| {
        *answered < first_subscribing && requests[*answered].1 + 1 >= *count
    });
    assert!(
        whole_list_before,
        "a room was readied before the whole list was there: requests {requests:?}, answers {answers:?}"
    );
    drop(ui);
    backend.shutdown().await;
}

/// Whether an event is `user`'s membership.
fn membership_of(event: &Value, user: &str) -> bool {
    event["type"] == "m.room.member" && event["state_key"] == user
}

/// The rooms the account shares with someone come from the homeserver when
/// the device holds none of that person's memberships (a proxy keeps them
/// out, as of a device that has not loaded the room's members): over the
/// route the homeserver advertises (MSC2666's stable one, with `from` and
/// `next_batch`, or the unstable one), every page of it. A lookup that fails
/// is no answer: the command fails, and an invitation is not filed as from
/// a stranger. A homeserver that offers no lookup leaves what the device
/// holds, as v1.9.3 had only that.
#[tokio::test(flavor = "multi_thread")]
async fn the_rooms_shared_with_someone_come_from_the_homeserver() {
    use std::sync::atomic::{AtomicU8, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 14, "this test needs fourteen accounts");
    let friend_backend = start(&data_dir("shared-rooms-friend")).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[13]).await;

    // 0: lookups pass; 1: the first page is empty and names a second; 2:
    // lookups fail.
    let mode = Arc::new(AtomicU8::new(0));
    let lookups: Arc<std::sync::Mutex<Vec<String>>> = Arc::default();
    // The shared room, for the second page the proxy hands out itself.
    let shared_room: Arc<std::sync::Mutex<String>> = Arc::default();
    let proxy = {
        let (mode, lookups, friend, shared_room) = (
            mode.clone(),
            lookups.clone(),
            friend.clone(),
            shared_room.clone(),
        );
        Proxy::start(&homeserver, move |seen| {
            if seen.path.contains("mutual_rooms") {
                lookups
                    .lock()
                    .unwrap()
                    .push(format!("{}?{}", seen.path, seen.query));
                let stable = seen.path == "/_matrix/client/v1/mutual_rooms";
                let (from, next) = if stable {
                    ("from=", "next_batch")
                } else {
                    ("batch_token=", "next_batch_token")
                };
                return match mode.load(Ordering::SeqCst) {
                    1 if !seen.query.contains(from) => {
                        Verdict::Answer(200, json!({ "joined": [], next: "second-page" }))
                    }
                    // A token of the proxy's own: the homeserver would not
                    // know it.
                    1 => Verdict::Answer(
                        200,
                        json!({ "joined": [shared_room.lock().unwrap().clone()] }),
                    ),
                    2 => Verdict::Answer(
                        500,
                        json!({ "errcode": "M_UNKNOWN", "error": "down for the test" }),
                    ),
                    _ => Verdict::Forward,
                };
            }
            if seen.method == "GET" && seen.path.contains("/state/m.room.member/") {
                if seen.path.ends_with(friend.as_str()) {
                    return Verdict::Answer(
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "hidden" }),
                    );
                }
                return Verdict::Forward;
            }
            let friend = friend.clone();
            if seen.method == "GET" && seen.path.ends_with("/members") {
                return Verdict::Edit(Box::new(move |status, mut body| {
                    if let Some(chunk) = body.get_mut("chunk").and_then(Value::as_array_mut) {
                        chunk.retain(|event| !membership_of(event, &friend));
                    }
                    (status, body)
                }));
            }
            if seen.method == "POST" && seen.path.ends_with("/sync") {
                return Verdict::Edit(Box::new(move |status, mut body| {
                    // Looked up, not indexed: indexing would add `"rooms": null` to
                    // an answer without rooms, which the client cannot read.
                    if let Some(rooms) = body.get_mut("rooms").and_then(Value::as_object_mut) {
                        for room in rooms.values_mut() {
                            for part in [
                                "required_state",
                                "timeline",
                                "invite_state",
                                "stripped_state",
                            ] {
                                if let Some(events) =
                                    room.get_mut(part).and_then(Value::as_array_mut)
                                {
                                    events.retain(|event| !membership_of(event, &friend));
                                }
                            }
                        }
                    }
                    (status, body)
                }));
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("shared-rooms");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[12]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({ "name": "shared-rooms", "invite": [me], "preset": "private_chat" }),
            },
        )
        .await
        .room_id;
    *shared_room.lock().unwrap() = room_id.clone();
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    let versions = raw_get(&mut ui, &me, "/_matrix/client/versions".to_owned()).await;
    let offers = |flag: &str| versions["unstable_features"][flag] == true;
    let stable = offers("uk.half-shot.msc2666.query_mutual_rooms.stable");
    let unstable = offers("uk.half-shot.msc2666.query_mutual_rooms");
    let of = || UserParams {
        user_id: friend.clone(),
    };
    let shared = ui
        .try_request::<p::UserRoomsOf>(Some(&me), of())
        .await
        .expect("the lookup answers");
    let first = lookups.lock().unwrap().first().cloned();
    if stable || unstable {
        assert!(shared.shared.contains(&room_id), "{shared:?} {first:?}");
        let route = if stable {
            "/_matrix/client/v1/mutual_rooms?"
        } else {
            "/_matrix/client/unstable/uk.half-shot.msc2666/user/mutual_rooms?"
        };
        assert!(
            first.as_deref().is_some_and(|line| line.starts_with(route)),
            "{first:?}"
        );
    } else {
        // What the device holds is all there is, and it holds nothing of
        // the friend: v1.9.3 knew no more.
        assert!(
            shared.shared.is_empty(),
            "the proxy let a membership through: {shared:?}"
        );
        assert_eq!(first, None, "a lookup the homeserver does not offer");
    }

    if stable || unstable {
        // Every page.
        mode.store(1, Ordering::SeqCst);
        lookups.lock().unwrap().clear();
        let shared = ui
            .try_request::<p::UserRoomsOf>(Some(&me), of())
            .await
            .expect("the lookup answers");
        let asked = lookups.lock().unwrap().clone();
        assert!(shared.shared.contains(&room_id), "{shared:?} {asked:?}");
        let token = if stable {
            "from=second-page"
        } else {
            "batch_token=second-page"
        };
        assert!(asked.iter().any(|line| line.contains(token)), "{asked:?}");

        // A failed lookup is no answer.
        mode.store(2, Ordering::SeqCst);
        let failed = ui.try_request::<p::UserRoomsOf>(Some(&me), of()).await;
        assert!(
            failed.is_err(),
            "a failed lookup answered as if no room were shared: {failed:?}"
        );
    }

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Where the account meets someone, as the device stores it, follows the
/// device's knowledge (reviewer's sequence 5): with no lookup on the
/// homeserver (a proxy hides it), a shared room whose member the device does
/// not hold yet is missing; once the member arrives the stream gives the
/// room, and once the account leaves it, no room. Nothing is fetched for it.
#[tokio::test(flavor = "multi_thread")]
async fn the_rooms_shared_with_someone_follow_the_devices_knowledge() {
    use std::sync::atomic::{AtomicBool, Ordering};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 14, "this test needs fourteen accounts");
    let friend_backend = start(&data_dir("shared-follow-friend")).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[13]).await;
    let hide = Arc::new(AtomicBool::new(true));
    let proxy = {
        let (hide, friend) = (hide.clone(), friend.clone());
        Proxy::start(&homeserver, move |seen| {
            if seen.path.ends_with("/_matrix/client/versions") {
                return Verdict::Edit(Box::new(|status, mut body| {
                    if let Some(features) = body["unstable_features"].as_object_mut() {
                        features.retain(|name, _| !name.contains("msc2666"));
                    }
                    (status, body)
                }));
            }
            if seen.path.contains("mutual_rooms") {
                return Verdict::Answer(404, json!({ "errcode": "M_UNRECOGNIZED" }));
            }
            if !hide.load(Ordering::SeqCst) {
                return Verdict::Forward;
            }
            if seen.method == "GET" && seen.path.contains("/state/m.room.member/") {
                if seen.path.ends_with(friend.as_str()) {
                    return Verdict::Answer(
                        404,
                        json!({ "errcode": "M_NOT_FOUND", "error": "hidden" }),
                    );
                }
                return Verdict::Forward;
            }
            let (friend, hide) = (friend.clone(), hide.clone());
            if seen.method == "GET" && seen.path.ends_with("/members") {
                return Verdict::Edit(Box::new(move |status, mut body| {
                    if !hide.load(Ordering::SeqCst) {
                        return (status, body);
                    }
                    if let Some(chunk) = body.get_mut("chunk").and_then(Value::as_array_mut) {
                        chunk.retain(|event| !membership_of(event, &friend));
                    }
                    (status, body)
                }));
            }
            if seen.method == "POST" && seen.path.ends_with("/sync") {
                // Decided when the answer comes: a long poll asked while
                // hiding may bring the member after.
                return Verdict::Edit(Box::new(move |status, mut body| {
                    if !hide.load(Ordering::SeqCst) {
                        return (status, body);
                    }
                    // Looked up, not indexed: indexing would add `"rooms": null` to
                    // an answer without rooms, which the client cannot read.
                    if let Some(rooms) = body.get_mut("rooms").and_then(Value::as_object_mut) {
                        for room in rooms.values_mut() {
                            for part in [
                                "required_state",
                                "timeline",
                                "invite_state",
                                "stripped_state",
                            ] {
                                if let Some(events) =
                                    room.get_mut(part).and_then(Value::as_array_mut)
                                {
                                    events.retain(|event| !membership_of(event, &friend));
                                }
                            }
                        }
                    }
                    (status, body)
                }));
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("shared-follow");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[12]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({ "name": "shared-follow", "invite": [me], "preset": "private_chat" }),
            },
        )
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
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
    })
    .await;

    let shared = ui
        .subscribe::<p::UserRoomsStream>(
            Some(&me),
            UserParams {
                user_id: friend.clone(),
            },
        )
        .await;
    let names = |r: &Replica, room: &str| {
        r.value["shared"]
            .as_array()
            .is_some_and(|shared| shared.iter().any(|id| id == room))
    };
    ui.wait(shared, "no room known while the member is hidden", |r| {
        (r.value["shared"].as_array().is_some() && !names(r, &room_id)).then_some(())
    })
    .await;

    // The friend's member event comes: a new display name in the room.
    hide.store(false, Ordering::SeqCst);
    there
        .request::<p::RawRequest>(
            Some(&friend),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{room_id}/state/m.room.member/{friend}"),
                query: None,
                body: Some(json!({ "membership": "join", "displayname": "Friend in the room" })),
            },
        )
        .await;
    // And says something, which brings the sender's membership along on a
    // homeserver that sends members lazily.
    put_event(
        &mut there,
        &friend,
        &room_id,
        "m.room.message",
        "follow",
        json!({ "msgtype": "m.text", "body": "hello again" }),
    )
    .await;
    let started = std::time::Instant::now();
    while !names(ui.replica(shared), &room_id) {
        if started.elapsed() > PATIENCE {
            let stored = ui
                .try_request::<p::UserRoomsOf>(
                    Some(&me),
                    UserParams {
                        user_id: friend.clone(),
                    },
                )
                .await;
            panic!(
                "the stream never gave the room: {:?}; the stores say {stored:?}",
                ui.replica(shared).value
            );
        }
        ui.pump(std::time::Duration::from_millis(500)).await;
    }

    // The account leaves it: no room any more.
    ui.request::<p::RoomLeave>(
        Some(&me),
        RoomParams {
            room_id: room_id.clone(),
        },
    )
    .await;
    ui.wait(shared, "no room once the account left", |r| {
        (!names(r, &room_id)).then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Alice makes a direct chat and invites Bob; once the invitation has reached
/// Bob, `before` writes to the room as Alice; then Bob joins from the
/// invitation. Returns the room.
async fn join_after(
    ui: &mut Ui,
    alice: &str,
    bob: &str,
    name: &str,
    before: impl AsyncFnOnce(&mut Ui, &str),
) -> String {
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(alice),
            CreateRoomParams {
                request: json!({
                    "name": name,
                    "invite": [bob],
                    "is_direct": true,
                    "preset": "trusted_private_chat",
                }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(bob), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["membership"] == "invited")
            .map(|_| ())
    })
    .await;
    ui.unsubscribe(rooms);
    before(ui, &room_id).await;
    ui.request::<p::RoomJoin>(
        Some(bob),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    room_id
}

/// Sends an event to the room as `sender`, straight to the homeserver, and
/// returns its ID.
async fn send_now(
    ui: &mut Ui,
    sender: &str,
    room_id: &str,
    event_type: &str,
    content: Value,
) -> String {
    let txn = dirac_core::util::random_id();
    put_event(ui, sender, room_id, event_type, &txn, content).await
}

#[tokio::test(flavor = "multi_thread")]
async fn a_room_joined_from_its_invitation_holds_what_came_before() {
    const QUESTION: &str = "Lunch where?";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let dir = data_dir("join-history");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;

    // Written while Bob is invited: three messages and a poll.
    let room_id = join_after(
        &mut ui,
        &alice,
        &bob,
        "Before the join",
        async |ui: &mut Ui, room_id: &str| {
            for body in ["first before", "second before", "third before"] {
                send_now(
                    ui,
                    &alice,
                    room_id,
                    "m.room.message",
                    json!({ "msgtype": "m.text", "body": body }),
                )
                .await;
            }
            send_now(
                ui,
                &alice,
                room_id,
                "org.matrix.msc3381.poll.start",
                json!({
                    "org.matrix.msc3381.poll.start": {
                        "question": { "org.matrix.msc1767.text": QUESTION },
                        "kind": "org.matrix.msc3381.poll.disclosed",
                        "max_selections": 1,
                        "answers": [
                            { "id": "park", "org.matrix.msc1767.text": "The park" },
                            { "id": "pier", "org.matrix.msc1767.text": "The pier" },
                        ],
                    },
                    "org.matrix.msc1767.text": QUESTION,
                }),
            )
            .await;
        },
    )
    .await;

    // The room list shows the join as the room's latest event, as on every
    // homeserver, not the invitation it answered (on Continuwuity, whose
    // answer to the sync crossing the join leaves the join out, the
    // invitation stayed), and nothing from before the join is unread.
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    let joined_as = |r: &support::Replica| {
        let room = r.keyed.get(&room_id)?;
        let latest = &room["latest"];
        (room["membership"] == "joined"
            && latest["body"]["t"] == "membership"
            && latest["body"]["change"] == "join"
            && latest["body"]["userId"] == bob.as_str())
        .then(|| latest["eventId"].as_str().map(ToOwned::to_owned))
        .flatten()
    };
    ui.wait(rooms, "the join as the latest event", joined_as)
        .await;
    ui.wait(rooms, "nothing from before the join unread", |r| {
        (unread_of(r, &room_id)? == (0, 0, 0, false)).then_some(())
    })
    .await;

    // Opened, the room shows what was said before the join at once, the
    // poll with it, without asking for more (on Tuwunel, only once more was
    // asked for).
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    ui.wait(timeline, "what was said before the join", |r| {
        let said: Vec<&str> = messages(&r.list).iter().map(|(_, body)| *body).collect();
        (said == ["first before", "second before", "third before"]
            && poll_item(&r.list, QUESTION).is_some())
        .then_some(())
    })
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Takes in what the backend sends for `within`.
async fn pump_for(ui: &mut Ui, within: std::time::Duration) {
    let until = tokio::time::Instant::now() + within;
    while tokio::time::Instant::now() < until {
        ui.pump(until - tokio::time::Instant::now()).await;
    }
}

/// Every notification a stream delivered for the room, repeats included.
fn delivered<'a>(r: &'a support::Replica, room_id: &str) -> Vec<&'a Value> {
    r.values.iter().filter(|n| n["roomId"] == room_id).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn what_came_before_a_join_announces_nothing() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let dir = data_dir("join-quiet");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;
    // Every message in a direct chat notifies Bob.
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.dm = p::notifications::MessageLevel::NotifySilent;
    ui.request::<p::NotificationsSetRules>(Some(&bob), rules)
        .await;
    let notifications = ui
        .subscribe::<p::Notifications>(Some(&bob), p::notifications::NotificationsParams::default())
        .await;

    // Messages waiting when Bob joins, one of them naming him, are history:
    // read back after the join, they announce nothing, also once the room is
    // opened and its latest events come again. Only what comes after the
    // join is announced, once.
    let room_id = join_after(
        &mut ui,
        &alice,
        &bob,
        "Knock knock",
        async |ui: &mut Ui, room_id: &str| {
            for body in ["are you there?", "hello?"] {
                send_now(
                    ui,
                    &alice,
                    room_id,
                    "m.room.message",
                    json!({ "msgtype": "m.text", "body": body }),
                )
                .await;
            }
            send_now(
                ui,
                &alice,
                room_id,
                "m.room.message",
                json!({
                    "msgtype": "m.text",
                    "body": format!("{bob}, wake up"),
                    "m.mentions": { "user_ids": [bob.as_str()] },
                }),
            )
            .await;
        },
    )
    .await;
    pump_for(&mut ui, std::time::Duration::from_secs(8)).await;
    ui.request::<p::RoomWarm>(
        Some(&bob),
        WarmParams {
            room_id: room_id.clone(),
            show_hidden: false,
        },
    )
    .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
        .await;
    ui.wait(timeline, "the messages in the open room", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "are you there?")
            .then_some(())
    })
    .await;
    pump_for(&mut ui, std::time::Duration::from_secs(5)).await;
    let after = send_now(
        &mut ui,
        &alice,
        &room_id,
        "m.room.message",
        json!({ "msgtype": "m.text", "body": "here now?" }),
    )
    .await;
    ui.wait(notifications, "the message after the join", |r| {
        delivered(r, &room_id)
            .iter()
            .any(|n| n["eventId"] == after.as_str())
            .then_some(())
    })
    .await;
    pump_for(&mut ui, std::time::Duration::from_secs(3)).await;
    let bodies: Vec<&Value> = delivered(ui.replica(notifications), &room_id)
        .into_iter()
        .map(|n| &n["content"]["body"])
        .collect();
    assert_eq!(
        bodies,
        vec![&json!("here now?")],
        "only what came after the join is announced, once"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_read_back_is_not_offered_once_the_room_is_left() {
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    // Bob's reads of the direct chat's history go through a link that can
    // hold the homeserver's answer.
    let reads = Hold::new("reads");
    let chat = Arc::new(std::sync::Mutex::new(String::new()));
    let holding = Arc::new(AtomicBool::new(false));
    let proxy = {
        let (reads, chat, holding) = (reads.clone(), chat.clone(), holding.clone());
        Proxy::start(&homeserver, move |seen| {
            let room = chat.lock().unwrap().clone();
            if holding.load(SeqCst)
                && seen.method == "GET"
                && seen.path.ends_with("/messages")
                && !room.is_empty()
                && room_in_path(seen.path).as_deref() == Some(room.as_str())
            {
                return reads.answer(|_| true);
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("join-left");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let bob = login(&mut ui, &proxy.url, &accounts[1]).await;
    hold_the_identity(&mut ui, &alice, &accounts[0].password).await;
    hold_the_identity(&mut ui, &bob, &accounts[1].password).await;
    let alice_flow = ui
        .subscribe::<p::VerificationStream>(Some(&alice), Empty {})
        .await;
    let bob_flow = ui
        .subscribe::<p::VerificationStream>(Some(&bob), Empty {})
        .await;
    ui.request::<p::VerificationRequestUser>(
        Some(&alice),
        RequestUserVerificationParams {
            user_id: bob.clone(),
            can_scan: false,
            replaces: None,
        },
    )
    .await;
    let (flow_id, room_id) = ui
        .wait(alice_flow, "the request to be out", |r| {
            (r.value["phase"] == "requested" && r.value["otherUserId"] == bob.as_str())
                .then(|| {
                    Some((
                        r.value["flowId"].as_str()?.to_owned(),
                        r.value["roomId"].as_str()?.to_owned(),
                    ))
                })
                .flatten()
        })
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&bob), Empty {}).await;
    ui.wait(rooms, "the invitation to the chat", |r| {
        r.keyed
            .get(&room_id)
            .filter(|room| room["membership"] == "invited")
            .map(|_| ())
    })
    .await;
    *chat.lock().unwrap() = room_id.clone();
    holding.store(true, SeqCst);
    reads.arm();
    ui.request::<p::RoomJoin>(
        Some(&bob),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    // The homeserver answered the read while Bob was in the room; he leaves
    // before the answer arrives.
    reads.caught().await;
    ui.request::<p::RoomLeave>(
        Some(&bob),
        RoomParams {
            room_id: room_id.clone(),
        },
    )
    .await;
    ui.wait(rooms, "the chat left", |r| {
        r.keyed
            .get(&room_id)
            .is_none_or(|room| room["membership"] != "joined")
            .then_some(())
    })
    .await;
    holding.store(false, SeqCst);
    reads.release();
    pump_for(&mut ui, std::time::Duration::from_secs(10)).await;
    assert!(
        !ui.replica(bob_flow)
            .values
            .iter()
            .any(|flow| flow["flowId"] == flow_id.as_str()),
        "a request read back is not offered once the room is left"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Alice's device joins the room's call and rings Bob, as Element Call does
/// in a direct chat: the device's membership in the call, then the ring that
/// names it. Returns the ring's event ID.
async fn ring_bob(ui: &mut Ui, alice: &str, device_id: &str, bob: &str, room_id: &str) -> String {
    let key = format!("_{alice}_{device_id}_m.call");
    let membership = ui
        .request::<p::RawRequest>(
            Some(alice),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{room_id}/state/org.matrix.msc3401.call.member/{}",
                    urlencode(&key)
                ),
                query: None,
                body: Some(json!({
                    "application": "m.call", "call_id": "", "scope": "m.room",
                    "device_id": device_id,
                    "membershipID": format!("{alice}:{device_id}"),
                    "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                    "foci_preferred": [],
                })),
            },
        )
        .await;
    let now: u64 = matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now()
        .get()
        .into();
    send_now(
        ui,
        alice,
        room_id,
        "org.matrix.msc4075.rtc.notification",
        json!({
            "sender_ts": now,
            "lifetime": 60_000,
            "notification_type": "ring",
            "m.mentions": { "user_ids": [bob], "room": false },
            "m.call.intent": "audio",
            "m.relates_to": {
                "rel_type": "m.reference",
                "event_id": membership["event_id"].as_str().unwrap(),
            },
        }),
    )
    .await
}

/// Alice's device leaves the room's call.
async fn hang_up(ui: &mut Ui, alice: &str, device_id: &str, room_id: &str) {
    let key = format!("_{alice}_{device_id}_m.call");
    ui.request::<p::RawRequest>(
        Some(alice),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!(
                "/_matrix/client/v3/rooms/{room_id}/state/org.matrix.msc3401.call.member/{}",
                urlencode(&key)
            ),
            query: None,
            body: Some(json!({})),
        },
    )
    .await;
}

/// Whether Bob's incoming calls hold the ring.
fn rings(calls: &Value, room_id: &str, ring: &str) -> Option<()> {
    calls
        .as_array()?
        .iter()
        .any(|call| call["notification"] == ring && call["roomId"] == room_id)
        .then_some(())
}

#[tokio::test(flavor = "multi_thread")]
async fn a_call_ringing_when_its_invitation_is_accepted_rings() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 2, "this test needs two accounts");
    let dir = data_dir("join-rings");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;
    let whoami = raw_get(
        &mut ui,
        &alice,
        "/_matrix/client/v3/account/whoami".to_owned(),
    )
    .await;
    let device_id = whoami["device_id"].as_str().unwrap().to_owned();
    let incoming = ui.subscribe::<p::IncomingCalls>(Some(&bob), Empty {}).await;

    // In a new direct chat, the call is Alice's first act once Bob has
    // joined. It rings him, without his device having looked at the
    // room's members (Continuwuity, which sends members lazily, may leave hers
    // out, and the call did not count).
    let room_id = join_after(
        &mut ui,
        &alice,
        &bob,
        "Ring again",
        async |_: &mut Ui, _: &str| {},
    )
    .await;
    let alice_rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    ui.wait(alice_rooms, "Bob in the chat", |r| {
        (r.keyed.get(&room_id)?["joinedCount"].as_u64()? >= 2).then_some(())
    })
    .await;
    let ring = ring_bob(&mut ui, &alice, &device_id, &bob, &room_id).await;
    ui.wait(incoming, "the ring in the new chat", |r| {
        rings(&r.value, &room_id, &ring)
    })
    .await;

    // Alice calls in another direct chat while Bob is invited. Once he has
    // joined, the call rings him, as it would had he joined before it
    // started.
    let mut ring = String::new();
    let room_id = join_after(
        &mut ui,
        &alice,
        &bob,
        "Ring ring",
        async |ui: &mut Ui, room_id: &str| {
            ring = ring_bob(ui, &alice, &device_id, &bob, room_id).await;
        },
    )
    .await;
    ui.wait(incoming, "the ring from before the join", |r| {
        rings(&r.value, &room_id, &ring)
    })
    .await;

    // A call Alice started and hung up while Bob was invited does not ring
    // once he joins.
    let mut ended = String::new();
    let room_id = join_after(
        &mut ui,
        &alice,
        &bob,
        "Missed",
        async |ui: &mut Ui, room_id: &str| {
            ended = ring_bob(ui, &alice, &device_id, &bob, room_id).await;
            hang_up(ui, &alice, &device_id, room_id).await;
        },
    )
    .await;
    pump_for(&mut ui, std::time::Duration::from_secs(10)).await;
    assert!(
        !ui.replica(incoming)
            .values
            .iter()
            .any(|calls| rings(calls, &room_id, &ended).is_some()),
        "a call that ended before the join does not ring"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
