//! Pushers and pushes, against a real homeserver. The pushers name a
//! gateway that cannot exist (`.invalid`), so that nothing leaves the rig,
//! where the homeserver takes such a pusher; Continuwuity resolves the
//! gateway's host when the pusher is set and refuses one it cannot, which
//! the tests see as a refusal, and they go on with a host of the project's
//! own that resolves. They look at what the homeserver holds, and hand
//! pushes to the backend themselves, as the app's push service would.

use super::*;
// The apps' runtime, as for every test here (not the crate of the same name).
use super::tokio;
use dirac_core::{
    protocol::push::{PushPlatform, SetPushTokenParams},
    push::{Push, PushOutcome},
};

const APP_ID: &str = "chat.dirac.dev";
const NOWHERE: &str = "https://push.dirac.invalid/_matrix/push/v1/notify";
const RESOLVES: &str = "https://dirac.chat/_matrix/push/v1/notify";

fn token_to(token: Option<&str>, gateway: &str) -> SetPushTokenParams {
    SetPushTokenParams {
        platform: PushPlatform::Fcm,
        app_id: APP_ID.to_owned(),
        token: token.map(str::to_owned),
        gateway: Some(gateway.to_owned()),
    }
}

/// Sets the token with the gateway that cannot exist, and returns it, or,
/// where the homeserver refuses it (as it must show in the account's push
/// state), the one that resolves, set in its place.
async fn set_token(ui: &mut Ui, account: &str, key: &str) -> &'static str {
    ui.request::<p::PushSetToken>(None, token_to(Some(key), NOWHERE))
        .await;
    let id = ui.subscribe::<p::PushStream>(Some(account), Empty {}).await;
    let state = ui
        .wait(id, "the pusher set or refused", |r| {
            (r.value["pusher"] == "set" || r.value["pusher"] == "failed").then(|| r.value.clone())
        })
        .await;
    ui.unsubscribe(id);
    if state["pusher"] == "set" {
        return NOWHERE;
    }
    assert_eq!(state["error"]["code"], "matrix", "{state}");
    assert_eq!(
        state["error"]["matrix"]["errcode"], "M_INVALID_PARAM",
        "{state}"
    );
    assert!(state["changedAt"].as_u64().is_some(), "{state}");
    eprintln!("the homeserver refused the pusher: {state}");
    ui.request::<p::PushSetToken>(None, token_to(Some(key), RESOLVES))
        .await;
    RESOLVES
}

/// The pushers of the account's user whose push key starts with `prefix`:
/// those of this run, whichever device set them.
async fn pushers(ui: &mut Ui, account: &str, prefix: &str) -> Vec<Value> {
    let listed = ui
        .request::<p::RawRequest>(
            Some(account),
            RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/pushers".to_owned(),
                query: None,
                body: None,
            },
        )
        .await;
    listed["pushers"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| p["pushkey"].as_str().is_some_and(|k| k.starts_with(prefix)))
        .collect()
}

/// Waits until the account's user has exactly the pushers of this run that
/// `check` accepts.
async fn until_pushers(
    ui: &mut Ui,
    account: &str,
    prefix: &str,
    what: &str,
    check: impl Fn(&[Value]) -> bool,
) -> Vec<Value> {
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let listed = pushers(ui, account, prefix).await;
        if check(&listed) {
            return listed;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "{what}: the homeserver holds {listed:#?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
}

/// The one pusher of `listed` with push key `key`, checked as Dirac sets
/// it; returns its tag.
fn tag_of(listed: &[Value], key: &str, gateway: &str) -> String {
    let pusher = listed
        .iter()
        .find(|p| p["pushkey"] == key)
        .unwrap_or_else(|| panic!("no pusher with {key} in {listed:#?}"));
    assert_eq!(pusher["kind"], "http");
    assert_eq!(pusher["app_id"], APP_ID);
    assert_eq!(pusher["data"]["url"], gateway);
    assert_eq!(pusher["data"]["format"], "event_id_only");
    let tag = pusher["data"]["tag"].as_str().expect("a tag").to_owned();
    assert!(tag.len() >= 24, "a tag too short to be random: {tag}");
    tag
}

async fn until_push_state(ui: &mut Ui, account: &str, wanted: &'static str) -> Value {
    let id = ui.subscribe::<p::PushStream>(Some(account), Empty {}).await;
    let state = ui
        .wait(id, "the pusher's state", |r| {
            (r.value["pusher"] == wanted).then(|| r.value.clone())
        })
        .await;
    ui.unsubscribe(id);
    state
}

/// Each account keeps a pusher of its own with the device's token, two
/// accounts of one homeserver alike; they follow a new token and its
/// removal, are set again at a start, and go with a sign-out.
#[tokio::test(flavor = "multi_thread")]
async fn each_account_keeps_a_pusher_with_the_device_s_token() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let first_key = format!("{run}-first");
    let second_key = format!("{run}-second");
    let dir = data_dir("push-pushers");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let bob = login(&mut ui, &homeserver, &accounts[1]).await;

    // No token, no pusher.
    until_push_state(&mut ui, &alice, "noToken").await;

    // A token: each account sets a pusher with it, with a tag of its own.
    // Both stay, though they share the push key and the homeserver.
    let gw = set_token(&mut ui, &alice, &first_key).await;
    let listed = until_pushers(&mut ui, &alice, &run, "alice's pusher", |l| {
        l.len() == 1 && l[0]["pushkey"] == first_key.as_str()
    })
    .await;
    let alice_tag = tag_of(&listed, &first_key, gw);
    let listed = until_pushers(&mut ui, &bob, &run, "bob's pusher", |l| {
        l.len() == 1 && l[0]["pushkey"] == first_key.as_str()
    })
    .await;
    let bob_tag = tag_of(&listed, &first_key, gw);
    assert_ne!(alice_tag, bob_tag);
    let state = until_push_state(&mut ui, &alice, "set").await;
    assert!(state["changedAt"].as_u64().is_some());
    // Alice's pusher survived Bob's.
    let listed = pushers(&mut ui, &alice, &run).await;
    assert_eq!(tag_of(&listed, &first_key, gw), alice_tag);

    // A new token replaces the old one, under the same tags.
    ui.request::<p::PushSetToken>(None, token_to(Some(&second_key), gw))
        .await;
    for (account, tag) in [(&alice, &alice_tag), (&bob, &bob_tag)] {
        let listed = until_pushers(&mut ui, account, &run, "the new token", |l| {
            l.len() == 1 && l[0]["pushkey"] == second_key.as_str()
        })
        .await;
        assert_eq!(&tag_of(&listed, &second_key, gw), tag);
    }

    // At a start the pusher is set again, from the token the device kept,
    // under the same tag.
    drop(ui);
    backend.shutdown().await;
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    until_push_state(&mut ui, &alice, "set").await;
    let listed = pushers(&mut ui, &alice, &run).await;
    assert_eq!(tag_of(&listed, &second_key, gw), alice_tag);

    // No token any more: no pusher.
    ui.request::<p::PushSetToken>(None, token_to(None, gw))
        .await;
    for account in [&alice, &bob] {
        until_pushers(&mut ui, account, &run, "no pusher", <[Value]>::is_empty).await;
    }
    until_push_state(&mut ui, &bob, "noToken").await;

    // A sign-out takes the account's pusher with it, and leaves the other
    // account's; signed in again, the account gets a new tag.
    ui.request::<p::PushSetToken>(None, token_to(Some(&first_key), gw))
        .await;
    until_pushers(&mut ui, &alice, &run, "alice's pusher again", |l| {
        l.len() == 1
    })
    .await;
    until_pushers(&mut ui, &bob, &run, "bob's pusher again", |l| l.len() == 1).await;
    ui.request::<p::AuthLogout>(Some(&alice), Empty {}).await;
    let listed = until_pushers(&mut ui, &bob, &run, "bob's pusher kept", |l| l.len() == 1).await;
    assert_eq!(tag_of(&listed, &first_key, gw), bob_tag);
    let alice = login(&mut ui, &homeserver, &accounts[0]).await;
    let listed = until_pushers(
        &mut ui,
        &alice,
        &run,
        "only the new sign-in's pusher",
        |l| l.len() == 1,
    )
    .await;
    assert_ne!(tag_of(&listed, &first_key, gw), alice_tag);

    // Nothing of this run is left on the homeserver.
    ui.request::<p::PushSetToken>(None, token_to(None, gw))
        .await;
    for account in [&alice, &bob] {
        until_pushers(
            &mut ui,
            account,
            &run,
            "no pusher left",
            <[Value]>::is_empty,
        )
        .await;
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A token the backend cannot use is refused, and nothing changes.
#[tokio::test(flavor = "multi_thread")]
async fn a_token_that_cannot_be_used_is_refused() {
    let Some((_, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("push-refused");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let mut bad = token_to(Some("t"), NOWHERE);
    bad.gateway = Some("https://push.dirac.invalid/notify".to_owned());
    let error = ui
        .try_request::<p::PushSetToken>(None, bad)
        .await
        .expect_err("a gateway without the notify path");
    assert_eq!(error.code, ErrorCode::BadRequest);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

fn pushed(tag: &str, room_id: &str, event_id: &str) -> Push {
    Push {
        tag: tag.to_owned(),
        room_id: Some(room_id.to_owned()),
        event_id: Some(event_id.to_owned()),
        unread: Some(1),
        high_priority: true,
    }
}

fn encrypted() -> Value {
    json!({
        "initial_state": [{
            "type": "m.room.encryption",
            "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }],
    })
}

/// Sends a message and returns its event ID once the homeserver took it.
async fn send(ui: &mut Ui, account: &str, room_id: &str, content: Value) -> String {
    let body = content["body"].as_str().unwrap().to_owned();
    let timeline = ui
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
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
    let event_id = ui
        .wait(timeline, "the message to be sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(item, text)| *text == body && item["eventId"].is_string())
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        })
        .await;
    ui.unsubscribe(timeline);
    event_id
}

fn text(body: &str) -> Value {
    json!({ "msgtype": "m.text", "body": body })
}

fn mention(body: &str, user_id: &str) -> Value {
    json!({ "msgtype": "m.text", "body": body, "m.mentions": { "user_ids": [user_id] } })
}

async fn until_sync(ui: &mut Ui, account: &str, state: &'static str) {
    let session = ui
        .subscribe::<p::SessionStream>(Some(account), Empty {})
        .await;
    ui.wait(session, "the sync's state", |r| {
        (r.value["sync"] == state && r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    ui.unsubscribe(session);
}

/// The tag of the account's pusher, as the homeserver holds it.
async fn tag(ui: &mut Ui, account: &str, run: &str, key: &str, gw: &str) -> String {
    let listed = until_pushers(ui, account, run, "the pusher", |l| l.len() == 1).await;
    tag_of(&listed, key, gw)
}

/// The event IDs of the notifications a replica of `notifications` got in
/// `rooms`: the test's own, since other tests write to the same accounts.
fn told(replica: &Replica, rooms: &[&str]) -> Vec<String> {
    let ours = |v: &&Value| v["roomId"].as_str().is_some_and(|r| rooms.contains(&r));
    for v in replica.values.iter().filter(ours) {
        eprintln!(
            "told: {} {} {} {:?}",
            v["eventId"], v["roomId"], v["type"], v["content"]["body"]
        );
    }
    replica
        .values
        .iter()
        .filter(ours)
        .filter_map(|v| v["eventId"].as_str().map(str::to_owned))
        .collect()
}

/// While the accounts do not sync, as in the background on Android, a push
/// is told by the device's own rules, whatever the homeserver's say, in
/// plain and encrypted rooms, for each account by its tag; once only, and
/// the sync, started again, repeats none of it.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_is_told_by_the_device_s_rules_while_the_sync_is_stopped() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-receive");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[2]).await;
    let carol = login(&mut ui, &homeserver, &accounts[3]).await;
    let bob_dir = data_dir("push-send");
    let bob_backend = start(&bob_dir).await;
    let mut bob_ui = Ui::connect(&bob_backend);
    let bob = login(&mut bob_ui, &homeserver, &accounts[4]).await;

    // Bob writes in a plain room with Alice and Carol, and in an encrypted
    // one with Alice. The joins go through the receiving device's own UI.
    let plain = {
        let id = bob_ui
            .request::<p::RoomCreate>(
                Some(&bob),
                CreateRoomParams {
                    request: json!({ "name": "Porch", "invite": [alice.as_str(), carol.as_str()] }),
                },
            )
            .await
            .room_id;
        for joiner in [&alice, &carol] {
            join(&mut ui, joiner, &id).await;
        }
        id
    };
    let vault = {
        let mut request = encrypted();
        request["name"] = json!("Larder");
        request["invite"] = json!([alice.as_str()]);
        let id = bob_ui
            .request::<p::RoomCreate>(Some(&bob), CreateRoomParams { request })
            .await
            .room_id;
        join(&mut ui, &alice, &id).await;
        id
    };

    // Alice's device rules: messages of group rooms show as unread only,
    // and "marmalade" is a keyword. Her account's push rules, which other
    // clients write, keep the larder quiet: the homeserver's rules would
    // never tell the keyword.
    let rules = p::notifications::UnreadRules {
        keywords: vec!["marmalade".to_owned()],
        ..Default::default()
    };
    ui.request::<p::NotificationsSetRules>(Some(&alice), rules)
        .await;
    ui.request::<p::RawRequest>(
        Some(&alice),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: format!(
                "/_matrix/client/v3/pushrules/global/room/{}",
                vault.replace('!', "%21").replace(':', "%3A")
            ),
            query: None,
            body: Some(json!({ "actions": [] })),
        },
    )
    .await;

    let gw = set_token(&mut ui, &alice, &key).await;
    let alice_tag = tag(&mut ui, &alice, &run, &key, gw).await;
    let carol_tag = tag(&mut ui, &carol, &run, &key, gw).await;
    for account in [&alice, &carol] {
        until_sync(&mut ui, account, "running").await;
    }
    let alice_told = ui
        .subscribe::<p::Notifications>(Some(&alice), Empty {})
        .await;
    let carol_told = ui
        .subscribe::<p::Notifications>(Some(&carol), Empty {})
        .await;
    let read_elsewhere = ui
        .subscribe::<p::ReadElsewhereStream>(Some(&alice), Empty {})
        .await;

    // The app goes to the background: no account syncs.
    backend.set_background(true);
    for account in [&alice, &carol] {
        until_sync(&mut ui, account, "idle").await;
    }

    // A message of a group room: unread, nothing to tell.
    let hello = send(&mut bob_ui, &bob, &plain, text("just saying hello")).await;
    assert_eq!(
        backend.push(pushed(&alice_tag, &plain, &hello)).await,
        PushOutcome::Nothing
    );
    // One that mentions Alice is told, as a ping.
    let look = send(&mut bob_ui, &bob, &plain, mention("alice, look", &alice)).await;
    assert_eq!(
        backend.push(pushed(&alice_tag, &plain, &look)).await,
        PushOutcome::Notified
    );
    ui.wait(alice_told, "the mention", |r| {
        let n = &r.value;
        (n["eventId"] == look.as_str()
            && n["roomId"] == plain.as_str()
            && n["sender"] == bob.as_str()
            && n["highlight"] == true
            && n["content"]["body"] == "alice, look")
            .then_some(())
    })
    .await;
    // In the encrypted room: the keyword is told, decrypted, though the
    // homeserver's rules keep the room quiet; a plain message is not.
    let toast = send(&mut bob_ui, &bob, &vault, text("toast with marmalade")).await;
    let plain_toast = send(&mut bob_ui, &bob, &vault, text("plain toast")).await;
    assert_eq!(
        backend.push(pushed(&alice_tag, &vault, &toast)).await,
        PushOutcome::Notified
    );
    ui.wait(alice_told, "the keyword", |r| {
        let n = &r.value;
        (n["eventId"] == toast.as_str()
            && n["type"] == "m.room.message"
            && n["content"]["body"] == "toast with marmalade"
            && n["matched"]["keywords"] == json!(["marmalade"]))
        .then_some(())
    })
    .await;
    assert_eq!(
        backend.push(pushed(&alice_tag, &vault, &plain_toast)).await,
        PushOutcome::Nothing
    );
    // A push again for what was told tells nothing.
    assert_eq!(
        backend.push(pushed(&alice_tag, &vault, &toast)).await,
        PushOutcome::Nothing
    );

    // Carol's push goes to Carol.
    let hi = send(&mut bob_ui, &bob, &plain, mention("carol, hi", &carol)).await;
    assert_eq!(
        backend.push(pushed(&carol_tag, &plain, &hi)).await,
        PushOutcome::Notified
    );
    ui.wait(carol_told, "Carol's mention", |r| {
        (r.value["eventId"] == hi.as_str()).then_some(())
    })
    .await;
    assert_eq!(
        backend.push(pushed(&alice_tag, &plain, &hi)).await,
        PushOutcome::Nothing
    );
    assert_eq!(
        told(ui.replica(alice_told), &[plain.as_str(), vault.as_str()]),
        [look.clone(), toast.clone()]
    );

    // A tag nobody here has.
    assert_eq!(
        backend.push(pushed("not-a-tag", &plain, &hi)).await,
        PushOutcome::UnknownAccount
    );
    // Everything read elsewhere: the account's notifications go.
    let cleared = Push {
        tag: alice_tag.clone(),
        room_id: None,
        event_id: None,
        unread: Some(0),
        high_priority: false,
    };
    assert_eq!(backend.push(cleared).await, PushOutcome::Cleared);
    ui.wait(read_elsewhere, "the clear", |r| {
        (r.value.is_object() && r.value.get("roomId").is_none()).then_some(())
    })
    .await;
    let state = until_push_state(&mut ui, &alice, "set").await;
    assert!(state["lastPushAt"].as_u64().is_some());

    // Back in front: the sync starts again and tells none of it again.
    // What arrives now is told once, by the sync or, should the sync's first
    // answer of the run take it in silently, by its push, which the
    // homeserver sends for it either way.
    backend.set_background(false);
    until_sync(&mut ui, &alice, "running").await;
    let mut news = Vec::new();
    for body in ["alice, welcome back", "alice, again"] {
        let event = send(&mut bob_ui, &bob, &plain, mention(body, &alice)).await;
        let outcome = backend.push(pushed(&alice_tag, &plain, &event)).await;
        assert!(
            matches!(
                outcome,
                PushOutcome::Syncing | PushOutcome::Nothing | PushOutcome::Notified
            ),
            "{outcome:?}"
        );
        ui.wait(alice_told, "the notification in front", |r| {
            (r.value["eventId"] == event.as_str()).then_some(())
        })
        .await;
        // Told already: a push again tells nothing.
        assert_eq!(
            backend.push(pushed(&alice_tag, &plain, &event)).await,
            PushOutcome::Nothing
        );
        news.push(event);
    }
    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
    ui.pump(std::time::Duration::from_millis(500)).await;
    assert_eq!(
        told(ui.replica(alice_told), &[plain.as_str(), vault.as_str()]),
        [
            look.clone(),
            toast.clone(),
            news[0].clone(),
            news[1].clone()
        ]
    );

    // A push that starts the app without a window: no account syncs, and
    // the account is found by its tag and told about while it never did.
    drop(ui);
    backend.shutdown().await;
    let wake = send(&mut bob_ui, &bob, &plain, mention("alice, wake up", &alice)).await;
    let backend = Backend::start_in_background(Arc::new(DirHost::new(&dir, "Dirac test")))
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let alice_told = ui
        .subscribe::<p::Notifications>(Some(&alice), Empty {})
        .await;
    assert_eq!(
        backend.push(pushed(&alice_tag, &plain, &wake)).await,
        PushOutcome::Notified
    );
    ui.wait(alice_told, "the notification of a cold start", |r| {
        (r.value["eventId"] == wake.as_str()).then_some(())
    })
    .await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&alice), Empty {})
        .await;
    assert_eq!(ui.replica(session).value["sync"], "idle");

    ui.request::<p::PushSetToken>(None, token_to(None, gw))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(bob_ui);
    bob_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bob_dir);
}

async fn join(ui: &mut Ui, joiner: &str, room_id: &str) {
    let rooms = ui.subscribe::<p::Rooms>(Some(joiner), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(joiner),
        JoinParams {
            id_or_alias: room_id.to_owned(),
            via: vec![],
        },
    )
    .await;
    ui.wait(rooms, "the room joined", |r| {
        r.keyed
            .get(room_id)
            .filter(|room| room["membership"] == "joined")
            .map(|_| ())
    })
    .await;
    ui.unsubscribe(rooms);
}

/// An encrypted event this device has no key for is told unread, at the
/// room's level, and told again with what it says once the key arrives.
#[tokio::test(flavor = "multi_thread")]
async fn an_event_without_its_key_is_told_unread_then_replaced() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    // Dave's first device, and Erin, who writes.
    let first_dir = data_dir("push-unread-first");
    let first = start(&first_dir).await;
    let mut first_ui = Ui::connect(&first);
    let dave = login(&mut first_ui, &homeserver, &accounts[7]).await;
    let erin = login(&mut first_ui, &homeserver, &accounts[4]).await;
    let mut request = encrypted();
    request["name"] = json!("Cellar");
    request["invite"] = json!([dave.as_str()]);
    let cellar = first_ui
        .request::<p::RoomCreate>(Some(&erin), CreateRoomParams { request })
        .await
        .room_id;
    join(&mut first_ui, &dave, &cellar).await;
    // Sent before Dave's second device exists: its key never reaches it.
    let secret = send(
        &mut first_ui,
        &erin,
        &cellar,
        text("the key is under the mat"),
    )
    .await;

    // Dave's second device, where encrypted rooms notify.
    let second_dir = data_dir("push-unread-second");
    let (second, second_host) = start_with_host(&second_dir).await;
    let mut ui = Ui::connect(&second);
    let dave_here = login(&mut ui, &homeserver, &accounts[7]).await;
    assert_eq!(dave_here, dave);
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.encrypted_room = p::notifications::MessageLevel::NotifyLoud;
    ui.request::<p::NotificationsSetRules>(Some(&dave), rules)
        .await;
    let gw = set_token(&mut ui, &dave, &key).await;
    // The pushers of both of Dave's devices would match: this device's tag
    // is the one it keeps.
    let listed = until_pushers(&mut ui, &dave, &run, "the pusher", |l| l.len() == 1).await;
    let dave_tag = tag_of(&listed, &key, gw);
    until_sync(&mut ui, &dave, "running").await;
    let told_here = ui
        .subscribe::<p::Notifications>(Some(&dave), Empty {})
        .await;
    second.set_background(true);
    until_sync(&mut ui, &dave, "idle").await;

    assert_eq!(
        second.push(pushed(&dave_tag, &cellar, &secret)).await,
        PushOutcome::Notified
    );
    ui.wait(told_here, "the unread notification", |r| {
        let n = &r.value;
        (n["eventId"] == secret.as_str()
            && n["type"] == "m.room.encrypted"
            && n["sender"] == erin.as_str()
            && n["content"] == json!({}))
        .then_some(())
    })
    .await;

    // The key arrives (here by an export from the first device): the event
    // is told again, readable, under the same ID.
    let exported = first_ui
        .request::<p::CryptoExportKeys>(
            Some(&dave),
            ExportKeysParams {
                passphrase: "pass".to_owned(),
                into: None,
            },
        )
        .await
        .data
        .expect("the export");
    second_host.put_file("keys", exported.into_bytes());
    ui.request::<p::CryptoImportKeys>(
        Some(&dave),
        ImportKeysParams {
            passphrase: "pass".to_owned(),
            file: FileRef {
                id: "keys".to_owned(),
            },
        },
    )
    .await;
    ui.wait(told_here, "the replacement", |r| {
        let n = &r.value;
        (n["eventId"] == secret.as_str()
            && n["type"] == "m.room.message"
            && n["content"]["body"] == "the key is under the mat")
            .then_some(())
    })
    .await;
    assert_eq!(
        told(ui.replica(told_here), &[cellar.as_str()]),
        [secret.clone(), secret.clone()]
    );

    ui.request::<p::PushSetToken>(None, token_to(None, gw))
        .await;
    drop(ui);
    second.shutdown().await;
    drop(first_ui);
    first.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}
