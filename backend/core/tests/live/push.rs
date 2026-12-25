//! Pushers and pushes, against a real homeserver. The pushers name the
//! rig's fake push gateway (`DIRAC_TEST_PUSH_URL`, a private address the
//! rig's homeservers are set up to deliver to), or without one a gateway
//! that cannot exist (`.invalid`), which Synapse and Tuwunel take and
//! Continuwuity refuses: there the tests check the refusal and say that
//! they ran without a gateway. No test names a public host. The tests look
//! at what the homeserver holds, and hand pushes to the backend themselves,
//! as the app's push service would; with the gateway they hand over what
//! the homeserver posted to it (`DIRAC_TEST_PUSH_CAPTURE`).

use super::*;
// The apps' runtime, as for every test here (not the crate of the same name).
use super::tokio;
use dirac_core::{
    host::Host as _,
    protocol::push::{PushPlatform, SetPushTokenParams},
    push::{CatchUpRooms, Push, PushOutcome},
};

// Silence on the devices the user is not at.
#[path = "elsewhere.rs"]
mod elsewhere;

const APP_ID: &str = "chat.dirac.dev";
const NOWHERE: &str = "https://push.dirac.invalid/_matrix/push/v1/notify";

/// The senders whose identity a test sets up on a client of its own. Nobody
/// else signs in to them: an app that signs in at the same moment sets one up
/// as well, and the last one taken leaves the other's device unsigned.
const SENDER_ACCOUNTS: std::ops::Range<usize> = 98..101;

/// The rig's fake gateway, when it has one.
fn fake_gateway() -> Option<String> {
    std::env::var("DIRAC_TEST_PUSH_URL")
        .ok()
        .filter(|url| !url.is_empty())
}

fn gateway() -> String {
    fake_gateway().unwrap_or_else(|| NOWHERE.to_owned())
}

fn token_to(token: Option<&str>, gateway: &str) -> SetPushTokenParams {
    SetPushTokenParams {
        platform: PushPlatform::Fcm,
        app_id: APP_ID.to_owned(),
        token: token.map(str::to_owned),
        gateway: Some(gateway.to_owned()),
        sandbox: false,
        silent: false,
        quiet: Vec::new(),
    }
}

/// Sets the token, and returns the gateway the pushers carry; None where
/// the homeserver refused them, as it must show in the account's push
/// state (Continuwuity without the rig's gateway).
pub(super) async fn set_token(ui: &mut Ui, account: &str, key: &str) -> Option<String> {
    let gw = gateway();
    ui.request::<p::PushSetToken>(None, token_to(Some(key), &gw))
        .await;
    let id = ui.subscribe::<p::PushStream>(Some(account), Empty {}).await;
    let state = ui
        .wait(id, "the pusher set or refused", |r| {
            (r.value["pusher"] == "set" || r.value["pusher"] == "failed").then(|| r.value.clone())
        })
        .await;
    ui.unsubscribe(id);
    if state["pusher"] == "set" {
        return Some(gw);
    }
    assert_eq!(state["error"]["code"], "matrix", "{state}");
    assert_eq!(
        state["error"]["matrix"]["errcode"], "M_INVALID_PARAM",
        "{state}"
    );
    assert!(state["changedAt"].as_u64().is_some(), "{state}");
    eprintln!("ran without a gateway: the homeserver refused the pusher to {gw}: {state}");
    None
}

/// An ID as a path segment.
fn enc(id: &str) -> String {
    id.replace('!', "%21")
        .replace(':', "%3A")
        .replace('$', "%24")
}

/// The tag the account keeps, set or not on the homeserver.
pub(super) async fn kept_tag(ui: &mut Ui, host: &DirHost, account: &str) -> String {
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let slot = ui.replica(accounts).keyed[account]["slot"]
        .as_str()
        .expect("a slot")
        .to_owned();
    ui.unsubscribe(accounts);
    // Kept as the account sets its pusher, which may not have begun.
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
    let Some(gw) = set_token(&mut ui, &alice, &first_key).await else {
        ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
            .await;
        drop(ui);
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
        return;
    };
    let gw = gw.as_str();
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
    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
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
    let listed = until_pushers(&mut ui, &bob, &run, "bob's pusher again", |l| l.len() == 1).await;
    // A clear gave each account a new tag: a push still on its way under the
    // old one names nobody.
    let bob_tag_now = tag_of(&listed, &first_key, gw);
    assert_ne!(bob_tag_now, bob_tag);
    ui.request::<p::AuthLogout>(Some(&alice), Empty {}).await;
    let listed = until_pushers(&mut ui, &bob, &run, "bob's pusher kept", |l| l.len() == 1).await;
    assert_eq!(tag_of(&listed, &first_key, gw), bob_tag_now);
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
    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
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

pub(super) fn pushed(tag: &str, room_id: &str, event_id: &str) -> Push {
    Push {
        tag: tag.to_owned(),
        room_id: Some(room_id.to_owned()),
        event_id: Some(event_id.to_owned()),
        unread: Some(1),
        high_priority: true,
    }
}

pub(super) fn encrypted() -> Value {
    json!({
        "initial_state": [{
            "type": "m.room.encryption",
            "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }],
    })
}

/// Sends a message and returns its event ID once the homeserver took it.
pub(super) async fn send(ui: &mut Ui, account: &str, room_id: &str, content: Value) -> String {
    send_in(ui, account, room_id, Focus::Live, content).await
}

/// `send`, in the timeline `focus` names: a thread's, say.
async fn send_in(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    focus: Focus,
    content: Value,
) -> String {
    send_replying(ui, account, room_id, focus, None, content).await
}

/// `send_in`, as a reply to the message `reply_to` names.
async fn send_replying(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    focus: Focus,
    reply_to: Option<String>,
    content: Value,
) -> String {
    let body = content["body"].as_str().unwrap().to_owned();
    // The sender's own device may hear of a room it just made a moment
    // after the homeserver made it.
    let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
    ui.wait(rooms, "the room on the sender's device", |r| {
        r.keyed.get(room_id).map(|_| ())
    })
    .await;
    ui.unsubscribe(rooms);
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
            content,
            event_type: None,
            reply_to,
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

/// Sends an edit of `original`, which shows as no message of its own, and
/// returns its event ID, as the room's history on the homeserver has it.
async fn send_edit(
    ui: &mut Ui,
    account: &str,
    room_id: &str,
    original: &str,
    content: Value,
) -> String {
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
    for _ in 0..100 {
        let page = ui
            .request::<p::RawRequest>(
                Some(account),
                RawRequestParams {
                    method: "GET".to_owned(),
                    path: format!("/_matrix/client/v3/rooms/{}/messages", enc(room_id)),
                    query: Some(vec![
                        ("dir".to_owned(), "b".to_owned()),
                        ("limit".to_owned(), "20".to_owned()),
                    ]),
                    body: None,
                },
            )
            .await;
        let found = page["chunk"].as_array().into_iter().flatten().find(|e| {
            e["content"]["m.relates_to"]["rel_type"] == "m.replace"
                && e["content"]["m.relates_to"]["event_id"] == original
        });
        if let Some(id) = found.and_then(|e| e["event_id"].as_str()) {
            return id.to_owned();
        }
        ui.pump(std::time::Duration::from_millis(200)).await;
    }
    panic!("the edit of {original} was not sent");
}

fn text(body: &str) -> Value {
    json!({ "msgtype": "m.text", "body": body })
}

fn mention(body: &str, user_id: &str) -> Value {
    json!({ "msgtype": "m.text", "body": body, "m.mentions": { "user_ids": [user_id] } })
}

pub(super) async fn until_sync(ui: &mut Ui, account: &str, state: &'static str) {
    let session = ui
        .subscribe::<p::SessionStream>(Some(account), Empty {})
        .await;
    ui.wait(session, "the sync's state", |r| {
        (r.value["sync"] == state && r.value["roomListLoaded"] == true).then_some(())
    })
    .await;
    ui.unsubscribe(session);
}

/// A notifier as the app's: subscribed to an account's notifications and
/// clears, acknowledging what it takes, as its record of what it showed
/// would.
pub(super) struct Notifier {
    account: String,
    pub(super) told: u32,
    pub(super) clears: u32,
    acked: usize,
    acked_clears: usize,
}

pub(super) async fn notifier(ui: &mut Ui, account: &str) -> Notifier {
    let told = ui
        .subscribe::<p::Notifications>(
            Some(account),
            p::notifications::NotificationsParams {
                acknowledges: Some(true),
            },
        )
        .await;
    let clears = ui
        .subscribe::<p::ReadElsewhereStream>(Some(account), Empty {})
        .await;
    Notifier {
        account: account.to_owned(),
        told,
        clears,
        acked: 0,
        acked_clears: 0,
    }
}

impl Notifier {
    /// Takes what came so far as lost: a post that failed, acknowledged
    /// never.
    fn skip(&mut self, ui: &Ui) {
        self.acked = ui.replica(self.told).values.len();
    }

    /// Acknowledges what came since the last time.
    async fn ack(&mut self, ui: &mut Ui) {
        let values = ui.replica(self.told).values.clone();
        let event_ids: Vec<String> = values[self.acked..]
            .iter()
            .filter_map(|v| v["eventId"].as_str().map(str::to_owned))
            .collect();
        self.acked = values.len();
        let clears = ui.replica(self.clears).values.clone();
        let read_elsewhere: Vec<u64> = clears[self.acked_clears..]
            .iter()
            .filter_map(|v| v["seq"].as_u64())
            .collect();
        self.acked_clears = clears.len();
        if !event_ids.is_empty() || !read_elsewhere.is_empty() {
            ui.request::<p::NotificationsAck>(
                Some(&self.account),
                p::notifications::AckParams {
                    event_ids,
                    read_elsewhere,
                },
            )
            .await;
        }
    }
}

/// Hands a push over as the app's push service does, while the notifiers
/// acknowledge as the app's would, and returns what it came to.
pub(super) async fn push_through(
    backend: &Backend,
    ui: &mut Ui,
    notifiers: &mut [&mut Notifier],
    push: Push,
) -> PushOutcome {
    let backend = backend.clone();
    let task = tokio::spawn(async move { backend.push(push).await });
    loop {
        if task.is_finished() {
            return task.await.unwrap();
        }
        ui.pump(std::time::Duration::from_millis(50)).await;
        for notifier in notifiers.iter_mut() {
            notifier.ack(ui).await;
        }
    }
}

/// Whether a notification shows what its event says, or, where the
/// timeline would warn about the sender, says nothing of it.
fn shows(n: &Value, body: &str) -> bool {
    if n["shield"].is_null() {
        n["content"]["body"] == body
    } else {
        n["content"] == json!({}) && n["matched"].is_null()
    }
}

/// The event IDs of the notifications a replica of `notifications` got in
/// `rooms`: the test's own, since other tests write to the same accounts.
pub(super) fn told(replica: &Replica, rooms: &[&str]) -> Vec<String> {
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
        .fold(Vec::new(), |mut ids, id| {
            // The same notification sent again for a push is the same.
            if ids.last() != Some(&id) {
                ids.push(id);
            }
            ids
        })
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
    let (backend, host) = start_with_host(&dir).await;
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

    set_token(&mut ui, &alice, &key).await;
    let alice_tag = kept_tag(&mut ui, &host, &alice).await;
    let carol_tag = kept_tag(&mut ui, &host, &carol).await;
    for account in [&alice, &carol] {
        until_sync(&mut ui, account, "running").await;
    }
    let mut alice_n = notifier(&mut ui, &alice).await;
    let mut carol_n = notifier(&mut ui, &carol).await;
    let (alice_told, carol_told, read_elsewhere) = (alice_n.told, carol_n.told, alice_n.clears);

    // The app goes to the background: no account syncs.
    backend.set_background(true);
    for account in [&alice, &carol] {
        until_sync(&mut ui, account, "idle").await;
    }

    // A message of a group room: unread, nothing to tell.
    let hello = send(&mut bob_ui, &bob, &plain, text("just saying hello")).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &plain, &hello)
        )
        .await,
        PushOutcome::Nothing
    );
    // One that mentions Alice is told, as a ping.
    let look = send(&mut bob_ui, &bob, &plain, mention("alice, look", &alice)).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &plain, &look)
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(alice_told, "the mention", |r| {
        let n = &r.value;
        (n["eventId"] == look.as_str()
            && n["roomId"] == plain.as_str()
            && n["sender"] == bob.as_str()
            && n["highlight"] == true
            && shows(n, "alice, look"))
        .then_some(())
    })
    .await;
    // In the encrypted room: the keyword is told, decrypted, though the
    // homeserver's rules keep the room quiet; a plain message is not.
    let toast = send(&mut bob_ui, &bob, &vault, text("toast with marmalade")).await;
    let plain_toast = send(&mut bob_ui, &bob, &vault, text("plain toast")).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &vault, &toast)
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(alice_told, "the keyword", |r| {
        let n = &r.value;
        (n["eventId"] == toast.as_str()
            && n["type"] == "m.room.message"
            && shows(n, "toast with marmalade")
            && (!n["shield"].is_null() || n["matched"]["keywords"] == json!(["marmalade"])))
        .then_some(())
    })
    .await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &vault, &plain_toast)
        )
        .await,
        PushOutcome::Nothing
    );
    // A push again for what was told tells nothing.
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &vault, &toast)
        )
        .await,
        PushOutcome::Nothing
    );

    // Carol's push goes to Carol.
    let hi = send(&mut bob_ui, &bob, &plain, mention("carol, hi", &carol)).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&carol_tag, &plain, &hi)
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(carol_told, "Carol's mention", |r| {
        (r.value["eventId"] == hi.as_str()).then_some(())
    })
    .await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &plain, &hi)
        )
        .await,
        PushOutcome::Nothing
    );
    assert_eq!(
        told(ui.replica(alice_told), &[plain.as_str(), vault.as_str()]),
        [look.clone(), toast.clone()]
    );

    // A tag nobody here has.
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed("not-a-tag", &plain, &hi)
        )
        .await,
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
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            cleared
        )
        .await,
        PushOutcome::Cleared
    );
    ui.wait(read_elsewhere, "the clear", |r| {
        (r.value.is_object() && r.value.get("roomId").is_none()).then_some(())
    })
    .await;
    let state = ui.subscribe::<p::PushStream>(Some(&alice), Empty {}).await;
    ui.wait(state, "the push noted", |r| {
        r.value["lastPushAt"].as_u64().map(|_| ())
    })
    .await;
    ui.unsubscribe(state);

    // Back in front: the sync starts again and tells none of it again.
    // What arrives now is told once, by the sync or, should the sync's first
    // answer of the run take it in silently, by its push, which the
    // homeserver sends for it either way.
    backend.set_background(false);
    until_sync(&mut ui, &alice, "running").await;
    let mut news = Vec::new();
    for body in ["alice, welcome back", "alice, again"] {
        let event = send(&mut bob_ui, &bob, &plain, mention(body, &alice)).await;
        let outcome = push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n, &mut carol_n],
            pushed(&alice_tag, &plain, &event),
        )
        .await;
        assert!(
            matches!(outcome, PushOutcome::Nothing | PushOutcome::Notified),
            "{outcome:?}"
        );
        ui.wait(alice_told, "the notification in front", |r| {
            (r.value["eventId"] == event.as_str()).then_some(())
        })
        .await;
        // Told already: a push again tells nothing.
        assert_eq!(
            push_through(
                &backend,
                &mut ui,
                &mut [&mut alice_n, &mut carol_n],
                pushed(&alice_tag, &plain, &event)
            )
            .await,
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
    let started = std::time::Instant::now();
    let backend = Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mut alice_n = notifier(&mut ui, &alice).await;
    let alice_told = alice_n.told;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut alice_n],
            pushed(&alice_tag, &plain, &wake)
        )
        .await,
        PushOutcome::Notified
    );
    eprintln!(
        "a cold start for a push of one of two accounts took {:?}",
        started.elapsed()
    );
    ui.wait(alice_told, "the notification of a cold start", |r| {
        (r.value["eventId"] == wake.as_str()).then_some(())
    })
    .await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&alice), Empty {})
        .await;
    assert_eq!(ui.replica(session).value["sync"], "idle");

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(bob_ui);
    bob_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bob_dir);
}

/// Two members whose names look the same are told apart by their IDs, each
/// with who the other is, and a notification has the ID after the name; once
/// one of them is called something else, neither needs it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_that_two_members_have_is_told_with_the_id() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("push-same-name");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[2]).await;
    let bob_dir = data_dir("push-same-name-sender");
    let bob_backend = start(&bob_dir).await;
    let mut bob_ui = Ui::connect(&bob_backend);
    let bob = login(&mut bob_ui, &homeserver, &accounts[4]).await;
    let request = json!({ "name": "Loft", "invite": [alice.as_str()] });
    let room = bob_ui
        .request::<p::RoomCreate>(Some(&bob), CreateRoomParams { request })
        .await
        .room_id;
    // The creator's own sync can bring the room after the other one joined.
    joined_in_list(&mut bob_ui, &bob, &room).await;
    join(&mut ui, &alice, &room).await;
    until_sync(&mut ui, &alice, "running").await;
    let members = ui
        .subscribe::<p::Members>(
            Some(&alice),
            RoomParams {
                room_id: room.clone(),
            },
        )
        .await;
    let n = notifier(&mut ui, &alice).await;
    let first = alice.clone().min(bob.clone());

    let called = |user: &str, name: &str| SetStateParams {
        room_id: room.clone(),
        event_type: "m.room.member".to_owned(),
        state_key: user.to_owned(),
        content: json!({ "membership": "join", "displayname": name }),
    };
    ui.request::<p::RoomSetState>(Some(&alice), called(&alice, "Ada Quill"))
        .await;
    // The i is a Cyrillic one, and there is a space nobody sees.
    for (name, same) in [("ada Qu\u{456}ll\u{200b}", true), ("Bram \u{1f43b}", false)] {
        bob_ui
            .request::<p::RoomSetState>(Some(&bob), called(&bob, name))
            .await;
        ui.wait(members, "the two names compared", |r| {
            let told = |user: &str, shown: &str| {
                r.keyed.get(user).is_some_and(|member| {
                    member["displayName"] == shown
                        && member["nameAmbiguous"] == same
                        && member["sameName"].as_str() == same.then_some(first.as_str())
                })
            };
            (told(&alice, "Ada Quill") && told(&bob, name)).then_some(())
        })
        .await;
        let named = mention(&format!("alice, it is {name}"), &alice);
        let named = send(&mut bob_ui, &bob, &room, named).await;
        let shown = match same {
            true => format!("{name} ({bob})"),
            false => name.to_owned(),
        };
        ui.wait(n.told, "the mention with its sender's name", |r| {
            let told = &r.value;
            (told["eventId"] == named.as_str() && told["senderName"] == shown.as_str())
                .then_some(())
        })
        .await;
    }

    drop(ui);
    backend.shutdown().await;
    drop(bob_ui);
    bob_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bob_dir);
}

/// A reply in a thread that names the user is told as a message of the room
/// is, by the sync and by a push, in a plain and an encrypted room, once;
/// one that names nobody is not. The room's marks and Recent Mentions have
/// it, and it goes once the thread is read, not with the room's own messages.
#[tokio::test(flavor = "multi_thread")]
async fn a_mention_in_a_thread_is_told_until_the_thread_is_read() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-thread");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login(&mut ui, &homeserver, &accounts[2]).await;
    let bob_dir = data_dir("push-thread-sender");
    let bob_backend = start(&bob_dir).await;
    let mut bob_ui = Ui::connect(&bob_backend);
    let bob = login(&mut bob_ui, &homeserver, &accounts[4]).await;

    let mut rooms = Vec::new();
    for (name, mut request) in [("Loft", json!({})), ("Cellar", encrypted())] {
        request["name"] = json!(name);
        request["invite"] = json!([alice.as_str()]);
        let room = bob_ui
            .request::<p::RoomCreate>(Some(&bob), CreateRoomParams { request })
            .await
            .room_id;
        join(&mut ui, &alice, &room).await;
        let root = send(&mut bob_ui, &bob, &room, text("which paint?")).await;
        rooms.push((room, root));
    }
    let ours: Vec<&str> = rooms.iter().map(|(room, _)| room.as_str()).collect();
    set_token(&mut ui, &alice, &key).await;
    let tag = kept_tag(&mut ui, &host, &alice).await;
    let mut n = notifier(&mut ui, &alice).await;
    until_sync(&mut ui, &alice, "running").await;
    let listed = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    let thread = |root: &str| Focus::Thread {
        root_id: root.to_owned(),
    };

    let mut mentions = Vec::new();
    for (room, root) in &rooms {
        ui.wait(listed, "the thread's first message", |r| {
            (unread_of(r, room)?.0 >= 1).then_some(())
        })
        .await;
        let quiet = text("white, I think");
        send_in(&mut bob_ui, &bob, room, thread(root), quiet).await;
        let named = mention("alice, the green one", &alice);
        let named = send_in(&mut bob_ui, &bob, room, thread(root), named).await;
        ui.wait(n.told, "the mention in the thread", |r| {
            let told = &r.value;
            (told["eventId"] == named.as_str()
                && told["roomId"] == room.as_str()
                && told["highlight"] == true
                && shows(told, "alice, the green one"))
            .then_some(())
        })
        .await;
        n.ack(&mut ui).await;
        ui.wait(listed, "the mention in the room's marks", |r| {
            (unread_of(r, room)?.2 == 1).then_some(())
        })
        .await;
        let recent = ui
            .request::<p::RoomMentions>(
                Some(&alice),
                p::timeline::MentionsParams {
                    room_id: room.clone(),
                    names: false,
                    from: None,
                    until: None,
                    limit: 50,
                    scan: None,
                },
            )
            .await;
        let recent: Vec<&str> = recent.found.iter().map(|m| m.event_id.as_str()).collect();
        assert_eq!(recent, [named.as_str()]);
        // Its push tells nothing more.
        let push = pushed(&tag, room, &named);
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], push).await,
            PushOutcome::Nothing
        );
        mentions.push(named);
    }
    assert_eq!(told(ui.replica(n.told), &ours), mentions);

    for ((room, root), named) in rooms.iter().zip(&mentions) {
        // The room's own messages read: the thread's mention stays.
        ui.request::<p::RoomMarkRead>(
            Some(&alice),
            MarkRoomReadParams {
                room_id: room.clone(),
                private: false,
                main_only: true,
                keep_marked_unread: false,
            },
        )
        .await;
        ui.pump(std::time::Duration::from_secs(3)).await;
        let gone = |r: &Replica| r.values.iter().any(|v| v["eventId"] == named.as_str());
        assert!(!gone(ui.replica(n.clears)), "taken down unread");
        assert_eq!(unread_of(ui.replica(listed), room).unwrap().2, 1);
        // The thread read: it goes, and the mark with it.
        let open = TimelineParams {
            room_id: room.clone(),
            focus: thread(root),
            show_hidden: false,
        };
        let open = ui.subscribe::<p::Timeline>(Some(&alice), open).await;
        ui.wait(open, "the thread", |r| {
            let found = messages(&r.list);
            found
                .iter()
                .any(|(_, body)| *body == "alice, the green one")
                .then_some(())
        })
        .await;
        ui.request::<p::TimelineMarkRead>(
            Some(&alice),
            MarkReadParams {
                room_id: room.clone(),
                focus: thread(root),
                show_hidden: false,
                private: false,
                up_to: None,
                seen_ago: None,
            },
        )
        .await;
        ui.wait(n.clears, "the read mention taken down", |r| {
            gone(r).then_some(())
        })
        .await;
        ui.wait(listed, "the mark to go", |r| {
            (unread_of(r, room)?.2 == 0).then_some(())
        })
        .await;
        ui.unsubscribe(open);
    }

    // In the background, by its push.
    backend.set_background(true);
    until_sync_state(&mut ui, &alice, "idle").await;
    for (room, root) in &rooms {
        for (content, outcome) in [
            (text("or blue"), PushOutcome::Nothing),
            (mention("alice, or blue?", &alice), PushOutcome::Notified),
        ] {
            let id = send_in(&mut bob_ui, &bob, room, thread(root), content).await;
            let push = pushed(&tag, room, &id);
            assert_eq!(
                push_through(&backend, &mut ui, &mut [&mut n], push.clone()).await,
                outcome
            );
            if outcome == PushOutcome::Notified {
                assert_eq!(
                    push_through(&backend, &mut ui, &mut [&mut n], push).await,
                    PushOutcome::Nothing
                );
                mentions.push(id);
            }
        }
    }
    assert_eq!(told(ui.replica(n.told), &ours), mentions);

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(bob_ui);
    bob_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&bob_dir);
}

pub(super) async fn join(ui: &mut Ui, joiner: &str, room_id: &str) {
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
/// room's level, and told again with what it says once the key arrives,
/// also after the process ended in between; one that, read, does not
/// notify is taken down.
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
    // A reply in its thread, which tells nothing, read or not.
    let aside = send_in(
        &mut first_ui,
        &erin,
        &cellar,
        Focus::Thread {
            root_id: secret.clone(),
        },
        text("which mat?"),
    )
    .await;
    // And a message its sender takes back before the key comes.
    let doomed = send(&mut first_ui, &erin, &cellar, text("the code is 1234")).await;
    // In another room, a message Dave reads on his first device before the
    // key reaches the second.
    let mut request = encrypted();
    request["name"] = json!("Attic");
    request["invite"] = json!([dave.as_str()]);
    let attic = first_ui
        .request::<p::RoomCreate>(Some(&erin), CreateRoomParams { request })
        .await
        .room_id;
    join(&mut first_ui, &dave, &attic).await;
    let read_first = send(&mut first_ui, &erin, &attic, text("read it upstairs")).await;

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
    set_token(&mut ui, &dave, &key).await;
    let dave_tag = kept_tag(&mut ui, &second_host, &dave).await;
    until_sync(&mut ui, &dave, "running").await;
    let mut dave_n = notifier(&mut ui, &dave).await;
    let told_here = dave_n.told;
    second.set_background(true);
    until_sync(&mut ui, &dave, "idle").await;

    assert_eq!(
        push_through(
            &second,
            &mut ui,
            &mut [&mut dave_n],
            pushed(&dave_tag, &cellar, &secret)
        )
        .await,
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
    assert_eq!(
        push_through(
            &second,
            &mut ui,
            &mut [&mut dave_n],
            pushed(&dave_tag, &cellar, &aside)
        )
        .await,
        PushOutcome::Nothing
    );
    assert_eq!(
        push_through(
            &second,
            &mut ui,
            &mut [&mut dave_n],
            pushed(&dave_tag, &cellar, &doomed)
        )
        .await,
        PushOutcome::Notified
    );
    assert_eq!(
        told(ui.replica(told_here), &[cellar.as_str()]),
        [secret.clone(), doomed.clone()]
    );
    assert_eq!(
        push_through(
            &second,
            &mut ui,
            &mut [&mut dave_n],
            pushed(&dave_tag, &attic, &read_first)
        )
        .await,
        PushOutcome::Notified
    );
    // Read on the first device, with a receipt alone.
    first_ui
        .request::<p::RawRequest>(
            Some(&dave),
            RawRequestParams {
                method: "POST".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{}/receipt/m.read/{}",
                    enc(&attic),
                    enc(&read_first)
                ),
                query: None,
                body: Some(json!({})),
            },
        )
        .await;
    first_ui
        .request::<p::RawRequest>(
            Some(&erin),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{}/redact/{}/take-back-{}",
                    enc(&cellar),
                    enc(&doomed),
                    dirac_core::util::random_id()
                ),
                query: None,
                body: Some(json!({})),
            },
        )
        .await;

    // The process ends before the key comes, and starts again for the next
    // push, without a window.
    drop(ui);
    second.shutdown().await;
    let second_host = Arc::new(DirHost::new(&second_dir, "Dirac test"));
    let second = Backend::start_with_background(second_host.clone(), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&second);
    let dave_n = notifier(&mut ui, &dave).await;
    let (told_here, taken_down) = (dave_n.told, dave_n.clears);

    // The key arrives (here by an export from the first device): the
    // message is told again, readable, under the same ID.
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
            && shows(n, "the key is under the mat"))
        .then_some(())
    })
    .await;
    // The message taken back is not told at all, and the one read elsewhere
    // meanwhile neither: both are taken down.
    for (room, gone) in [(&cellar, &doomed), (&attic, &read_first)] {
        ui.wait(taken_down, "the notification taken down", |r| {
            r.values
                .iter()
                .any(|v| v["roomId"] == room.as_str() && v["eventId"] == gone.as_str())
                .then_some(())
        })
        .await;
    }
    assert!(
        !ui.replica(told_here)
            .values
            .iter()
            .any(|v| v["eventId"] == read_first.as_str() && v["type"] == "m.room.message"),
        "a message read elsewhere was told once its key came"
    );
    assert_eq!(
        told(ui.replica(told_here), &[cellar.as_str()]),
        std::slice::from_ref(&secret)
    );

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    second.shutdown().await;
    drop(first_ui);
    first.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// What the homeserver posted to the rig's fake gateway for an event, for
/// this run's push key: the notify body, once it arrived.
async fn captured(capture: &str, room_id: &str, event_id: &str, key: &str) -> Value {
    let url = url::Url::parse_with_params(capture, &[("room_id", room_id), ("event_id", event_id)])
        .expect("the capture URL");
    let deadline = tokio::time::Instant::now() + PATIENCE;
    loop {
        let captures = reqwest::get(url.clone())
            .await
            .expect("the fake gateway answers")
            .text()
            .await
            .expect("the captures");
        let captures: Value = serde_json::from_str(&captures).expect("captures as JSON");
        let ours = captures.as_array().and_then(|all| {
            all.iter()
                .find(|body| {
                    body["notification"]["devices"]
                        .as_array()
                        .is_some_and(|d| d.iter().any(|d| d["pushkey"] == key))
                })
                .cloned()
        });
        if let Some(body) = ours {
            return body;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the homeserver posted nothing to the gateway for {event_id}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    }
}

/// The push the app's push service would hand over for a notify body.
fn push_of(body: &Value, key: &str) -> Push {
    let notification = &body["notification"];
    let device = notification["devices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["pushkey"] == key)
        .unwrap();
    let counts = &notification["counts"];
    Push {
        tag: device["data"]["tag"].as_str().expect("the tag").to_owned(),
        room_id: notification["room_id"].as_str().map(str::to_owned),
        event_id: notification["event_id"].as_str().map(str::to_owned),
        // The spec leaves a zero count out.
        unread: counts
            .is_object()
            .then(|| counts["unread"].as_u64().unwrap_or(0)),
        high_priority: notification["prio"] != "low",
    }
}

/// End to end on the rig: the homeserver posts each event to the pusher's
/// gateway, in `event_id_only` form with the account's tag, and what it
/// posted, handed to the backend, tells the event, in a plain and in an
/// encrypted room.
#[tokio::test(flavor = "multi_thread")]
async fn what_the_homeserver_pushes_is_told() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (Some(gateway), Ok(capture)) = (fake_gateway(), std::env::var("DIRAC_TEST_PUSH_CAPTURE"))
    else {
        eprintln!(
            "skipped: no fake push gateway on this rig (DIRAC_TEST_PUSH_URL, DIRAC_TEST_PUSH_CAPTURE)"
        );
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-gateway");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let judy = login(&mut ui, &homeserver, &accounts[9]).await;
    let sender_dir = data_dir("push-gateway-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;

    // Rooms of two, where the homeserver's default rules push every
    // message; the device's rules tell every message too.
    let porch = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Gate", "invite": [judy.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut ui, &judy, &porch).await;
    let mut request = encrypted();
    request["name"] = json!("Strongroom");
    request["invite"] = json!([judy.as_str()]);
    let vault = sender_ui
        .request::<p::RoomCreate>(Some(&kim), CreateRoomParams { request })
        .await
        .room_id;
    join(&mut ui, &judy, &vault).await;
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.room = p::notifications::MessageLevel::NotifyLoud;
    rules.defaults.encrypted_room = p::notifications::MessageLevel::NotifyLoud;
    ui.request::<p::NotificationsSetRules>(Some(&judy), rules)
        .await;
    ui.request::<p::PushSetToken>(None, token_to(Some(&key), &gateway))
        .await;
    until_push_state(&mut ui, &judy, "set").await;
    let tag = kept_tag(&mut ui, &host, &judy).await;
    until_sync(&mut ui, &judy, "running").await;
    let mut judy_n = notifier(&mut ui, &judy).await;
    let told_here = judy_n.told;
    backend.set_background(true);
    until_sync(&mut ui, &judy, "idle").await;

    for (room, body) in [
        (&porch, "through the gate"),
        (&vault, "through the strongroom"),
    ] {
        let event = send(&mut sender_ui, &kim, room, text(body)).await;
        let posted = captured(&capture, room, &event, &key).await;
        let notification = &posted["notification"];
        // `event_id_only`: nothing of the sender or the content.
        assert!(notification.get("sender").is_none(), "{posted}");
        assert!(notification.get("content").is_none(), "{posted}");
        let push = push_of(&posted, &key);
        assert_eq!(push.tag, tag);
        assert_eq!(push.event_id.as_deref(), Some(event.as_str()));
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut judy_n], push).await,
            PushOutcome::Notified
        );
        ui.wait(told_here, "the pushed notification", |r| {
            (r.value["eventId"] == event.as_str() && shows(&r.value, body)).then_some(())
        })
        .await;
    }

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// Rules where every message of a room notifies.
pub(super) fn every_message() -> p::notifications::UnreadRules {
    let mut rules = p::notifications::UnreadRules::default();
    rules.defaults.room = p::notifications::MessageLevel::NotifyLoud;
    rules.defaults.encrypted_room = p::notifications::MessageLevel::NotifyLoud;
    rules
}

pub(super) async fn until_sync_state(ui: &mut Ui, account: &str, state: &'static str) {
    let session = ui
        .subscribe::<p::SessionStream>(Some(account), Empty {})
        .await;
    ui.wait(session, "the sync's state", |r| {
        (r.value["sync"] == state).then_some(())
    })
    .await;
    ui.unsubscribe(session);
}

/// A push is done with only once a notifier that keeps a record
/// acknowledged what it produced. After a clear, read markers still apply
/// with clock skew. A sync that runs but does not bring the event leaves
/// it to the push.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_is_done_with_only_once_a_notifier_has_it() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    // The room list's sync hangs while `stalled`, as a sync that runs and
    // brings nothing.
    let stalled = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = {
        let stalled = stalled.clone();
        Proxy::start(&homeserver, move |seen| {
            let sliding = seen.method == "POST" && seen.path.ends_with("/sync");
            if sliding
                && seen.body["conn_id"] == "room-list"
                && stalled.load(std::sync::atomic::Ordering::SeqCst)
            {
                Verdict::Hang
            } else if sliding || seen.path.contains("/context/") || seen.path.contains("/event/") {
                Verdict::Edit(Box::new(|status, mut body| {
                    fn skew_messages(value: &mut Value) {
                        match value {
                            Value::Object(object) => {
                                let skew = match object
                                    .get("content")
                                    .and_then(|content| content["body"].as_str())
                                {
                                    Some("read fast" | "new fast") => 300_000,
                                    Some("read slow" | "new slow") => -300_000,
                                    _ => 0,
                                };
                                if let Some(ts) =
                                    object.get_mut("origin_server_ts").filter(|_| skew != 0)
                                {
                                    *ts = json!(ts.as_i64().unwrap() + skew);
                                }
                                object.values_mut().for_each(skew_messages);
                            }
                            Value::Array(events) => events.iter_mut().for_each(skew_messages),
                            _ => {}
                        }
                    }
                    skew_messages(&mut body);
                    (status, body)
                }))
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("push-done");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let gwen = login(&mut ui, &proxy.url, &accounts[8]).await;
    let sender_dir = data_dir("push-done-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let lookout = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Lookout", "invite": [gwen.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut ui, &gwen, &lookout).await;
    ui.request::<p::NotificationsSetRules>(Some(&gwen), every_message())
        .await;
    set_token(&mut ui, &gwen, &key).await;
    let tag = kept_tag(&mut ui, &host, &gwen).await;
    until_sync(&mut ui, &gwen, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &gwen, "idle").await;

    // Only a page listens, which keeps no record: the push is not done.
    let page = ui
        .subscribe::<p::Notifications>(
            Some(&gwen),
            p::notifications::NotificationsParams::default(),
        )
        .await;
    let first = send(&mut sender_ui, &kim, &lookout, text("first word")).await;
    let outcome = backend.push(pushed(&tag, &lookout, &first)).await;
    assert!(
        matches!(&outcome, PushOutcome::Failed(e) if e.code == ErrorCode::Cancelled),
        "{outcome:?}"
    );
    ui.wait(page, "the page's copy", |r| {
        (r.value["eventId"] == first.as_str()).then_some(())
    })
    .await;
    // A notifier that does not acknowledge in time: not done either.
    let mut n = notifier(&mut ui, &gwen).await;
    let outcome = backend
        .push_within(
            pushed(&tag, &lookout, &first),
            std::time::Duration::from_secs(3),
        )
        .await;
    assert!(
        matches!(&outcome, PushOutcome::Failed(e) if e.code == ErrorCode::Timeout),
        "{outcome:?}"
    );
    // Handed over again, the same notification goes out again, and once
    // acknowledged the push is done (`Nothing` when the notifier's
    // acknowledgment of the copy it got came first), and stays so.
    let outcome = push_through(
        &backend,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &lookout, &first),
    )
    .await;
    assert!(
        matches!(outcome, PushOutcome::Notified | PushOutcome::Nothing),
        "{outcome:?}"
    );
    assert!(told(ui.replica(n.told), &[lookout.as_str()]).contains(&first));
    assert_eq!(
        backend.push(pushed(&tag, &lookout, &first)).await,
        PushOutcome::Nothing
    );

    for (read_body, new_body) in [("read fast", "new slow"), ("read slow", "new fast")] {
        let read_event = send(&mut sender_ui, &kim, &lookout, text(read_body)).await;
        // A genuine read on the homeserver, unseen by the room-list sync.
        ui.request::<p::RawRequest>(
            Some(&gwen),
            RawRequestParams {
                method: "POST".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{}/read_markers", enc(&lookout)),
                query: None,
                body: Some(json!({"m.fully_read": read_event, "m.read": read_event})),
            },
        )
        .await;
        let clear = Push {
            tag: tag.clone(),
            room_id: None,
            event_id: None,
            unread: Some(0),
            high_priority: false,
        };
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], clear).await,
            PushOutcome::Cleared
        );
        let read = push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &lookout, &read_event),
        )
        .await;
        // The app comes back, but its sync brings nothing: the push
        // does not leave the new event to it for long.
        stalled.store(true, std::sync::atomic::Ordering::SeqCst);
        backend.set_background(false);
        until_sync_state(&mut ui, &gwen, "running").await;
        let new_event = send(&mut sender_ui, &kim, &lookout, text(new_body)).await;
        let started = std::time::Instant::now();
        let unread = push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &lookout, &new_event),
        )
        .await;
        assert_eq!(
            (read, unread),
            (PushOutcome::Nothing, PushOutcome::Notified),
            "{read_body}, {new_body}: the account's read marker decides"
        );
        assert!(!told(ui.replica(n.told), &[lookout.as_str()]).contains(&read_event));
        eprintln!(
            "a push the stalled sync did not bring took {:?}",
            started.elapsed()
        );
        ui.wait(n.told, "the notification of the unread message", |r| {
            (r.value["eventId"] == new_event.as_str()).then_some(())
        })
        .await;
    }
    stalled.store(false, std::sync::atomic::Ordering::SeqCst);

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// The account's other device reads, with a public receipt alone.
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

/// A message a push told while the app was in the background, and another
/// device read meanwhile, goes as the app comes back: the sync brings the
/// message and its read at once, so the list of rooms never shows it unread,
/// and brings only the newest messages of a room. One that came after the
/// read stays.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_read_elsewhere_in_the_background_goes_as_the_app_comes_back() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-read-back");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let rae = login(&mut ui, &homeserver, &accounts[6]).await;
    let sender_dir = data_dir("push-read-back-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let mut rooms = Vec::new();
    for name in ["Read whole", "Read in part", "Read at the last"] {
        let room = sender_ui
            .request::<p::RoomCreate>(
                Some(&kim),
                CreateRoomParams {
                    request: json!({ "name": name, "invite": [rae.as_str()] }),
                },
            )
            .await
            .room_id;
        join(&mut ui, &rae, &room).await;
        rooms.push(room);
    }
    ui.request::<p::NotificationsSetRules>(Some(&rae), every_message())
        .await;
    set_token(&mut ui, &rae, &key).await;
    let tag = kept_tag(&mut ui, &host, &rae).await;
    let mut n = notifier(&mut ui, &rae).await;
    until_sync(&mut ui, &rae, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &rae, "idle").await;

    let whole = send(&mut sender_ui, &kim, &rooms[0], text("read elsewhere")).await;
    let part = send(&mut sender_ui, &kim, &rooms[1], text("read elsewhere too")).await;
    let after = send(&mut sender_ui, &kim, &rooms[1], text("not read yet")).await;
    let earlier = send(
        &mut sender_ui,
        &kim,
        &rooms[2],
        text("read through the next"),
    )
    .await;
    let last = send(&mut sender_ui, &kim, &rooms[2], text("read at this one")).await;
    for (room, id) in [
        (&rooms[0], &whole),
        (&rooms[1], &part),
        (&rooms[1], &after),
        (&rooms[2], &earlier),
        (&rooms[2], &last),
    ] {
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, room, id)).await,
            PushOutcome::Notified
        );
    }
    read_at(&mut ui, &rae, &rooms[0], &whole).await;
    read_at(&mut ui, &rae, &rooms[1], &part).await;
    read_at(&mut ui, &rae, &rooms[2], &last).await;
    backend.set_background(false);
    for (room, id) in [
        (&rooms[0], &whole),
        (&rooms[1], &part),
        (&rooms[2], &earlier),
        (&rooms[2], &last),
    ] {
        ui.wait(n.clears, "the read message taken down", |r| {
            r.values
                .iter()
                .any(|v| v["eventId"] == id.as_str() && v["roomId"] == room.as_str())
                .then_some(())
        })
        .await;
    }
    pump_for(&mut ui, std::time::Duration::from_secs(3)).await;
    assert!(
        !ui.replica(n.clears)
            .values
            .iter()
            .any(|v| v["eventId"] == after.as_str()),
        "the message still unread was taken down: {:?}",
        ui.replica(n.clears).values
    );
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// What the account has read decides, whatever order pushes, receipts and
/// counts come in: a late push of a message read since on another device,
/// by a receipt alone, at a later message, also one this device does not
/// hold; a retry after a read of the message while a later one is unread,
/// or after its room was muted; and a count of zero that arrives after a
/// newer message was told, which stays.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_is_judged_by_what_was_read_since() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-read");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let rae = login(&mut ui, &homeserver, &accounts[6]).await;
    let sender_dir = data_dir("push-read-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let room = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Reading room", "invite": [rae.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut ui, &rae, &room).await;
    ui.request::<p::NotificationsSetRules>(Some(&rae), every_message())
        .await;
    set_token(&mut ui, &rae, &key).await;
    let tag = kept_tag(&mut ui, &host, &rae).await;
    let mut n = notifier(&mut ui, &rae).await;
    until_sync(&mut ui, &rae, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &rae, "idle").await;
    let clear = || Push {
        tag: tag.clone(),
        room_id: None,
        event_id: None,
        unread: Some(0),
        high_priority: false,
    };
    let times_told = |ui: &Ui, n: &Notifier, id: &str| {
        ui.replica(n.told)
            .values
            .iter()
            .filter(|v| v["eventId"] == id)
            .count()
    };
    let taken_down = |ui: &Ui, n: &Notifier, id: &str| {
        ui.replica(n.clears)
            .values
            .iter()
            .any(|v| v["eventId"] == id && v["roomId"] == room.as_str())
    };

    // Read through a later message, then a count of zero; the pushes of
    // both come after.
    let first = send(&mut sender_ui, &kim, &room, text("first of two")).await;
    let second = send(&mut sender_ui, &kim, &room, text("second of two")).await;
    read_at(&mut ui, &rae, &room, &second).await;
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], clear()).await,
        PushOutcome::Cleared
    );
    for (id, what) in [(&first, "the earlier message"), (&second, "the one read")] {
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, &room, id)).await,
            PushOutcome::Nothing,
            "{what}, read by a receipt alone"
        );
    }
    // Read through a message 120 later: the pushed one is not among the
    // newest the push brings, nor on the first page after it.
    let flooded = send(&mut sender_ui, &kim, &room, text("before the flood")).await;
    let mut last = String::new();
    for i in 0..120 {
        last = send(&mut sender_ui, &kim, &room, text(&format!("flood {i}"))).await;
    }
    read_at(&mut ui, &rae, &room, &last).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &flooded)
        )
        .await,
        PushOutcome::Nothing,
        "a message far before the receipt"
    );
    // Sent after the read: told.
    let after = send(&mut sender_ui, &kim, &room, text("after the read")).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &after)
        )
        .await,
        PushOutcome::Notified
    );
    let told_now = told(ui.replica(n.told), &[room.as_str()]);
    assert_eq!(
        told_now,
        vec![after.clone()],
        "only the message sent after the read"
    );

    // The post fails; the message is read elsewhere while a later one is
    // still unread; the retry tells it no more and takes it down.
    let partly = send(
        &mut sender_ui,
        &kim,
        &room,
        text("read on the other device"),
    )
    .await;
    let outcome = backend
        .push_within(
            pushed(&tag, &room, &partly),
            std::time::Duration::from_secs(3),
        )
        .await;
    assert!(
        matches!(&outcome, PushOutcome::Failed(e) if e.code == ErrorCode::Timeout),
        "{outcome:?}"
    );
    ui.wait(n.told, "the post that fails", |r| {
        (r.value["eventId"] == partly.as_str()).then_some(())
    })
    .await;
    n.skip(&ui);
    send(&mut sender_ui, &kim, &room, text("still unread")).await;
    read_at(&mut ui, &rae, &room, &partly).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &partly)
        )
        .await,
        PushOutcome::Nothing,
        "a retry after a partial read"
    );
    assert_eq!(times_told(&ui, &n, &partly), 1, "told again after the read");
    assert!(
        taken_down(&ui, &n, &partly),
        "the read message was not taken down"
    );

    // The same after the room was muted.
    let muted = send(&mut sender_ui, &kim, &room, text("muted later")).await;
    let outcome = backend
        .push_within(
            pushed(&tag, &room, &muted),
            std::time::Duration::from_secs(3),
        )
        .await;
    assert!(
        matches!(&outcome, PushOutcome::Failed(e) if e.code == ErrorCode::Timeout),
        "{outcome:?}"
    );
    ui.wait(n.told, "the post that fails", |r| {
        (r.value["eventId"] == muted.as_str()).then_some(())
    })
    .await;
    n.skip(&ui);
    // Muted as the app mutes: on the homeserver and in the device's rules.
    ui.request::<p::NotificationsMuteRoom>(
        Some(&rae),
        p::notifications::MuteRoomParams {
            room_id: room.clone(),
            muted: true,
        },
    )
    .await;
    let mut muting = every_message();
    muting.rooms.push(p::notifications::RoomUnreadRule {
        room_id: room.clone(),
        level: None,
        special: None,
        suppress_at_room: false,
        muted: true,
    });
    ui.request::<p::NotificationsSetRules>(Some(&rae), muting)
        .await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &muted)
        )
        .await,
        PushOutcome::Nothing,
        "a retry after a mute"
    );
    assert_eq!(times_told(&ui, &n, &muted), 1, "told again after the mute");
    assert!(
        taken_down(&ui, &n, &muted),
        "the muted message was not taken down"
    );
    ui.request::<p::NotificationsMuteRoom>(
        Some(&rae),
        p::notifications::MuteRoomParams {
            room_id: room.clone(),
            muted: false,
        },
    )
    .await;
    ui.request::<p::NotificationsSetRules>(Some(&rae), every_message())
        .await;

    // Muted in another app, on the homeserver alone: the device's rules
    // still say every message notifies, but a push tells nothing.
    let mute_path = format!(
        "/_matrix/client/v3/pushrules/global/override/{}",
        enc(&room)
    );
    ui.request::<p::RawRequest>(
        Some(&rae),
        RawRequestParams {
            method: "PUT".to_owned(),
            path: mute_path.clone(),
            query: None,
            body: Some(json!({
                "actions": [],
                "conditions": [{ "kind": "event_match", "key": "room_id", "pattern": room }],
            })),
        },
    )
    .await;
    let muted_elsewhere = send(&mut sender_ui, &kim, &room, text("muted elsewhere")).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &muted_elsewhere)
        )
        .await,
        PushOutcome::Nothing,
        "a room muted in another app"
    );
    assert_eq!(times_told(&ui, &n, &muted_elsewhere), 0);
    ui.request::<p::RawRequest>(
        Some(&rae),
        RawRequestParams {
            method: "DELETE".to_owned(),
            path: mute_path,
            query: None,
            body: None,
        },
    )
    .await;

    // The app runs: a message is told and read elsewhere, a newer one is
    // told, and only then does the count of zero of the first read come.
    backend.set_background(false);
    until_sync_state(&mut ui, &rae, "running").await;
    let read_live = send(&mut sender_ui, &kim, &room, text("read before the count")).await;
    ui.wait(n.told, "the live notification", |r| {
        (r.value["eventId"] == read_live.as_str()).then_some(())
    })
    .await;
    n.ack(&mut ui).await;
    let read_live_seq = ui
        .replica(n.told)
        .values
        .iter()
        .rev()
        .find(|v| v["eventId"] == read_live.as_str())
        .and_then(|v| v["seq"].as_u64())
        .expect("the notification is numbered");
    read_at(&mut ui, &rae, &room, &read_live).await;
    // The room, read, says it read every notification up to that one.
    let rooms = ui.subscribe::<p::Rooms>(Some(&rae), Empty {}).await;
    ui.wait(rooms, "the room read, with what it read", |r| {
        let unread = &r.keyed.get(room.as_str())?["unread"];
        (unread["messages"] == 0 && unread["told"].as_u64() >= Some(read_live_seq)).then_some(())
    })
    .await;
    ui.unsubscribe(rooms);
    let newer = send(&mut sender_ui, &kim, &room, text("newer than the count")).await;
    ui.wait(n.told, "the newer notification", |r| {
        (r.value["eventId"] == newer.as_str()).then_some(())
    })
    .await;
    n.ack(&mut ui).await;
    let before = ui.replica(n.clears).values.len();
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], clear()).await,
        PushOutcome::Cleared
    );
    let clears: Vec<Value> = ui.replica(n.clears).values[before..].to_vec();
    eprintln!("clears: {clears:?}");
    assert!(
        clears
            .iter()
            .all(|v| !v["roomId"].is_string() || v["eventId"] != newer.as_str()),
        "the newer message was taken down"
    );
    let whole: Vec<&Value> = clears.iter().filter(|v| v["roomId"].is_null()).collect();
    assert_eq!(whole.len(), 1, "{clears:?}");
    assert_eq!(whole[0]["unreadRooms"], json!([room]), "its room stays");
    assert!(
        taken_down(&ui, &n, &read_live),
        "the message read was not taken out"
    );

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// A push of a count holds up no message, however long the homeserver takes
/// to say what was read: neither a count of zero nor one that changed. The
/// clear that ends after the message leaves it.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_of_a_count_that_hangs_holds_up_no_message() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    // While armed, the connection asked first (the count's) gets no answer.
    #[derive(Default)]
    struct Held {
        armed: bool,
        connection: Option<Value>,
    }
    let held = Arc::new(std::sync::Mutex::new(Held::default()));
    let proxy = {
        let held = held.clone();
        Proxy::start(&homeserver, move |seen| {
            let mut held = held.lock().unwrap();
            if seen.method != "POST" || !seen.path.ends_with("/sync") || !held.armed {
                return Verdict::Forward;
            }
            let asked = seen.body["conn_id"].clone();
            if *held.connection.get_or_insert_with(|| asked.clone()) == asked {
                Verdict::Hang
            } else {
                Verdict::Forward
            }
        })
        .await
    };
    let dir = data_dir("push-count-hangs");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let gwen = login(&mut ui, &proxy.url, &accounts[8]).await;
    let sender_dir = data_dir("push-count-hangs-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let room = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Landing", "invite": [gwen.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut ui, &gwen, &room).await;
    ui.request::<p::NotificationsSetRules>(Some(&gwen), every_message())
        .await;
    set_token(&mut ui, &gwen, &key).await;
    let tag = kept_tag(&mut ui, &host, &gwen).await;
    let mut n = notifier(&mut ui, &gwen).await;
    until_sync(&mut ui, &gwen, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &gwen, "idle").await;

    // Something shows, which a count makes the device ask about.
    let first = send(&mut sender_ui, &kim, &room, text("told before")).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &first)
        )
        .await,
        PushOutcome::Notified
    );
    let counted = |unread| Push {
        tag: tag.clone(),
        room_id: None,
        event_id: None,
        unread: Some(unread),
        high_priority: false,
    };
    for unread in [0, 2] {
        // Written before the count comes: the count gives up after its own
        // time limit, and the message must be told within it to show that it
        // did not wait for the count, however long the sending took.
        let body = format!("behind a count of {unread}");
        let id = send(&mut sender_ui, &kim, &room, text(&body)).await;
        *held.lock().unwrap() = Held {
            armed: true,
            connection: None,
        };
        let count = {
            let (backend, push) = (backend.clone(), counted(unread));
            tokio::spawn(async move { backend.push(push).await })
        };
        let asked = std::time::Instant::now();
        while held.lock().unwrap().connection.is_none() {
            assert!(asked.elapsed() < std::time::Duration::from_secs(10));
            ui.pump(std::time::Duration::from_millis(20)).await;
        }
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, &room, &id)).await,
            PushOutcome::Notified
        );
        assert!(
            !count.is_finished(),
            "the message waited for a count of {unread}"
        );
        eprintln!("behind a count of {unread}: {:?}", asked.elapsed());
        *held.lock().unwrap() = Held::default();
        let before = std::time::Instant::now();
        while !count.is_finished() {
            assert!(before.elapsed() < std::time::Duration::from_secs(60));
            ui.pump(std::time::Duration::from_millis(50)).await;
            n.ack(&mut ui).await;
        }
        eprintln!("the count came to {:?}", count.await.unwrap());
        // Whatever it came to, what is unread stays.
        for clear in ui.replica(n.clears).values.iter().filter(|v| v.is_object()) {
            assert!(clear["eventId"].is_null(), "{clear}");
            assert!(clear["roomId"].is_null(), "{clear}");
            assert_eq!(clear["unreadRooms"], json!([room]), "{clear}");
            assert!(clear["through"].is_u64(), "{clear}");
        }
    }
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// A count of zero that comes late, after the process ended and started
/// again: what the earlier run told and is still unread stays, what is
/// read goes.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_clear_after_a_restart_keeps_what_an_earlier_run_told() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-late-clear");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let ola = login(&mut ui, &homeserver, &accounts[5]).await;
    let sender_dir = data_dir("push-late-clear-sender");
    let sender_backend = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender_backend);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let room = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Porch", "invite": [ola.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut ui, &ola, &room).await;
    ui.request::<p::NotificationsSetRules>(Some(&ola), every_message())
        .await;
    set_token(&mut ui, &ola, &key).await;
    let tag = kept_tag(&mut ui, &host, &ola).await;
    let mut n = notifier(&mut ui, &ola).await;
    until_sync(&mut ui, &ola, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &ola, "idle").await;

    let read = send(&mut sender_ui, &kim, &room, text("read before the count")).await;
    let unread = send(&mut sender_ui, &kim, &room, text("still unread")).await;
    for id in [&read, &unread] {
        assert_eq!(
            push_through(&backend, &mut ui, &mut [&mut n], pushed(&tag, &room, id)).await,
            PushOutcome::Notified
        );
    }
    // Read on another device up to the first only.
    ui.request::<p::RawRequest>(
        Some(&ola),
        RawRequestParams {
            method: "POST".to_owned(),
            path: format!(
                "/_matrix/client/v3/rooms/{}/receipt/m.read/{}",
                enc(&room),
                enc(&read)
            ),
            query: None,
            body: Some(json!({})),
        },
    )
    .await;
    ui.pump(std::time::Duration::from_secs(1)).await;

    // The process ends; the next starts for the late count.
    drop(ui);
    backend.shutdown().await;
    let backend = Backend::start_with_background(host.clone(), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mut n = notifier(&mut ui, &ola).await;
    let clear = Push {
        tag: tag.clone(),
        room_id: None,
        event_id: None,
        unread: Some(0),
        high_priority: false,
    };
    assert_eq!(
        push_through(&backend, &mut ui, &mut [&mut n], clear).await,
        PushOutcome::Cleared
    );
    let clears = ui.replica(n.clears).values.clone();
    eprintln!("clears: {clears:?}");
    let whole: Vec<&Value> = clears
        .iter()
        .filter(|v| v.is_object() && v["roomId"].is_null())
        .collect();
    assert_eq!(whole.len(), 1, "{clears:?}");
    assert_eq!(whole[0]["unreadRooms"], json!([room]), "its room stays");
    assert!(
        clears
            .iter()
            .any(|v| v["roomId"] == room.as_str() && v["eventId"] == read.as_str()),
        "the message read was not taken out"
    );
    assert!(
        !clears.iter().any(|v| v["eventId"] == unread.as_str()),
        "the unread message was taken down"
    );

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// A room joined on another device, with many messages since, which this
/// device's store does not know: its push is told all the same.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_of_a_room_joined_elsewhere_is_told() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-elsewhere");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let hana = login(&mut ui, &homeserver, &accounts[10]).await;
    ui.request::<p::NotificationsSetRules>(Some(&hana), every_message())
        .await;
    set_token(&mut ui, &hana, &key).await;
    let tag = kept_tag(&mut ui, &host, &hana).await;
    let mut n = notifier(&mut ui, &hana).await;
    until_sync(&mut ui, &hana, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &hana, "idle").await;

    // Hana's other device joins a room this one never heard of.
    let other_dir = data_dir("push-elsewhere-other");
    let other = start(&other_dir).await;
    let mut other_ui = Ui::connect(&other);
    login(&mut other_ui, &homeserver, &accounts[10]).await;
    let kim = login(&mut other_ui, &homeserver, &accounts[4]).await;
    let annex = other_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Annex", "invite": [hana.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut other_ui, &hana, &annex).await;
    let opened = send(&mut other_ui, &kim, &annex, text("the annex is open")).await;
    for i in 0..20 {
        send(&mut other_ui, &kim, &annex, text(&format!("filler {i}"))).await;
    }

    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &annex, &opened)
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(
        n.told,
        "the notification of the room joined elsewhere",
        |r| {
            (r.value["eventId"] == opened.as_str() && shows(&r.value, "the annex is open"))
                .then_some(())
        },
    )
    .await;

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(other_ui);
    other.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other_dir);
}

/// A rotation whose deletion fails leaves the old pusher journaled, and a
/// later clear deletes it; a pusher request that hangs holds up neither a
/// clear nor a sign-out.
#[tokio::test(flavor = "multi_thread")]
async fn pushers_left_behind_are_deleted_and_never_hold_up_a_sign_out() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let first_key = format!("{run}-first");
    let second_key = format!("{run}-second");
    let third_key = format!("{run}-third");
    let refuse_deletes = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let hang_sets = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = {
        let (refuse_deletes, hang_sets) = (refuse_deletes.clone(), hang_sets.clone());
        Proxy::start(&homeserver, move |seen| {
            use std::sync::atomic::Ordering::SeqCst;
            if !seen.path.ends_with("/pushers/set") {
                return Verdict::Forward;
            }
            if hang_sets.load(SeqCst) {
                return Verdict::Hang;
            }
            if seen.body["kind"].is_null() && refuse_deletes.load(SeqCst) {
                return Verdict::Answer(
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "down for the test" }),
                );
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("push-journal");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let ivy = login(&mut ui, &proxy.url, &accounts[1]).await;
    let Some(gw) = set_token(&mut ui, &ivy, &first_key).await else {
        ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
            .await;
        drop(ui);
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
        return;
    };
    until_pushers(&mut ui, &ivy, &run, "the first pusher", |l| {
        l.len() == 1 && l[0]["pushkey"] == first_key.as_str()
    })
    .await;

    // A new token, while the homeserver fails every deletion: the new pusher
    // is set, the old one stays for now.
    refuse_deletes.store(true, std::sync::atomic::Ordering::SeqCst);
    ui.request::<p::PushSetToken>(None, token_to(Some(&second_key), &gw))
        .await;
    until_pushers(&mut ui, &ivy, &run, "both pushers", |l| l.len() == 2).await;
    // Deletions work again; the token is cleared: neither is left.
    refuse_deletes.store(false, std::sync::atomic::Ordering::SeqCst);
    ui.request::<p::PushSetToken>(None, token_to(None, &gw))
        .await;
    until_pushers(&mut ui, &ivy, &run, "no pusher left", <[Value]>::is_empty).await;

    // Setting a pusher hangs: the sign-out does not wait for it.
    hang_sets.store(true, std::sync::atomic::Ordering::SeqCst);
    ui.request::<p::PushSetToken>(None, token_to(Some(&third_key), &gw))
        .await;
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let started = std::time::Instant::now();
    ui.request::<p::AuthLogout>(Some(&ivy), Empty {}).await;
    let took = started.elapsed();
    eprintln!("the sign-out took {took:?} with a pusher request hanging");
    assert!(
        took < std::time::Duration::from_secs(12),
        "the sign-out waited {took:?} for the pusher"
    );
    hang_sets.store(false, std::sync::atomic::Ordering::SeqCst);

    ui.request::<p::PushSetToken>(None, token_to(None, &gw))
        .await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A push that starts the process answers within its budget, with one
/// account and with three.
#[tokio::test(flavor = "multi_thread")]
async fn a_cold_start_answers_a_push_within_its_budget() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    for count in [1usize, 3] {
        let run = format!("dirac-test-{}", dirac_core::util::random_id());
        let key = format!("{run}-key");
        let dir = data_dir("push-cold");
        let (backend, host) = start_with_host(&dir).await;
        let mut ui = Ui::connect(&backend);
        // The account pushed for comes last.
        let mut signed_in = Vec::new();
        for account in [&accounts[0], &accounts[1], &accounts[3]][3 - count..].iter() {
            signed_in.push(login(&mut ui, &homeserver, account).await);
        }
        let me = signed_in.last().unwrap().clone();
        ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
            .await;
        set_token(&mut ui, &me, &key).await;
        let tag = kept_tag(&mut ui, &host, &me).await;
        let sender_dir = data_dir("push-cold-sender");
        let sender = start(&sender_dir).await;
        let mut sender_ui = Ui::connect(&sender);
        let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
        let room = sender_ui
            .request::<p::RoomCreate>(
                Some(&kim),
                CreateRoomParams {
                    request: json!({ "name": "Cold", "invite": [me.as_str()] }),
                },
            )
            .await
            .room_id;
        join(&mut ui, &me, &room).await;
        drop(ui);
        backend.shutdown().await;
        let event = send(&mut sender_ui, &kim, &room, text("are you awake?")).await;

        let started = std::time::Instant::now();
        let backend =
            Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
                .await
                .expect("backend starts");
        let mut ui = Ui::connect(&backend);
        let mut n = notifier(&mut ui, &me).await;
        let outcome = push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &event),
        )
        .await;
        let took = started.elapsed();
        eprintln!("a cold start with {count} account(s) answered a push in {took:?}");
        assert_eq!(outcome, PushOutcome::Notified);
        assert!(took < dirac_core::push::PUSH_BUDGET, "{took:?}");
        // Only the account the push named was restored; the others wait
        // until the app comes to the front.
        let listed = ui.subscribe::<p::Accounts>(None, Empty {}).await;
        let ready = |r: &Replica| r.keyed.values().filter(|a| a["phase"] == "ready").count();
        assert_eq!(
            ready(ui.replica(listed)),
            1,
            "accounts no push named were restored: {:#?}",
            ui.replica(listed).keyed
        );
        backend.set_background(false);
        let deadline = std::time::Instant::now() + PATIENCE;
        while ready(ui.replica(listed)) < count {
            let phases: Vec<String> = ui
                .replica(listed)
                .keyed
                .values()
                .map(|a| format!("{} {} {}", a["account"], a["phase"], a["attention"]))
                .collect();
            assert!(
                std::time::Instant::now() < deadline,
                "not every account restored once in front: {phases:#?}"
            );
            ui.pump(std::time::Duration::from_millis(100)).await;
        }
        ui.unsubscribe(listed);

        ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
            .await;
        drop(ui);
        backend.shutdown().await;
        drop(sender_ui);
        sender.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&sender_dir);
    }
}

/// Hands a catch-up over as the app's push queue does once it collapsed an
/// account's oldest alerts, while the notifiers acknowledge.
async fn catch_up_through(
    backend: &Backend,
    ui: &mut Ui,
    notifiers: &mut [&mut Notifier],
    tag: &str,
    rooms: CatchUpRooms,
) -> PushOutcome {
    let backend = backend.clone();
    let tag = tag.to_owned();
    let task = tokio::spawn(async move {
        backend
            .catch_up_within(tag, rooms, dirac_core::push::PUSH_BUDGET)
            .await
    });
    loop {
        if task.is_finished() {
            return task.await.unwrap();
        }
        ui.pump(std::time::Duration::from_millis(50)).await;
        for notifier in notifiers.iter_mut() {
            notifier.ack(ui).await;
        }
    }
}

/// Alerts the phone's queue collapsed are not lost: a catch-up announces
/// what is still unread in their rooms by this device's rules, also in a
/// room this device never heard of, owes nothing a second time, and owes
/// nothing for a room the account is not in.
#[tokio::test(flavor = "multi_thread")]
async fn a_catch_up_announces_what_is_still_unread() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-catch-up");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let hana = login(&mut ui, &homeserver, &accounts[11]).await;
    ui.request::<p::NotificationsSetRules>(Some(&hana), every_message())
        .await;
    set_token(&mut ui, &hana, &key).await;
    let tag = kept_tag(&mut ui, &host, &hana).await;
    let mut n = notifier(&mut ui, &hana).await;
    until_sync(&mut ui, &hana, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &hana, "idle").await;

    // While the phone could not fetch anything, messages came in a room
    // its other device joined.
    let other_dir = data_dir("push-catch-up-other");
    let other = start(&other_dir).await;
    let mut other_ui = Ui::connect(&other);
    login(&mut other_ui, &homeserver, &accounts[11]).await;
    let kim = login(&mut other_ui, &homeserver, &accounts[5]).await;
    let backlog = other_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Backlog", "invite": [hana.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut other_ui, &hana, &backlog).await;
    let mut sent = Vec::new();
    for i in 0..3 {
        sent.push(
            send(
                &mut other_ui,
                &kim,
                &backlog,
                text(&format!("collapsed {i}")),
            )
            .await,
        );
    }
    let elsewhere = other_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Elsewhere" }),
            },
        )
        .await
        .room_id;

    let rooms = CatchUpRooms::Named(vec![(backlog.clone(), 3)]);
    assert_eq!(
        catch_up_through(&backend, &mut ui, &mut [&mut n], &tag, rooms.clone()).await,
        PushOutcome::Notified
    );
    for (i, id) in sent.iter().enumerate() {
        let body = format!("collapsed {i}");
        ui.wait(n.told, "a collapsed alert, announced", |r| {
            r.values
                .iter()
                .any(|v| v["eventId"] == id.as_str() && shows(v, &body))
                .then_some(())
        })
        .await;
    }
    // Shown already: nothing more is owed.
    assert_eq!(
        catch_up_through(&backend, &mut ui, &mut [&mut n], &tag, rooms).await,
        PushOutcome::Nothing
    );
    // A message followed by reactions: they do not hide it from a catch-up
    // that asks for one message.
    let under = send(&mut other_ui, &kim, &backlog, text("under two reactions")).await;
    for (i, key) in ["👍", "🎉"].into_iter().enumerate() {
        other_ui
            .request::<p::RawRequest>(
                Some(&kim),
                RawRequestParams {
                    method: "PUT".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{}/send/m.reaction/test-raw-{run}-react-{i}",
                        backlog.replace('!', "%21").replace(':', "%3A")
                    ),
                    query: None,
                    body: Some(json!({ "m.relates_to": {
                        "rel_type": "m.annotation", "event_id": under, "key": key,
                    } })),
                },
            )
            .await;
    }
    assert_eq!(
        catch_up_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            &tag,
            CatchUpRooms::Named(vec![(backlog.clone(), 1)])
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(n.told, "the message under the reactions, announced", |r| {
        r.values
            .iter()
            .any(|v| v["eventId"] == under.as_str() && shows(v, "under two reactions"))
            .then_some(())
    })
    .await;
    // Mentions only: a newer message that is not one does not take the
    // place of the one collapsed mention.
    let mut mentions_only = p::notifications::UnreadRules::default();
    mentions_only.defaults.room = p::notifications::MessageLevel::ShowUnread;
    ui.request::<p::NotificationsSetRules>(Some(&hana), mentions_only)
        .await;
    let named = send(
        &mut other_ui,
        &kim,
        &backlog,
        mention("hana, only this one counts", &hana),
    )
    .await;
    send(
        &mut other_ui,
        &kim,
        &backlog,
        text("after it, nothing for hana"),
    )
    .await;
    assert_eq!(
        catch_up_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            &tag,
            CatchUpRooms::Named(vec![(backlog.clone(), 1)])
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(n.told, "the collapsed mention, announced", |r| {
        r.values
            .iter()
            .any(|v| v["eventId"] == named.as_str())
            .then_some(())
    })
    .await;
    // Not a room of the account: nothing is owed, nothing holds it.
    assert_eq!(
        catch_up_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            &tag,
            CatchUpRooms::Named(vec![(elsewhere.clone(), 1)])
        )
        .await,
        PushOutcome::Nothing
    );

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(other_ui);
    other.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&other_dir);
}

/// A message in an encrypted room, sent while the app was not running, is
/// told decrypted by a push that starts the backend without a window: the
/// room key comes with the push's own encryption sync.
#[tokio::test(flavor = "multi_thread")]
async fn a_cold_start_decrypts_a_pushed_message() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-cold-sealed");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[3]).await;
    set_token(&mut ui, &me, &key).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let sender_dir = data_dir("push-cold-sealed-sender");
    let sender = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let mut request = encrypted();
    request["name"] = json!("Cellar");
    request["invite"] = json!([me.as_str()]);
    let room = sender_ui
        .request::<p::RoomCreate>(Some(&kim), CreateRoomParams { request })
        .await
        .room_id;
    join(&mut ui, &me, &room).await;
    ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
        .await;
    drop(ui);
    backend.shutdown().await;
    let event = send(
        &mut sender_ui,
        &kim,
        &room,
        text("the cellar key is under the mat"),
    )
    .await;

    let backend = Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mut n = notifier(&mut ui, &me).await;
    let told = n.told;
    let outcome = push_through(
        &backend,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &room, &event),
    )
    .await;
    assert_eq!(outcome, PushOutcome::Notified);
    ui.wait(told, "the message, decrypted", |r| {
        let n = &r.value;
        eprintln!(
            "told: type {} shows {}",
            n["type"],
            shows(n, "the cellar key is under the mat")
        );
        (n["eventId"] == event.as_str() && shows(n, "the cellar key is under the mat"))
            .then_some(())
    })
    .await;

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// The same, from another client (plain matrix-sdk) whose device its owner
/// signed: told decrypted, with nothing to warn about.
#[tokio::test(flavor = "multi_thread")]
async fn a_cold_start_decrypts_a_message_from_another_client() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-cold-other");
    let (backend, host) = start_with_host(&dir).await;
    // The other client and its identity first, as a contact's exist.
    assert!(
        accounts.len() >= SENDER_ACCOUNTS.end,
        "this test needs a sender of its own"
    );
    let sender = &accounts[SENDER_ACCOUNTS.start];
    let other = super::sdk_client(&homeserver, sender).await;
    // A first identity is taken without the password on the test
    // homeservers; a later one asks for it.
    if other
        .encryption()
        .reset_cross_signing()
        .await
        .expect("the identity is made")
        .is_some()
    {
        super::reset_identity_on(&other, &sender.password).await;
    }
    super::send_outgoing(&other).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[3]).await;
    set_token(&mut ui, &me, &key).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let created = {
        use matrix_sdk::ruma::{
            OwnedUserId,
            api::client::room::{
                Visibility,
                create_room::v3::{Request, RoomPreset},
            },
            serde::Raw,
        };
        let mut request = Request::new();
        request.preset = Some(RoomPreset::TrustedPrivateChat);
        request.visibility = Visibility::Private;
        request.is_direct = true;
        request.invite = vec![OwnedUserId::try_from(me.as_str()).expect("a user ID")];
        request.initial_state = vec![
            Raw::from_json_string(
                json!({ "type": "m.room.encryption", "state_key": "",
                    "content": { "algorithm": "m.megolm.v1.aes-sha2" } })
                .to_string(),
            )
            .expect("a state event"),
        ];
        other.create_room(request).await.expect("the room")
    };
    let room = created.room_id().to_string();
    join(&mut ui, &me, &room).await;
    ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
        .await;
    drop(ui);
    backend.shutdown().await;
    other
        .sync_once(matrix_sdk::config::SyncSettings::default().timeout(std::time::Duration::ZERO))
        .await
        .expect("a sync");
    let event = other
        .get_room(created.room_id())
        .expect("the room")
        .send(
            matrix_sdk::ruma::events::room::message::RoomMessageEventContent::text_plain(
                "the shed is open",
            ),
        )
        .await
        .expect("sent")
        .response
        .event_id
        .to_string();

    let backend = Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mut n = notifier(&mut ui, &me).await;
    let told = n.told;
    let outcome = push_through(
        &backend,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &room, &event),
    )
    .await;
    assert_eq!(outcome, PushOutcome::Notified);
    ui.wait(told, "the message, decrypted, without a warning", |r| {
        let n = &r.value;
        eprintln!(
            "told: type {} shield {} shows {}",
            n["type"],
            n["shield"],
            shows(n, "the shed is open")
        );
        (n["eventId"] == event.as_str() && n["shield"].is_null() && shows(n, "the shed is open"))
            .then_some(())
    })
    .await;

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A message whose key is late is told unread, and the push after which the
/// key is here is handled only once the message was told again with its text
/// and a notifier took it: the process may end right after a push. The key
/// comes with a later message's push, also where that message itself needs no
/// key; and the process was started anew in between.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_is_handled_once_the_messages_its_key_reads_have_their_text() {
    use matrix_sdk::ruma::{
        OwnedUserId,
        api::client::room::create_room::v3::{Request, RoomPreset},
        events::room::message::RoomMessageEventContent,
        serde::Raw,
    };
    use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let key = format!("dirac-test-{}-key", dirac_core::util::random_id());
    let dir = data_dir("push-key-late");
    let (backend, host) = start_with_host(&dir).await;
    // The contact's homeserver holds its room keys back while told to.
    let holding = Arc::new(AtomicBool::new(false));
    type HeldKey = (String, Value, String);
    let held: Arc<std::sync::Mutex<Vec<HeldKey>>> = Default::default();
    let proxy = {
        let (holding, held) = (holding.clone(), held.clone());
        Proxy::start(&homeserver, move |seen| {
            if holding.load(SeqCst) && seen.path.contains("/sendToDevice/") {
                held.lock().unwrap().push((
                    seen.path.to_owned(),
                    seen.body.clone(),
                    seen.token.unwrap_or_default().to_owned(),
                ));
                return Verdict::Answer(200, json!({}));
            }
            Verdict::Forward
        })
        .await
    };
    assert!(
        accounts.len() >= SENDER_ACCOUNTS.end,
        "this test needs a sender of its own"
    );
    let sender = &accounts[SENDER_ACCOUNTS.start + 1];
    let other = super::sdk_client(&proxy.url, sender).await;
    if other
        .encryption()
        .reset_cross_signing()
        .await
        .expect("the identity is made")
        .is_some()
    {
        super::reset_identity_on(&other, &sender.password).await;
    }
    super::send_outgoing(&other).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[12]).await;
    set_token(&mut ui, &me, &key).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let mut rooms = Vec::new();
    for encrypted in [true, false] {
        let mut request = Request::new();
        request.preset = Some(RoomPreset::TrustedPrivateChat);
        request.is_direct = true;
        request.invite = vec![OwnedUserId::try_from(me.as_str()).expect("a user ID")];
        if encrypted {
            request.initial_state = vec![
                Raw::from_json_string(
                    json!({ "type": "m.room.encryption", "state_key": "",
                        "content": { "algorithm": "m.megolm.v1.aes-sha2" } })
                    .to_string(),
                )
                .expect("a state event"),
            ];
        }
        let room = other.create_room(request).await.expect("the room");
        join(&mut ui, &me, room.room_id().as_str()).await;
        rooms.push(room.room_id().to_owned());
    }
    ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
        .await;
    drop(ui);
    backend.shutdown().await;
    super::send_outgoing(&other).await;

    let send = |room: &matrix_sdk::ruma::OwnedRoomId, body: &'static str| {
        let room = other.get_room(room).expect("the room");
        async move {
            room.send(RoomMessageEventContent::text_plain(body))
                .await
                .expect("sent")
                .response
                .event_id
                .to_string()
        }
    };
    let release = || async {
        holding.store(false, SeqCst);
        let keys = std::mem::take(&mut *held.lock().unwrap());
        assert!(!keys.is_empty(), "a room key was held back");
        for (path, body, token) in keys {
            let sent = matrix_sdk::reqwest::Client::new()
                .put(format!("{homeserver}{path}"))
                .bearer_auth(token)
                .header("content-type", "application/json")
                .body(body.to_string())
                .send()
                .await
                .expect("the key is sent");
            assert!(sent.status().is_success(), "{}", sent.status());
        }
    };
    // What the notifier took by the time the push was handled, nothing after.
    let acknowledged = |ui: &Ui, n: &Notifier, id: &str, body: &str| {
        ui.replica(n.told).values[..n.acked]
            .iter()
            .any(|v| v["eventId"] == id && v["content"]["body"] == body)
    };

    // The key comes with the push of a message in the same session; then
    // with one of a room in clear, which asks for no key of its own.
    for (round, with) in [(0, &rooms[0]), (1, &rooms[1])] {
        if round == 1 {
            // A session of its own, whose key goes out anew.
            other
                .get_room(&rooms[0])
                .expect("the room")
                .discard_room_key()
                .await
                .expect("a new session next");
        }
        holding.store(true, SeqCst);
        let late = send(&rooms[0], "the key comes later").await;
        let backend =
            Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
                .await
                .expect("backend starts");
        let mut ui = Ui::connect(&backend);
        let mut n = notifier(&mut ui, &me).await;
        let outcome = push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, rooms[0].as_str(), &late),
        )
        .await;
        assert_eq!(outcome, PushOutcome::Notified);
        assert!(
            ui.replica(n.told)
                .values
                .iter()
                .any(|v| v["eventId"] == late.as_str() && v["type"] == "m.room.encrypted"),
            "told unread"
        );
        assert!(!acknowledged(&ui, &n, &late, "the key comes later"));
        drop(ui);
        backend.shutdown().await;

        release().await;
        let next = send(with, "here it is").await;
        let backend =
            Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
                .await
                .expect("backend starts");
        let mut ui = Ui::connect(&backend);
        let mut n = notifier(&mut ui, &me).await;
        let outcome = push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, with.as_str(), &next),
        )
        .await;
        assert_eq!(outcome, PushOutcome::Notified);
        assert!(acknowledged(&ui, &n, &next, "here it is"));
        assert!(
            acknowledged(&ui, &n, &late, "the key comes later"),
            "round {round}: the push was handled before the earlier message had its text"
        );
        drop(ui);
        backend.shutdown().await;
    }

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A message whose room key reached this device earlier in the same run
/// (here with the push of an earlier message): the notification sync
/// decrypts it itself, and it is still told with its text and no warning,
/// not as one sent in clear into an encrypted room.
#[tokio::test(flavor = "multi_thread")]
async fn a_pushed_message_whose_key_came_earlier_in_the_run_keeps_its_text() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-key-earlier");
    let (backend, host) = start_with_host(&dir).await;
    // The other client and its identity first, as a contact's exist.
    assert!(
        accounts.len() >= SENDER_ACCOUNTS.end,
        "this test needs a sender of its own"
    );
    let sender = &accounts[SENDER_ACCOUNTS.start + 2];
    let other = super::sdk_client(&homeserver, sender).await;
    // A first identity is taken without the password on the test
    // homeservers; a later one asks for it.
    if other
        .encryption()
        .reset_cross_signing()
        .await
        .expect("the identity is made")
        .is_some()
    {
        super::reset_identity_on(&other, &sender.password).await;
    }
    super::send_outgoing(&other).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[12]).await;
    set_token(&mut ui, &me, &key).await;
    let tag = kept_tag(&mut ui, &host, &me).await;
    let created = {
        use matrix_sdk::ruma::{
            OwnedUserId,
            api::client::room::{
                Visibility,
                create_room::v3::{Request, RoomPreset},
            },
            serde::Raw,
        };
        let mut request = Request::new();
        request.preset = Some(RoomPreset::TrustedPrivateChat);
        request.visibility = Visibility::Private;
        request.is_direct = true;
        request.invite = vec![OwnedUserId::try_from(me.as_str()).expect("a user ID")];
        request.initial_state = vec![
            Raw::from_json_string(
                json!({ "type": "m.room.encryption", "state_key": "",
                    "content": { "algorithm": "m.megolm.v1.aes-sha2" } })
                .to_string(),
            )
            .expect("a state event"),
        ];
        other.create_room(request).await.expect("the room")
    };
    let room = created.room_id().to_string();
    join(&mut ui, &me, &room).await;
    ui.request::<p::NotificationsSetRules>(Some(&me), every_message())
        .await;
    drop(ui);
    backend.shutdown().await;
    other
        .sync_once(matrix_sdk::config::SyncSettings::default().timeout(std::time::Duration::ZERO))
        .await
        .expect("a sync");
    // Two messages in one session: handling the first push brings the
    // room key to this device, so the notification sync of the second push
    // decrypts that one itself.
    let send = |body: &'static str| {
        let room = other.get_room(created.room_id()).expect("the room");
        async move {
            room.send(
                matrix_sdk::ruma::events::room::message::RoomMessageEventContent::text_plain(body),
            )
            .await
            .expect("sent")
            .response
            .event_id
            .to_string()
        }
    };
    let first = send("the key comes with this one").await;
    let event = send("the shed is open").await;

    let backend = Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mut n = notifier(&mut ui, &me).await;
    let told = n.told;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &first)
        )
        .await,
        PushOutcome::Notified
    );
    let outcome = push_through(
        &backend,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &room, &event),
    )
    .await;
    assert_eq!(outcome, PushOutcome::Notified);
    ui.wait(
        told,
        "the second message, decrypted, without a warning",
        |r| {
            let n = &r.value;
            eprintln!(
                "told: type {} shield {} shows {}",
                n["type"],
                n["shield"],
                shows(n, "the shed is open")
            );
            (n["eventId"] == event.as_str()
                && n["shield"].is_null()
                && shows(n, "the shed is open"))
            .then_some(())
        },
    )
    .await;

    // One sent in clear into the encrypted room is still withheld, with
    // the shield the timeline shows.
    let clear = {
        use matrix_sdk::ruma::{
            TransactionId, api::client::message::send_message_event::v3::Request,
            events::room::message::RoomMessageEventContent,
        };
        other
            .send(
                Request::new(
                    created.room_id().to_owned(),
                    TransactionId::new(),
                    &RoomMessageEventContent::text_plain("sent in clear"),
                )
                .expect("a request"),
            )
            .await
            .expect("sent in clear")
            .event_id
            .to_string()
    };
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room, &clear)
        )
        .await,
        PushOutcome::Notified
    );
    ui.wait(n.told, "the message sent in clear, withheld", |r| {
        let n = &r.value;
        (n["eventId"] == clear.as_str() && !n["shield"].is_null() && n["content"] == json!({}))
            .then_some(())
    })
    .await;

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A push whose event waits for a key that does not come holds up no push
/// of another room: each is fetched at once, and told as soon as it is.
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_push_holds_up_no_other_room() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    // Fay's first device, and Kim, who writes.
    let first_dir = data_dir("push-slow-first");
    let first = start(&first_dir).await;
    let mut first_ui = Ui::connect(&first);
    let fay = login(&mut first_ui, &homeserver, &accounts[9]).await;
    let kim = login(&mut first_ui, &homeserver, &accounts[4]).await;
    let mut request = encrypted();
    request["name"] = json!("Vault");
    request["invite"] = json!([fay.as_str()]);
    let vault = first_ui
        .request::<p::RoomCreate>(Some(&kim), CreateRoomParams { request })
        .await
        .room_id;
    join(&mut first_ui, &fay, &vault).await;
    let yard = first_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Yard", "invite": [fay.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut first_ui, &fay, &yard).await;
    // Sent before Fay's second device exists: its key never reaches it.
    let sealed = send(&mut first_ui, &kim, &vault, text("behind the third brick")).await;

    let second_dir = data_dir("push-slow-second");
    let (second, second_host) = start_with_host(&second_dir).await;
    let mut ui = Ui::connect(&second);
    assert_eq!(login(&mut ui, &homeserver, &accounts[9]).await, fay);
    ui.request::<p::NotificationsSetRules>(Some(&fay), every_message())
        .await;
    set_token(&mut ui, &fay, &key).await;
    let tag = kept_tag(&mut ui, &second_host, &fay).await;
    until_sync(&mut ui, &fay, "running").await;
    let mut n = notifier(&mut ui, &fay).await;
    second.set_background(true);
    until_sync(&mut ui, &fay, "idle").await;
    let plain = send(&mut first_ui, &kim, &yard, text("the gate is open")).await;

    // Both handed over at once, the slow one first.
    let started = std::time::Instant::now();
    let slow = {
        let (backend, push) = (second.clone(), pushed(&tag, &vault, &sealed));
        tokio::spawn(async move { (backend.push(push).await, started.elapsed()) })
    };
    let quick = {
        let (backend, push) = (second.clone(), pushed(&tag, &yard, &plain));
        tokio::spawn(async move { (backend.push(push).await, started.elapsed()) })
    };
    while !(slow.is_finished() && quick.is_finished()) {
        ui.pump(std::time::Duration::from_millis(50)).await;
        n.ack(&mut ui).await;
    }
    let (slow, slow_took) = slow.await.unwrap();
    let (quick, quick_took) = quick.await.unwrap();
    eprintln!("the push of a missing key took {slow_took:?}, the plain one {quick_took:?}");
    assert_eq!(slow, PushOutcome::Notified);
    assert_eq!(quick, PushOutcome::Notified);
    assert!(
        quick_took + std::time::Duration::from_secs(2) < slow_took,
        "the plain push waited for the slow one: {quick_took:?} against {slow_took:?}"
    );
    let shown = told(ui.replica(n.told), &[vault.as_str(), yard.as_str()]);
    assert!(
        shown.contains(&sealed) && shown.contains(&plain),
        "{shown:?}"
    );

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    second.shutdown().await;
    drop(first_ui);
    first.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// A pushed edit of a message deleted before this device ever saw it is
/// not told from the edit's own mention: the homeserver is asked about the
/// message. An edit of a message still there is told.
#[tokio::test(flavor = "multi_thread")]
async fn a_pushed_edit_of_a_message_deleted_unseen_is_never_told() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let first_dir = data_dir("push-edit-first");
    let first = start(&first_dir).await;
    let mut first_ui = Ui::connect(&first);
    let fay = login(&mut first_ui, &homeserver, &accounts[9]).await;
    let kim = login(&mut first_ui, &homeserver, &accounts[4]).await;
    let pier = first_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": "Pier", "invite": [fay.as_str()] }),
            },
        )
        .await
        .room_id;
    join(&mut first_ui, &fay, &pier).await;

    let second_dir = data_dir("push-edit-second");
    let (second, second_host) = start_with_host(&second_dir).await;
    let mut ui = Ui::connect(&second);
    assert_eq!(login(&mut ui, &homeserver, &accounts[9]).await, fay);
    ui.request::<p::NotificationsSetRules>(Some(&fay), every_message())
        .await;
    set_token(&mut ui, &fay, &key).await;
    let tag = kept_tag(&mut ui, &second_host, &fay).await;
    until_sync(&mut ui, &fay, "running").await;
    let mut n = notifier(&mut ui, &fay).await;
    second.set_background(true);
    until_sync(&mut ui, &fay, "idle").await;

    // Written, deleted and edited while this device does not sync; then
    // enough that a small sync of the room does not reach back to them.
    let gone = send(&mut first_ui, &kim, &pier, text("the code is 1234")).await;
    let there = send(&mut first_ui, &kim, &pier, text("the gate is at 9")).await;
    first_ui
        .request::<p::RawRequest>(
            Some(&kim),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/rooms/{}/redact/{}/take-back-{}",
                    enc(&pier),
                    enc(&gone),
                    dirac_core::util::random_id()
                ),
                query: None,
                body: Some(json!({})),
            },
        )
        .await;
    let edit = |original: &str, body: &str| {
        json!({
            "msgtype": "m.text", "body": format!("* {body}"),
            "m.new_content": { "msgtype": "m.text", "body": body },
            "m.relates_to": { "rel_type": "m.replace", "event_id": original },
            "m.mentions": { "user_ids": [fay.as_str()] },
        })
    };
    let edit_gone = send_edit(
        &mut first_ui,
        &kim,
        &pier,
        &gone,
        edit(&gone, "the code is 4711"),
    )
    .await;
    let edit_there = send_edit(
        &mut first_ui,
        &kim,
        &pier,
        &there,
        edit(&there, "the gate is at 10"),
    )
    .await;
    for i in 0..24 {
        send(&mut first_ui, &kim, &pier, text(&format!("filler {i}"))).await;
    }

    let outcome = push_through(
        &second,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &pier, &edit_gone),
    )
    .await;
    assert_ne!(
        outcome,
        PushOutcome::Notified,
        "an edit of a deleted message was told"
    );
    let outcome = push_through(
        &second,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &pier, &edit_there),
    )
    .await;
    assert_eq!(outcome, PushOutcome::Notified);
    let shown = told(ui.replica(n.told), &[pier.as_str()]);
    assert_eq!(shown, vec![edit_there.clone()], "{shown:?}");

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    second.shutdown().await;
    drop(first_ui);
    first.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);
    let _ = std::fs::remove_dir_all(&second_dir);
}

/// The event of an account's invitation to a room, as the room's history
/// shows it to the inviter.
async fn invite_event(ui: &mut Ui, inviter: &str, room_id: &str, invitee: &str) -> String {
    let page = ui
        .request::<p::RawRequest>(
            Some(inviter),
            RawRequestParams {
                method: "GET".to_owned(),
                path: format!("/_matrix/client/v3/rooms/{}/messages", enc(room_id)),
                query: Some(vec![
                    ("dir".to_owned(), "b".to_owned()),
                    ("limit".to_owned(), "50".to_owned()),
                ]),
                body: None,
            },
        )
        .await;
    page["chunk"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|e| {
            e["type"] == "m.room.member"
                && e["state_key"] == invitee
                && e["content"]["membership"] == "invite"
        })
        .and_then(|e| e["event_id"].as_str().map(str::to_owned))
        .unwrap_or_else(|| panic!("no invitation of {invitee} in {page:#}"))
}

/// While the account does not sync, a pushed invitation is told: who
/// invited, to which room; once, and not one from someone ignored.
#[tokio::test(flavor = "multi_thread")]
async fn an_invitation_is_told_by_its_push() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let key = format!("{run}-key");
    let dir = data_dir("push-invite");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let gus = login(&mut ui, &homeserver, &accounts[2]).await;
    set_token(&mut ui, &gus, &key).await;
    let tag = kept_tag(&mut ui, &host, &gus).await;
    let mut n = notifier(&mut ui, &gus).await;
    until_sync(&mut ui, &gus, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &gus, "idle").await;

    let sender_dir = data_dir("push-invite-sender");
    let sender = start(&sender_dir).await;
    let mut sender_ui = Ui::connect(&sender);
    let kim = login(&mut sender_ui, &homeserver, &accounts[4]).await;
    let porch = sender_ui
        .request::<p::RoomCreate>(
            Some(&kim),
            CreateRoomParams {
                request: json!({ "name": format!("Porch {run}"), "invite": [gus.as_str()] }),
            },
        )
        .await
        .room_id;
    let invitation = invite_event(&mut sender_ui, &kim, &porch, &gus).await;

    let outcome = push_through(
        &backend,
        &mut ui,
        &mut [&mut n],
        pushed(&tag, &porch, &invitation),
    )
    .await;
    assert_eq!(outcome, PushOutcome::Notified);
    ui.wait(n.told, "the invitation told", |r| {
        let v = &r.value;
        (v["eventId"] == invitation.as_str()
            && v["type"] == "m.room.member"
            && v["content"]["membership"] == "invite"
            && v["sender"] == kim.as_str()
            && v["roomName"] == format!("Porch {run}").as_str()
            && v["sound"] == false)
            .then_some(())
    })
    .await;
    // Acknowledged: a push of it again is nothing more.
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &porch, &invitation)
        )
        .await,
        PushOutcome::Nothing
    );

    ui.request::<p::PushSetToken>(None, token_to(None, &gateway()))
        .await;
    drop(ui);
    backend.shutdown().await;
    drop(sender_ui);
    sender.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&sender_dir);
}

/// A push that says to look for a verification request proves nothing, and
/// anyone who knew the phone's token could have it sent. It tells the user
/// of a request only where the homeserver hands this device one, from
/// another device of the account; with none, or with another user's, it
/// tells nothing. Sent again once the request ended, it finds that out.
#[tokio::test(flavor = "multi_thread")]
async fn a_push_to_look_tells_only_a_request_of_the_accounts_own_device() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= VERIFIED_ACCOUNTS.end,
        "this test needs an account of its own"
    );
    let dir = data_dir("push-look");
    let (backend, host) = start_with_host(&dir).await;
    let mut phone = Ui::connect(&backend);
    let me = login(
        &mut phone,
        &homeserver,
        &accounts[VERIFIED_ACCOUNTS.start + 7],
    )
    .await;
    let stranger_dir = data_dir("push-look-stranger");
    let stranger_backend = start(&stranger_dir).await;
    let mut stranger = Ui::connect(&stranger_backend);
    let bob = login(&mut stranger, &homeserver, &accounts[4]).await;

    let session = phone
        .subscribe::<p::SessionStream>(Some(&me), Empty {})
        .await;
    let phone_id = phone
        .wait(session, "the phone to be verified", |r| {
            (r.value["verified"] == true && r.value["roomListLoaded"] == true)
                .then(|| r.value["deviceId"].as_str().unwrap().to_owned())
        })
        .await;
    let bob_session = stranger
        .subscribe::<p::SessionStream>(Some(&bob), Empty {})
        .await;
    let bob_id = stranger
        .wait(bob_session, "the stranger's device", |r| {
            (r.value["roomListLoaded"] == true)
                .then(|| r.value["deviceId"].as_str().unwrap().to_owned())
        })
        .await;
    // The phone knows the stranger's devices, as after sharing a room.
    let identity = phone
        .subscribe::<p::UserVerificationStream>(
            Some(&me),
            dirac_core::protocol::rooms::UserParams {
                user_id: bob.clone(),
            },
        )
        .await;
    phone
        .wait(identity, "the stranger's identity", |r| {
            (!r.value.is_null()).then_some(())
        })
        .await;
    let key = format!("dirac-test-{}-key", dirac_core::util::random_id());
    set_token(&mut phone, &me, &key).await;
    let tag = kept_tag(&mut phone, &host, &me).await;
    let flow = phone
        .subscribe::<p::VerificationStream>(Some(&me), Empty {})
        .await;
    until_sync(&mut phone, &me, "running").await;
    backend.set_background(true);
    until_sync(&mut phone, &me, "idle").await;
    let look = |tag: &str| Push {
        tag: tag.to_owned(),
        room_id: None,
        event_id: None,
        unread: None,
        high_priority: true,
    };
    let waits = |r: &Replica| r.value["incoming"] == true && r.value["phase"] == "requested";

    // Nothing waits: nothing is told, and the phone soon rests again.
    let started = std::time::Instant::now();
    assert_eq!(
        push_through(&backend, &mut phone, &mut [], look(&tag)).await,
        PushOutcome::Nothing
    );
    eprintln!("looked for nothing for {:?}", started.elapsed());
    assert!(started.elapsed() < std::time::Duration::from_secs(20));
    // Nor does a tag of no account here get as far as looking.
    assert_eq!(
        push_through(&backend, &mut phone, &mut [], look("guessed")).await,
        PushOutcome::UnknownAccount
    );
    assert!(phone.replica(flow).value.is_null());

    // Another user sends this device a request straight, and wakes it.
    let forged = format!("forged-{}", dirac_core::util::random_id());
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    stranger
        .request::<p::RawRequest>(
            Some(&bob),
            RawRequestParams {
                method: "PUT".to_owned(),
                path: format!(
                    "/_matrix/client/v3/sendToDevice/m.key.verification.request/{forged}"
                ),
                query: None,
                body: Some(json!({ "messages": { me.as_str(): { phone_id.as_str(): {
                    "from_device": bob_id,
                    "methods": ["m.sas.v1"],
                    "timestamp": now,
                    "transaction_id": forged,
                }}}})),
            },
        )
        .await;
    assert_eq!(
        push_through(&backend, &mut phone, &mut [], look(&tag)).await,
        PushOutcome::Nothing,
        "another user's request was told as a sign-in"
    );
    // Nor is it asked here: another user asks in a chat. What a device is
    // sent comes in order, so it had come before the next one is shown.
    assert!(phone.replica(flow).value.is_null());

    // Another device of the account asks, and is told.
    let new_dir = data_dir("push-look-new");
    let new_backend = start(&new_dir).await;
    let mut new = Ui::connect(&new_backend);
    login(
        &mut new,
        &homeserver,
        &accounts[VERIFIED_ACCOUNTS.start + 7],
    )
    .await;
    let new_session = new.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    new.wait(new_session, "the new login to be unverified", |r| {
        (r.value["verified"] == false).then_some(())
    })
    .await;
    let new_flow = new
        .subscribe::<p::VerificationStream>(Some(&me), Empty {})
        .await;
    new.request::<p::VerificationRequest>(Some(&me), RequestVerificationParams::default())
        .await;
    let flow_id = new
        .wait(new_flow, "the request to be out", |r| {
            (r.value["phase"] == "requested")
                .then(|| r.value["flowId"].as_str().unwrap().to_owned())
        })
        .await;
    let pushed = {
        let (backend, push) = (backend.clone(), look(&tag));
        tokio::spawn(async move { backend.push(push).await })
    };
    phone
        .wait(flow, "the request of the account's device", |r| {
            assert_ne!(
                r.value["flowId"],
                forged.as_str(),
                "the stranger's is asked"
            );
            (r.value["flowId"] == flow_id.as_str() && waits(r)).then_some(())
        })
        .await;
    phone
        .request::<p::NotificationsAck>(
            Some(&me),
            p::notifications::AckParams {
                event_ids: vec![flow_id.clone()],
                read_elsewhere: vec![],
            },
        )
        .await;
    while !pushed.is_finished() {
        phone.pump(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(pushed.await.unwrap(), PushOutcome::Notified);

    // It is given up while the phone sleeps. The next push finds that out,
    // and what the phone showed can go.
    new.request::<p::VerificationCancel>(
        Some(&me),
        CancelVerificationParams {
            flow_id: flow_id.clone(),
            mismatch: false,
        },
    )
    .await;
    new.wait(new_flow, "the request to be given up", |r| {
        (r.value["phase"] == "cancelled").then_some(())
    })
    .await;
    new.pump(std::time::Duration::from_secs(2)).await;
    assert!(waits(phone.replica(flow)), "the phone was not asleep");
    push_through(&backend, &mut phone, &mut [], look(&tag)).await;
    phone
        .wait(flow, "the request to be gone from the phone", |r| {
            (!waits(r)).then_some(())
        })
        .await;

    drop((phone, stranger, new));
    for stopped in [backend, stranger_backend, new_backend] {
        stopped.shutdown().await;
    }
    for dir in [dir, stranger_dir, new_dir] {
        let _ = std::fs::remove_dir_all(dir);
    }
}
