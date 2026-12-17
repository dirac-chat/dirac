//! End-to-end tests of "block someone from mentioning you" against real
//! homeservers (Synapse, Tuwunel, Continuwuity): account-synced per-person
//! storage, zero push-rule edits, room list counts, timeline highlights,
//! Recent Mentions, Inbox, live notifications, closed-app push delivery,
//! unloaded-gap highlight attribution, and unchanged invitations.

use std::fmt::Write as _;

use dirac_core::{
    Backend,
    host::{Host as _, native::DirHost},
    protocol::{
        self as p, Empty, ErrorCode, RawRequestParams,
        notifications::{
            AckParams, ListNotificationsParams, NotificationsParams, SetBlockedMentionParams,
            UnreadRules,
        },
        push::{PushPlatform, SetPushTokenParams},
        rooms::{AccountDataParams, CreateRoomParams, JoinParams, MarkRoomReadParams},
        timeline::{MentionParams, MentionsParams},
    },
    push::{Push, PushOutcome},
};
use sha2::{Digest, Sha256};

use super::tokio;
use super::*;

static BLOCKED_MENTIONS_TURN: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn blocked_key(user_id: &str) -> String {
    let digest = Sha256::digest(user_id.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    format!("chat.dirac.blocked_mentions.v1.{hex}")
}

async fn get_push_rules(ui: &mut Ui, account: &str) -> Value {
    ui.request::<p::RawRequest>(
        Some(account),
        RawRequestParams {
            method: "GET".to_owned(),
            path: "/_matrix/client/v3/pushrules/".to_owned(),
            query: None,
            body: None,
        },
    )
    .await
}

async fn kept_tag(ui: &mut Ui, host: &DirHost, account: &str) -> String {
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let slot = ui.replica(accounts).keyed[account]["slot"]
        .as_str()
        .expect("a slot")
        .to_owned();
    ui.unsubscribe(accounts);
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        if let Some(record) = host.load(&format!("push/{slot}")).await.unwrap() {
            let record: Value = serde_json::from_str(&record).unwrap();
            return record["tag"].as_str().expect("a tag").to_owned();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the account keeps no tag"
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn blocked_mentions_hold_everywhere_and_sync_across_devices() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 3, "this test needs three accounts");
    let _turn = (accounts.len() < 18).then(|| BLOCKED_MENTIONS_TURN.lock());
    let _turn = match _turn {
        Some(fut) => Some(fut.await),
        None => None,
    };
    let me_account = if accounts.len() >= 18 {
        &accounts[16]
    } else {
        &accounts[0]
    };

    let dir1 = data_dir("blocked-mentions-1");
    let dir2 = data_dir("blocked-mentions-2");
    let dir_senders = data_dir("blocked-mentions-senders");

    let backend1 = start(&dir1).await;
    let backend2 = start(&dir2).await;
    let backend_s = start(&dir_senders).await;

    let mut ui1 = Ui::connect(&backend1);
    let mut ui2 = Ui::connect(&backend2);
    let mut uis = Ui::connect(&backend_s);

    let me = login(&mut ui1, &homeserver, me_account).await;
    let me2 = login(&mut ui2, &homeserver, me_account).await;
    assert_eq!(me, me2);
    let noisy = login(&mut uis, &homeserver, &accounts[1]).await;
    let friend = login(&mut uis, &homeserver, &accounts[2]).await;

    // Ensure clean starting state for noisy.
    ui1.request::<p::NotificationsSetBlockedMention>(
        Some(&me),
        SetBlockedMentionParams {
            user_id: noisy.clone(),
            blocked: false,
        },
    )
    .await;

    // Configure keyword "albatross" on device 1.
    let rules = UnreadRules {
        keywords: vec!["albatross".to_owned()],
        ..UnreadRules::default()
    };
    ui1.request::<p::NotificationsSetRules>(Some(&me), rules.clone())
        .await;
    ui2.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;

    // Set a push token on device 2 so we can get its pusher tag for closed-app
    // push delivery later.
    let host2 = DirHost::new(&dir2, "blocked-mentions-2");
    ui2.request::<p::PushSetToken>(
        None,
        SetPushTokenParams {
            platform: PushPlatform::Fcm,
            app_id: "chat.dirac.dev".to_owned(),
            token: Some("test-blocked-mentions-token".to_owned()),
            gateway: Some("https://push.dirac.invalid/_matrix/push/v1/notify".to_owned()),
        },
    )
    .await;
    let tag2 = kept_tag(&mut ui2, &host2, &me).await;

    // Wait for both devices' first sync.
    let s1 = ui1.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui1.wait(s1, "device 1 synced", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    ui1.unsubscribe(s1);
    let s2 = ui2.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    ui2.wait(s2, "device 2 synced", |r| {
        (r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    ui2.unsubscribe(s2);

    // Record push rules before any blocked-mention writes.
    let push_rules_before = get_push_rules(&mut ui1, &me).await;

    // Concurrent writes on two devices for two different users must both survive.
    let concurrent_user = "@concurrent-test-user:example.org".to_owned();
    let bm1 = ui1
        .subscribe::<p::BlockedMentionsStream>(Some(&me), Empty {})
        .await;
    let bm2 = ui2
        .subscribe::<p::BlockedMentionsStream>(Some(&me), Empty {})
        .await;

    let (r1, r2) = tokio::join!(
        ui1.request::<p::NotificationsSetBlockedMention>(
            Some(&me),
            SetBlockedMentionParams {
                user_id: noisy.clone(),
                blocked: true,
            },
        ),
        ui2.request::<p::NotificationsSetBlockedMention>(
            Some(&me),
            SetBlockedMentionParams {
                user_id: concurrent_user.clone(),
                blocked: true,
            },
        ),
    );
    let _ = (r1, r2);

    // Both devices must converge to having BOTH users.
    for (ui, sub, label) in [(&mut ui1, bm1, "dev1"), (&mut ui2, bm2, "dev2")] {
        ui.wait(sub, &format!("{label} sees both concurrent blocks"), |r| {
            let users = r.value["users"].as_array()?;
            let has_noisy = users.iter().any(|u| u == noisy.as_str());
            let has_other = users.iter().any(|u| u == concurrent_user.as_str());
            (has_noisy && has_other).then_some(())
        })
        .await;
    }

    // Turning off writes explicit {user_id, blocked: false}, never deletes.
    ui2.request::<p::NotificationsSetBlockedMention>(
        Some(&me),
        SetBlockedMentionParams {
            user_id: concurrent_user.clone(),
            blocked: false,
        },
    )
    .await;
    ui1.wait(bm1, "dev1 sees concurrent_user unblocked", |r| {
        let users = r.value["users"].as_array()?;
        let has_noisy = users.iter().any(|u| u == noisy.as_str());
        let has_other = users.iter().any(|u| u == concurrent_user.as_str());
        (has_noisy && !has_other).then_some(())
    })
    .await;

    // Verify exact per-person account-data entries exist with expected schema.
    let ad_noisy = ui1
        .subscribe::<p::AccountData>(
            Some(&me),
            AccountDataParams {
                room_id: None,
                event_type: blocked_key(&noisy),
                after_sync: None,
            },
        )
        .await;
    ui1.wait(ad_noisy, "noisy entry is blocked=true", |r| {
        (r.value["user_id"] == noisy.as_str() && r.value["blocked"] == true).then_some(())
    })
    .await;
    ui1.unsubscribe(ad_noisy);

    let ad_off = ui1
        .subscribe::<p::AccountData>(
            Some(&me),
            AccountDataParams {
                room_id: None,
                event_type: blocked_key(&concurrent_user),
                after_sync: None,
            },
        )
        .await;
    ui1.wait(ad_off, "turned-off entry kept with blocked=false", |r| {
        (r.value["user_id"] == concurrent_user.as_str() && r.value["blocked"] == false)
            .then_some(())
    })
    .await;
    ui1.unsubscribe(ad_off);

    // Zero push rules written!
    let push_rules_after = get_push_rules(&mut ui1, &me).await;
    assert_eq!(
        push_rules_before, push_rules_after,
        "blocking mentions must never modify m.push_rules"
    );

    // Create group room R (default ShowUnread) and DM D (default NotifyLoud).
    let room_id = uis
        .request::<p::RoomCreate>(
            Some(&noisy),
            CreateRoomParams {
                request: json!({ "name": "BlockedMentionsRoom", "preset": "public_chat" }),
            },
        )
        .await
        .room_id;
    uis.request::<p::RoomJoin>(
        Some(&friend),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    ui1.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;

    let dm_id = uis
        .request::<p::RoomCreate>(
            Some(&noisy),
            CreateRoomParams {
                request: json!({
                    "preset": "trusted_private_chat",
                    "is_direct": true,
                    "invite": [me],
                }),
            },
        )
        .await
        .room_id;
    ui1.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: dm_id.clone(),
            via: vec![],
        },
    )
    .await;
    // Mark DM in m.direct.
    let direct_existing = ui1
        .try_request::<p::RawRequest>(
            Some(&me),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/user/{}/account_data/m.direct", me),
                query: None,
                body: None,
            },
        )
        .await
        .ok();
    let mut direct_map = direct_existing
        .as_ref()
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let mut noisy_dms = direct_map
        .get(&noisy)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    noisy_dms.push(json!(dm_id));
    direct_map.insert(noisy.clone(), Value::Array(noisy_dms));
    ui1.request::<p::AccountSetData>(
        Some(&me),
        p::rooms::SetAccountDataParams {
            room_id: None,
            event_type: "m.direct".to_owned(),
            content: Value::Object(direct_map),
        },
    )
    .await;

    // Wait for device 1 and device 2 to see both rooms joined.
    let rooms1 = ui1.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui1.wait(rooms1, "dev1 joined R and D", |r| {
        let has_r = r
            .keyed
            .get(&room_id)
            .is_some_and(|x| x["membership"] == "joined");
        let has_d = r
            .keyed
            .get(&dm_id)
            .is_some_and(|x| x["membership"] == "joined" && x["isDirect"] == true);
        (has_r && has_d).then_some(())
    })
    .await;
    let rooms2 = ui2.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui2.wait(rooms2, "dev2 joined R and D", |r| {
        let has_r = r
            .keyed
            .get(&room_id)
            .is_some_and(|x| x["membership"] == "joined");
        let has_d = r
            .keyed
            .get(&dm_id)
            .is_some_and(|x| x["membership"] == "joined");
        (has_r && has_d).then_some(())
    })
    .await;
    ui2.unsubscribe(rooms2);

    // Send a baseline plain message and mark R read so edits can target it.
    let base_id = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({ "msgtype": "m.text", "body": "baseline" }),
    )
    .await;
    let tl1 = ui1
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    ui1.wait(tl1, "baseline visible", |r| {
        r.list
            .iter()
            .any(|i| i["eventId"] == base_id.as_str())
            .then_some(())
    })
    .await;
    ui1.request::<p::RoomMarkRead>(
        Some(&me),
        MarkRoomReadParams {
            room_id: room_id.clone(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        },
    )
    .await;
    ui1.wait(rooms1, "R read", |r| {
        (r.keyed[&room_id]["unread"]["mentions"] == 0
            && r.keyed[&room_id]["unread"]["dot"] == false)
            .then_some(())
    })
    .await;

    // Subscribe to live notifications on device 1.
    let notif1 = ui1
        .subscribe::<p::Notifications>(Some(&me), NotificationsParams::default())
        .await;

    // Noisy sends: direct user mention, @room, keyword "albatross", and an edit adding a mention!
    let x_direct = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": format!("hey {me}"),
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    let x_room = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "@room attention",
            "m.mentions": { "room": true },
        }),
    )
    .await;
    let x_keyword = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "albatross alert",
        }),
    )
    .await;
    let _x_edit = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "* edited ping",
            "m.mentions": { "user_ids": [me] },
            "m.new_content": {
                "msgtype": "m.text",
                "body": "edited ping",
                "m.mentions": { "user_ids": [me] },
            },
            "m.relates_to": { "rel_type": "m.replace", "event_id": base_id },
        }),
    )
    .await;

    // Friend sends ONE direct mention.
    let y_direct = send_now(
        &mut uis,
        &friend,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "friend ping",
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;

    // Wait for all 5 events to arrive in timeline and check Marks!
    ui1.wait(tl1, "all mentions visible with marks", |r| {
        let has_all = [&x_direct, &x_room, &x_keyword, &y_direct]
            .iter()
            .all(|id| r.list.iter().any(|i| i["eventId"] == id.as_str()));
        has_all.then_some(())
    })
    .await;
    {
        let list = &ui1.replica(tl1).list;
        for id in [&x_direct, &x_room, &x_keyword, &base_id] {
            let item = list
                .iter()
                .find(|i| i["eventId"] == id.as_str())
                .expect("noisy item in timeline");
            assert!(
                item["matched"].is_null(),
                "blocked sender item {id} must not be marked in timeline: {item}"
            );
        }
        let y_item = list
            .iter()
            .find(|i| i["eventId"] == y_direct.as_str())
            .expect("friend item in timeline");
        assert!(
            y_item["matched"].is_object(),
            "allowed sender item must be marked in timeline: {y_item}"
        );
    }

    // Room list counts: ONLY friend's mention counts (mentions == 1), ordinary dot is true.
    ui1.wait(rooms1, "only friend mention counted in R", |r| {
        let u = &r.keyed[&room_id]["unread"];
        (u["mentions"] == 1 && u["dot"] == true).then_some(())
    })
    .await;

    // Live notifications: friend's mention notified with matched; none of noisy's did!
    let got_y = ui1
        .wait(notif1, "friend live notification", |r| {
            (r.value["eventId"] == y_direct.as_str()).then(|| r.value.clone())
        })
        .await;
    assert!(
        got_y["matched"].is_object(),
        "friend notification matched: {got_y}"
    );

    // Recent Mentions: room.mentions and room.mentionsLoaded exclude noisy and include friend!
    let scanned = ui1
        .request::<p::RoomMentions>(
            Some(&me),
            MentionsParams {
                room_id: room_id.clone(),
                from: None,
                limit: 100,
                names: true,
                until: None,
                scan: None,
            },
        )
        .await;
    let found_ids: Vec<&str> = scanned.found.iter().map(|f| f.event_id.as_str()).collect();
    assert!(
        found_ids.contains(&y_direct.as_str()),
        "friend missing from room.mentions: {found_ids:?}"
    );
    assert!(
        !found_ids.contains(&x_direct.as_str()),
        "noisy present in room.mentions: {found_ids:?}"
    );
    assert!(
        !found_ids.contains(&base_id.as_str()),
        "noisy edit present in room.mentions: {found_ids:?}"
    );

    let loaded_m = ui1
        .request::<p::RoomMentionsLoaded>(
            Some(&me),
            MentionsParams {
                room_id: room_id.clone(),
                from: None,
                limit: 100,
                names: true,
                until: None,
                scan: None,
            },
        )
        .await;
    let loaded_ids: Vec<&str> = loaded_m.found.iter().map(|f| f.event_id.as_str()).collect();
    assert!(loaded_ids.contains(&y_direct.as_str()));
    assert!(!loaded_ids.contains(&x_direct.as_str()));

    let card_x = ui1
        .request::<p::RoomMention>(
            Some(&me),
            MentionParams {
                room_id: room_id.clone(),
                event_id: x_direct.clone(),
                names: true,
            },
        )
        .await;
    assert!(
        card_x.item.is_none(),
        "room.mention must return None for blocked sender"
    );

    // Inbox: notifications.local excludes noisy in ShowUnread room, includes friend.
    let local_rows = ui1
        .request::<p::NotificationsLocal>(Some(&me), Empty {})
        .await;
    assert!(
        local_rows
            .iter()
            .any(|n| n.event["event_id"] == y_direct.as_str() && n.highlight),
        "friend missing from notifications.local"
    );
    assert!(
        !local_rows
            .iter()
            .any(|n| n.room_id == room_id && n.event["sender"] == noisy.as_str()),
        "noisy present in ShowUnread room's notifications.local"
    );

    // Inbox server list (where supported: Synapse & Tuwunel): onlyHighlights excludes noisy in R.
    match ui1
        .try_request::<p::NotificationsList>(
            Some(&me),
            ListNotificationsParams {
                from: None,
                limit: 50,
                only_highlights: true,
            },
        )
        .await
    {
        Ok(page) => {
            assert!(
                !page
                    .notifications
                    .iter()
                    .any(|n| n.room_id == room_id && n.event["sender"] == noisy.as_str()),
                "noisy leaked into server inbox highlights for R"
            );
            assert!(
                page.notifications
                    .iter()
                    .any(|n| n.room_id == room_id && n.event["event_id"] == y_direct.as_str()),
                "friend missing from server inbox highlights for R"
            );
        }
        Err(err) if err.code == ErrorCode::Unsupported => {
            // Continuwuity has no /notifications endpoint.
        }
        Err(err) => panic!("unexpected notifications.list error: {err:?}"),
    }

    // Ordinary message parity in DM: noisy mentions me in DM D -> notifies as
    // an ordinary DM message (matched == null, NEVER Mentions channel).
    let x_dm = send_now(
        &mut uis,
        &noisy,
        &dm_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": format!("dm ping {me}"),
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    let dm_notif = ui1
        .wait(notif1, "ordinary DM notification from noisy", |r| {
            (r.value["eventId"] == x_dm.as_str()).then(|| r.value.clone())
        })
        .await;
    assert!(
        dm_notif["matched"].is_null(),
        "blocked sender in DM must have matched=null (ordinary DM parity): {dm_notif}"
    );
    assert_eq!(dm_notif["sound"], true, "ordinary DM sound preserved");

    // --- Closed-app Android push test ---
    // Shut down device 2 cleanly, then restart it in background (sync stopped,
    // app closed!). While closed, device 1 keeps noisy blocked; noisy sends a
    // brand new mention in R and in D, and friend sends a brand new mention in R.
    ui2.unsubscribe(bm2);
    drop(ui2);
    backend2.shutdown().await;
    drop(backend2);

    let host2_bg = DirHost::new(&dir2, "blocked-mentions-2");
    let backend2_bg = Backend::start_with_background(std::sync::Arc::new(host2_bg), true)
        .await
        .unwrap();
    let mut ui2_bg = Ui::connect(&backend2_bg);
    let notif2 = ui2_bg
        .subscribe::<p::Notifications>(
            Some(&me),
            NotificationsParams {
                acknowledges: Some(true),
            },
        )
        .await;

    let x_push_room = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "push mention from noisy",
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    let y_push_room = send_now(
        &mut uis,
        &friend,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "push mention from friend",
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    let x_push_dm = send_now(
        &mut uis,
        &noisy,
        &dm_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": "push dm mention from noisy",
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;

    // 1) Noisy's mention in ShowUnread room while app is closed -> PushOutcome::Nothing!
    let outcome_x_room = backend2_bg
        .push(Push {
            tag: tag2.clone(),
            room_id: Some(room_id.clone()),
            event_id: Some(x_push_room.clone()),
            unread: Some(1),
            high_priority: true,
        })
        .await;
    assert_eq!(
        outcome_x_room,
        PushOutcome::Nothing,
        "closed-app push for blocked sender's mention in ShowUnread room must produce nothing"
    );

    // 2) Friend's mention in ShowUnread room while app is closed -> Notified with matched!
    let push_y_fut = backend2_bg.push(Push {
        tag: tag2.clone(),
        room_id: Some(room_id.clone()),
        event_id: Some(y_push_room.clone()),
        unread: Some(1),
        high_priority: true,
    });
    let ack_y_fut = async {
        let n = ui2_bg
            .wait(notif2, "closed-app friend mention push", |r| {
                (r.value["eventId"] == y_push_room.as_str()).then(|| r.value.clone())
            })
            .await;
        assert!(
            n["matched"].is_object(),
            "friend push must have matched: {n}"
        );
        ui2_bg
            .request::<p::NotificationsAck>(
                Some(&me),
                AckParams {
                    event_ids: vec![y_push_room.clone()],
                    read_elsewhere: vec![],
                },
            )
            .await;
    };
    let (outcome_y, ()) = tokio::join!(push_y_fut, ack_y_fut);
    assert_eq!(outcome_y, PushOutcome::Notified);

    // 3) Noisy's mention in DM while app is closed -> Notified as ordinary DM (matched == null)!
    let push_xdm_fut = backend2_bg.push(Push {
        tag: tag2.clone(),
        room_id: Some(dm_id.clone()),
        event_id: Some(x_push_dm.clone()),
        unread: Some(1),
        high_priority: true,
    });
    let ack_xdm_fut = async {
        let n = ui2_bg
            .wait(notif2, "closed-app noisy DM push", |r| {
                (r.value["eventId"] == x_push_dm.as_str()).then(|| r.value.clone())
            })
            .await;
        assert!(
            n["matched"].is_null(),
            "closed-app noisy DM push must have matched=null (never Mentions channel): {n}"
        );
        ui2_bg
            .request::<p::NotificationsAck>(
                Some(&me),
                AckParams {
                    event_ids: vec![x_push_dm.clone()],
                    read_elsewhere: vec![],
                },
            )
            .await;
    };
    let (outcome_xdm, ()) = tokio::join!(push_xdm_fut, ack_xdm_fut);
    assert_eq!(outcome_xdm, PushOutcome::Notified);

    drop(ui2_bg);
    backend2_bg.shutdown().await;
    drop(backend2_bg);

    // --- Invitations unchanged while blocked ---
    let inv_room = uis
        .request::<p::RoomCreate>(
            Some(&noisy),
            CreateRoomParams {
                request: json!({
                    "name": "InviteStillWorks",
                    "preset": "private_chat",
                    "invite": [me],
                }),
            },
        )
        .await
        .room_id;
    ui1.wait(rooms1, "invite from blocked sender still arrives", |r| {
        r.keyed
            .get(&inv_room)
            .is_some_and(|room| room["membership"] == "invited")
            .then_some(())
    })
    .await;

    // --- Unblocking restores counts, timeline marks, and Recent Mentions in place ---
    ui1.request::<p::NotificationsSetBlockedMention>(
        Some(&me),
        SetBlockedMentionParams {
            user_id: noisy.clone(),
            blocked: false,
        },
    )
    .await;

    ui1.wait(tl1, "unblocking restores timeline mark for noisy", |r| {
        r.list
            .iter()
            .find(|i| i["eventId"] == x_direct.as_str())
            .is_some_and(|i| i["matched"].is_object())
            .then_some(())
    })
    .await;

    ui1.wait(rooms1, "unblocking restores mention counts in R", |r| {
        (r.keyed[&room_id]["unread"]["mentions"]
            .as_u64()
            .unwrap_or(0)
            >= 5)
            .then_some(())
    })
    .await;

    let scanned_after = ui1
        .request::<p::RoomMentions>(
            Some(&me),
            MentionsParams {
                room_id: room_id.clone(),
                from: None,
                limit: 100,
                names: true,
                until: None,
                scan: None,
            },
        )
        .await;
    assert!(
        scanned_after.found.iter().any(|f| f.event_id == x_direct),
        "unblocking restores noisy in Recent Mentions"
    );

    drop(ui1);
    drop(uis);
    backend1.shutdown().await;
    backend_s.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn blocked_mentions_unloaded_gap_uses_notification_list_and_keeps_badge_on_404() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 3, "this test needs three accounts");
    let _turn = (accounts.len() < 18).then(|| BLOCKED_MENTIONS_TURN.lock());
    let _turn = match _turn {
        Some(fut) => Some(fut.await),
        None => None,
    };
    let me_account = if accounts.len() >= 18 {
        &accounts[17]
    } else {
        &accounts[0]
    };

    let dir_setup = data_dir("blocked-gap-setup");
    let dir_fresh = data_dir("blocked-gap-fresh");
    let dir_s = data_dir("blocked-gap-senders");

    let backend_setup = start(&dir_setup).await;
    let backend_s = start(&dir_s).await;
    let mut ui = Ui::connect(&backend_setup);
    let mut uis = Ui::connect(&backend_s);

    let me = login(&mut ui, &homeserver, me_account).await;
    let noisy = login(&mut uis, &homeserver, &accounts[1]).await;

    // Block noisy before creating the gap.
    ui.request::<p::NotificationsSetBlockedMention>(
        Some(&me),
        SetBlockedMentionParams {
            user_id: noisy.clone(),
            blocked: true,
        },
    )
    .await;

    let room_id = uis
        .request::<p::RoomCreate>(
            Some(&noisy),
            CreateRoomParams {
                request: json!({ "name": "BlockedGapRoom", "preset": "public_chat" }),
            },
        )
        .await
        .room_id;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "joined gap room", |r| {
        r.keyed
            .get(&room_id)
            .is_some_and(|room| room["membership"] == "joined")
            .then_some(())
    })
    .await;

    // Check whether this homeserver supports /notifications.
    let supports_notifications = !matches!(
        ui.try_request::<p::NotificationsList>(
            Some(&me),
            ListNotificationsParams {
                from: None,
                limit: 1,
                only_highlights: true,
            },
        )
        .await,
        Err(err) if err.code == ErrorCode::Unsupported
    );

    // Send a baseline and mark read, then shut down the recipient device.
    let base = send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({ "msgtype": "m.text", "body": "before gap" }),
    )
    .await;
    let tl = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    ui.wait(tl, "before gap visible", |r| {
        r.list
            .iter()
            .any(|i| i["eventId"] == base.as_str())
            .then_some(())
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
    ui.wait(rooms, "gap room read", |r| {
        (r.keyed[&room_id]["unread"]["dot"] == false).then_some(())
    })
    .await;
    drop(ui);
    backend_setup.shutdown().await;
    drop(backend_setup);

    // While A has no running device, noisy sends 1 mention followed by 120 plain
    // messages so the mention falls outside the fresh sliding sync window on
    // every homeserver (Synapse, Tuwunel, and Continuwuity)!
    send_now(
        &mut uis,
        &noisy,
        &room_id,
        "m.room.message",
        json!({
            "msgtype": "m.text",
            "body": format!("unloaded ping {me}"),
            "m.mentions": { "user_ids": [me] },
        }),
    )
    .await;
    for i in 0..120 {
        send_now(
            &mut uis,
            &noisy,
            &room_id,
            "m.room.message",
            json!({ "msgtype": "m.text", "body": format!("filler {i}") }),
        )
        .await;
    }

    // Sign in fresh: the device has blocked_mentions from account data and
    // does NOT hold noisy's unloaded mention in memory.
    let backend_fresh = start(&dir_fresh).await;
    let mut ui_fresh = Ui::connect(&backend_fresh);
    let _ = login(&mut ui_fresh, &homeserver, me_account).await;
    let rooms_f = ui_fresh.subscribe::<p::Rooms>(Some(&me), Empty {}).await;

    // The most the room's mention count ever showed: what shows never goes
    // only to come back, and a blocked person's mention never shows at all.
    let most_shown = std::cell::Cell::new(0u64);
    if supports_notifications {
        // Synapse & Tuwunel: /notifications?only=highlight attributes noisy's
        // unloaded mention and clears the mention badge while keeping dot=true.
        ui_fresh
            .wait(
                rooms_f,
                "unloaded blocked mention cleared via /notifications",
                |r| {
                    let u = &r.keyed.get(&room_id)?["unread"];
                    most_shown.set(most_shown.get().max(u["mentions"].as_u64().unwrap_or(0)));
                    let server_hl = u["server"]["highlights"].as_u64().unwrap_or(0);
                    (u["provisional"] == false
                        && server_hl >= 1
                        && u["mentions"] == 0
                        && u["dot"] == true)
                        .then_some(())
                },
            )
            .await;
        assert_eq!(
            most_shown.get(),
            0,
            "a blocked person's unloaded mention showed before it was attributed"
        );
    } else {
        // Continuwuity (404): cannot say who sent the unloaded highlight, so keep badge.
        ui_fresh
            .wait(
                rooms_f,
                "unloaded mention badge kept on 404 homeserver",
                |r| {
                    let u = &r.keyed.get(&room_id)?["unread"];
                    (u["messages"].as_u64().unwrap_or(0) >= 100
                        && u["mentions"].as_u64().unwrap_or(0) >= 1)
                        .then_some(())
                },
            )
            .await;
        // Past Highlights' coalescing window (250ms), the 404 lookup and a
        // fresh sign-in's list coming in: the badge stays, never going only
        // to come back.
        for _ in 0..25 {
            ui_fresh.pump(std::time::Duration::from_millis(200)).await;
            let u = &ui_fresh.replica(rooms_f).keyed[&room_id]["unread"];
            assert!(
                u["mentions"].as_u64().unwrap_or(0) >= 1,
                "unsupported server must keep unloaded mention badge: {u}"
            );
        }
    }

    // Clean up: unblock noisy.
    ui_fresh
        .request::<p::NotificationsSetBlockedMention>(
            Some(&me),
            SetBlockedMentionParams {
                user_id: noisy,
                blocked: false,
            },
        )
        .await;

    drop(ui_fresh);
    drop(uis);
    backend_fresh.shutdown().await;
    backend_s.shutdown().await;
}
