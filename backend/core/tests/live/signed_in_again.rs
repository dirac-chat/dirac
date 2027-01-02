//! What was written and not sent yet when the homeserver ended the session is
//! there once the same user signs in again, and goes when they send it again.

use std::{
    sync::atomic::{AtomicBool, Ordering::SeqCst},
    time::Duration,
};

use dirac_core::store_key::StoreKey;
use dirac_protocol::timeline::{EditParams, ItemParams, ReactParams, RedactParams};
use matrix_sdk::reqwest::Method;

use super::{
    support::{Seen, tokio, wait_closed},
    *,
};

/// How the session ends.
#[derive(Clone, Copy, Debug, PartialEq)]
enum End {
    /// Its access token runs out, and there is no way to renew it.
    RunOut,
    /// The user signs it out from another device.
    SignedOutElsewhere,
}

/// What stands between the account and its homeserver.
#[derive(Default)]
struct Way {
    /// Nothing the account sends gets through.
    away: AtomicBool,
    /// The access token that ran out.
    run_out: std::sync::Mutex<Option<String>>,
    /// The token of the latest request.
    token: std::sync::Mutex<Option<String>>,
}

impl Way {
    async fn to(homeserver: &str) -> (Proxy, Arc<Self>) {
        let way = Arc::new(Self::default());
        let proxy = Proxy::start(homeserver, {
            let way = way.clone();
            move |seen: &Seen<'_>| {
                if let Some(token) = seen.token {
                    if way.run_out.lock().unwrap().as_deref() == Some(token) {
                        let refused = json!({
                            "errcode": "M_UNKNOWN_TOKEN", "error": "Access token has expired",
                            "soft_logout": true,
                        });
                        return Verdict::Answer(401, refused);
                    }
                    *way.token.lock().unwrap() = Some(token.to_owned());
                }
                let sends = ["/send/m.", "/redact/", "/upload"]
                    .iter()
                    .any(|part| seen.path.contains(part));
                if sends && way.away.load(SeqCst) {
                    return Verdict::Answer(502, json!({}));
                }
                Verdict::Forward
            }
        })
        .await;
        (proxy, way)
    }
}

/// Signs the other device out, as the list of devices does.
async fn delete_device(homeserver: &str, account: &TestAccount, device_id: &str) {
    let other = OtherClient::login(homeserver, account).await;
    let url = format!("{homeserver}/_matrix/client/v3/devices/{device_id}");
    let mut body = json!({});
    for _ in 0..2 {
        let answer = other
            .http
            .delete(&url)
            .bearer_auth(&other.token)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .expect("an answer");
        if answer.status().is_success() {
            return;
        }
        let asked = json_of(answer).await;
        body = json!({ "auth": {
            "type": "m.login.password",
            "identifier": { "type": "m.id.user", "user": account.user },
            "password": account.password,
            "session": asked["session"],
        } });
    }
    panic!("the device was not signed out");
}

/// A room of the account's with two messages in it.
async fn room(ui: &mut Ui, me: &str, name: &str, encrypted: bool) -> (String, u32) {
    let mut request = json!({ "name": name });
    if encrypted {
        request["initial_state"] = json!([{
            "type": "m.room.encryption", "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }]);
    }
    let room_id = ui
        .request::<p::RoomCreate>(Some(me), CreateRoomParams { request })
        .await
        .room_id;
    joined_in_list(ui, me, &room_id).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(me), live_timeline(&room_id))
        .await;
    for body in ["one", "two"] {
        say(ui, me, &room_id, body, None).await;
        ui.wait(timeline, "it to be sent", |r| {
            row(r, body)?["eventId"].as_str().map(drop)
        })
        .await;
    }
    (room_id, timeline)
}

async fn say(ui: &mut Ui, me: &str, room_id: &str, body: &str, reply_to: Option<String>) {
    ui.request::<p::TimelineSend>(
        Some(me),
        SendParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            content: json!({ "msgtype": "m.text", "body": body }),
            event_type: None,
            reply_to,
            txn_id: None,
        },
    )
    .await;
}

async fn edit(ui: &mut Ui, me: &str, room_id: &str, item_id: String, body: &str) {
    ui.request::<p::TimelineEdit>(
        Some(me),
        EditParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
            content: json!({ "msgtype": "m.text", "body": body }),
            mentions: None,
            edit_id: None,
        },
    )
    .await;
}

/// The row that says `body`.
fn row(r: &Replica, body: &str) -> Option<Value> {
    let shown = messages(&r.list);
    let (item, _) = shown.iter().find(|(_, said)| *said == body)?;
    Some((*item).clone())
}

async fn id_of(ui: &mut Ui, timeline: u32, body: &str, field: &str) -> String {
    ui.wait(timeline, body, |r| {
        row(r, body)?[field].as_str().map(str::to_owned)
    })
    .await
}

/// How the sending of what says `body` stands, `null` for what is sent.
fn state(r: &Replica, body: &str) -> Option<String> {
    let state = row(r, body)?["sendState"].clone();
    Some(state["t"].as_str().unwrap_or("sent").to_owned())
}

/// Writes what the homeserver does not take, and ends once it all stands in
/// the rooms.
async fn write(ui: &mut Ui, host: &DirHost, me: &str, rooms: [(&str, u32); 2]) {
    let [(hall, in_hall), (yard, in_yard)] = rooms;
    let one = id_of(ui, in_hall, "one", "id").await;
    let two = id_of(ui, in_hall, "two", "id").await;
    let two_event = id_of(ui, in_hall, "two", "eventId").await;
    say(ui, me, hall, "first", None).await;
    let first = id_of(ui, in_hall, "first", "id").await;
    edit(ui, me, hall, first, "first, edited").await;
    say(ui, me, hall, "second, a reply", Some(two_event)).await;
    ui.request::<p::TimelineReact>(
        Some(me),
        ReactParams {
            room_id: hall.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: two.clone(),
            key: "👍".to_owned(),
            shortcode: None,
            join: None,
        },
    )
    .await;
    let deletion = RedactParams {
        room_id: hall.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        item_id: one,
        reason: None,
    };
    ui.start::<p::TimelineRedact>(Some(me), deletion);
    ui.wait(in_hall, "both texts to stand there", |r| {
        row(r, "first, edited")
            .and(row(r, "second, a reply"))
            .map(drop)
    })
    .await;

    host.put_file("unsent.png", some_bytes(48 * 1024, 7));
    let caption = json!({ "body": "a caption" });
    let picture = attachment(yard, Focus::Live, "unsent.png", "unsent.png", caption);
    ui.request::<p::TimelineSendAttachment>(Some(me), picture)
        .await;
    say(ui, me, yard, "after the picture", None).await;
    ui.wait(in_yard, "the picture and the text to stand there", |r| {
        row(r, "a caption")
            .and(row(r, "after the picture"))
            .map(drop)
    })
    .await;
    // Each was tried, or waits for one that was.
    ui.pump_for(Duration::from_secs(2)).await;
}

/// Signs in again, as the page of an ended session does.
async fn sign_in_again(
    ui: &mut Ui,
    server: &str,
    account: &TestAccount,
    (slot, sign_in): (String, String),
) {
    let attempt = dirac_core::util::random_id();
    let pending = ui
        .request::<p::AccountsBeginLogin>(
            None,
            p::accounts::BeginLoginParams {
                attempt: Some(attempt.clone()),
                resume: Some(p::accounts::ResumeLogin {
                    slot,
                    sign_in: Some(sign_in),
                }),
            },
        )
        .await
        .account;
    ui.discover(&pending, server).await;
    let logged_in = ui
        .request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: server.to_owned(),
                user: account.user.clone(),
                password: account.password.clone(),
                device_name: None,
            },
        )
        .await;
    assert!(logged_in.recovery.is_some(), "a login of the same user");
    ui.request::<p::AccountsConfirmRecovery>(
        None,
        p::accounts::ConfirmRecoveryParams { pending, attempt },
    )
    .await;
}

/// The slot and the sign-in of an account whose session ended.
async fn ended(ui: &mut Ui, me: &str) -> (String, String) {
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let ended = ui
        .wait(accounts, "the session to end", |r| {
            let summary = r.keyed.get(me)?;
            summary["attention"].as_str()?;
            Some((
                summary["slot"].as_str()?.to_owned(),
                summary["signIn"].as_str()?.to_owned(),
            ))
        })
        .await;
    ui.unsubscribe(accounts);
    ended
}

async fn retry(ui: &mut Ui, me: &str, room_id: &str, timeline: u32, body: &str) {
    let item_id = id_of(ui, timeline, body, "id").await;
    ui.request::<p::TimelineRetry>(
        Some(me),
        ItemParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            item_id,
        },
    )
    .await;
}

/// What the account sent in a room, as the homeserver has it, oldest first.
async fn there(client: &OtherClient, room_id: &str) -> Vec<Value> {
    let path = format!("/rooms/{}/messages?dir=b&limit=100", urlencode(room_id));
    let answer = client.ask(Method::GET, &path, json!({})).await;
    let mut events = answer["chunk"].as_array().unwrap().clone();
    events.reverse();
    events
}

/// The app on `dir`, everything it keeps there encrypted with `key`, if any.
async fn start_keyed(dir: &std::path::PathBuf, key: &Option<StoreKey>) -> (Backend, Arc<DirHost>) {
    wait_closed(dir).await;
    let host = Arc::new(DirHost::new(dir, "Dirac test").with_store_key(key.clone()));
    let backend = Backend::start(host.clone()).await.expect("backend starts");
    (backend, host)
}

/// The SDK's databases under `dir` that are not encrypted, and how many
/// there are in all.
fn databases(dir: &std::path::Path) -> (Vec<String>, usize) {
    let (mut plain, mut all) = (Vec::new(), 0);
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            let (more, count) = databases(&path);
            plain.extend(more);
            all += count;
        } else if path.extension().is_some_and(|end| end == "sqlite3") {
            all += 1;
            if std::fs::read(&path)
                .unwrap()
                .starts_with(b"SQLite format 3")
            {
                plain.push(path.display().to_string());
            }
        }
    }
    (plain, all)
}

async fn unsent_is_kept(name: &str, end: End, closed: bool, key: Option<StoreKey>) {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let account = &accounts[2];
    let (proxy, way) = Way::to(&homeserver).await;
    let server = proxy.url.clone();
    let dir = data_dir(name);
    let (backend, host) = start_keyed(&dir, &key).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &server, account).await;
    let (hall, in_hall) = room(&mut ui, &me, "Hall", false).await;
    let (yard, in_yard) = room(&mut ui, &me, "Yard", true).await;
    let whoami = raw_get(&mut ui, &me, "/_matrix/client/v3/account/whoami".to_owned()).await;
    let device_id = whoami["device_id"].as_str().unwrap().to_owned();
    way.away.store(true, SeqCst);
    write(&mut ui, &host, &me, [(&hall, in_hall), (&yard, in_yard)]).await;

    let end_it = async || match end {
        End::RunOut => {
            let token = way.token.lock().unwrap().clone();
            *way.run_out.lock().unwrap() = token;
        }
        End::SignedOutElsewhere => delete_device(&homeserver, account, &device_id).await,
    };
    let (backend, mut ui) = if closed {
        drop(ui);
        backend.shutdown().await;
        drop((backend, host));
        wait_closed(&dir).await;
        end_it().await;
        let (backend, _) = start_keyed(&dir, &key).await;
        let ui = Ui::connect(&backend);
        (backend, ui)
    } else {
        end_it().await;
        (backend, ui)
    };
    let which = ended(&mut ui, &me).await;
    way.away.store(false, SeqCst);
    sign_in_again(&mut ui, &server, account, which).await;

    for room_id in [&hall, &yard] {
        joined_in_list(&mut ui, &me, room_id).await;
    }
    let in_hall = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&hall))
        .await;
    let in_yard = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&yard))
        .await;
    // All of it stands there, and the first of each room waits for the user.
    ui.wait(in_hall, "the texts not sent", |r| {
        (state(r, "first, edited")? == "failed" && state(r, "second, a reply")? != "sent")
            .then_some(())
    })
    .await;
    ui.wait(in_yard, "the picture not sent", |r| {
        (state(r, "a caption")? == "failed" && state(r, "after the picture")? != "sent")
            .then_some(())
    })
    .await;
    // What shows no message of its own goes by itself, and nothing else does.
    let raw = OtherClient::login(&homeserver, account).await;
    let deadline = std::time::Instant::now() + PATIENCE;
    loop {
        let events = there(&raw, &hall).await;
        let reacted = events.iter().any(|e| e["type"] == "m.reaction");
        let deleted = events.iter().any(|e| e["type"] == "m.room.redaction");
        if reacted && deleted {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "the reaction ({reacted}) and the deletion ({deleted}) did not go"
        );
        ui.pump_for(Duration::from_millis(500)).await;
    }
    ui.pump_for(Duration::from_secs(5)).await;
    for (room_id, sent) in [(&hall, 2), (&yard, 2)] {
        let events = there(&raw, room_id).await;
        let messages = events
            .iter()
            .filter(|e| e["type"] == "m.room.message" || e["type"] == "m.room.encrypted")
            .count();
        assert_eq!(messages, sent, "sent without the user: {events:#?}");
    }

    // Sent again, they go in the order they were written.
    retry(&mut ui, &me, &hall, in_hall, "first, edited").await;
    retry(&mut ui, &me, &yard, in_yard, "a caption").await;
    for (timeline, last) in [(in_hall, "second, a reply"), (in_yard, "after the picture")] {
        ui.wait(timeline, "the last to be sent", |r| {
            (state(r, last)? == "sent" && row(r, last)?["eventId"].is_string()).then_some(())
        })
        .await;
    }
    ui.pump_for(Duration::from_secs(3)).await;
    let bodies: Vec<String> = there(&raw, &hall)
        .await
        .iter()
        .filter(|e| e["type"] == "m.room.message" && e["content"]["body"].is_string())
        .map(|e| {
            let content = &e["content"];
            let edited = content["m.new_content"]["body"].as_str();
            edited.or(content["body"].as_str()).unwrap().to_owned()
        })
        .collect();
    let first = bodies.iter().position(|body| body == "first, edited");
    let second = bodies.iter().rposition(|body| body == "second, a reply");
    assert!(first.is_some() && first < second, "{bodies:?}");
    let count = |body: &str| bodies.iter().filter(|said| *said == body).count();
    assert_eq!(count("first, edited"), 1, "{bodies:?}");
    assert_eq!(count("second, a reply"), 1, "{bodies:?}");
    // The picture and the text after it, beside the two from before.
    let events = there(&raw, &yard).await;
    let encrypted = events.iter().filter(|e| e["type"] == "m.room.encrypted");
    assert_eq!(encrypted.count(), 4);
    let shown = ui.replica(in_yard);
    let places = ["a caption", "after the picture"].map(|body| {
        shown
            .list
            .iter()
            .position(|item| item["body"]["content"]["body"] == body)
    });
    assert!(places[0].is_some() && places[0] < places[1], "{places:?}");

    if key.is_some() {
        let (plain, all) = databases(&dir);
        assert!(plain.is_empty() && all >= 4, "{plain:?} of {all}");
    }

    drop((ui, raw));
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_sent_is_kept_when_the_session_runs_out() {
    unsent_is_kept("unsent-run-out", End::RunOut, false, None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_sent_is_kept_when_the_session_runs_out_while_closed() {
    unsent_is_kept("unsent-run-out-closed", End::RunOut, true, None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_sent_is_kept_when_signed_out_elsewhere() {
    unsent_is_kept("unsent-signed-out", End::SignedOutElsewhere, false, None).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_sent_is_kept_when_signed_out_elsewhere_while_closed() {
    unsent_is_kept(
        "unsent-signed-out-closed",
        End::SignedOutElsewhere,
        true,
        None,
    )
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_sent_is_kept_in_encrypted_stores() {
    let key = StoreKey::generate().ok();
    assert!(key.is_some());
    unsent_is_kept("unsent-encrypted", End::RunOut, false, key).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_sent_is_kept_in_encrypted_stores_while_closed() {
    let key = StoreKey::generate().ok();
    assert!(key.is_some());
    unsent_is_kept("unsent-encrypted-closed", End::RunOut, true, key).await;
}

async fn any_unsent(ui: &mut Ui, me: &str) -> bool {
    ui.request::<p::SessionAnyUnsent>(Some(me), Empty {}).await
}

/// Whether something would be lost with the session: a message that waits,
/// with its edit, until it is sent, and also once the session has ended. Not
/// a reaction.
#[tokio::test(flavor = "multi_thread")]
async fn it_is_known_whether_something_waits_to_be_sent() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (proxy, way) = Way::to(&homeserver).await;
    let dir = data_dir("any-unsent");
    let (backend, _) = start_keyed(&dir, &None).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let (hall, in_hall) = room(&mut ui, &me, "Hall", false).await;
    assert!(!any_unsent(&mut ui, &me).await, "all is sent");

    way.away.store(true, SeqCst);
    let two = id_of(&mut ui, in_hall, "two", "id").await;
    ui.request::<p::TimelineReact>(
        Some(&me),
        ReactParams {
            room_id: hall.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: two,
            key: "👍".to_owned(),
            shortcode: None,
            join: None,
        },
    )
    .await;
    ui.pump_for(Duration::from_secs(1)).await;
    assert!(!any_unsent(&mut ui, &me).await, "a reaction alone");
    say(&mut ui, &me, &hall, "three", None).await;
    assert!(any_unsent(&mut ui, &me).await, "a message");
    let three = id_of(&mut ui, in_hall, "three", "id").await;
    edit(&mut ui, &me, &hall, three, "three, edited").await;
    assert!(any_unsent(&mut ui, &me).await, "and its edit");

    way.away.store(false, SeqCst);
    tokio::time::timeout(Duration::from_secs(60), async {
        while any_unsent(&mut ui, &me).await {
            ui.pump_for(Duration::from_millis(200)).await;
        }
    })
    .await
    .expect("all is sent");

    way.away.store(true, SeqCst);
    say(&mut ui, &me, &hall, "left over", None).await;
    assert!(any_unsent(&mut ui, &me).await, "another message");
    *way.run_out.lock().unwrap() = way.token.lock().unwrap().clone();
    ended(&mut ui, &me).await;
    assert!(any_unsent(&mut ui, &me).await, "once the session is over");

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
