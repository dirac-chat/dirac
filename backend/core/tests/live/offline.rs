//! Dirac on a network that is not there, or that answers everything with the
//! page of its own sign-in, as a plane's does: nobody is signed out, nothing
//! the network says is kept, and what was written goes out once, in order.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use dirac_protocol::timeline::{EditParams, ReactParams, RedactParams, SendParams};
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters},
    ruma::{OwnedMxcUri, events::room::MediaSource},
};

use super::{
    CreateRoomParams, Direction, Empty, Focus, JoinParams, PaginateParams, RawRequestParams,
    TestAccount, Ui, Value, Verdict, attachment, attachments, data_dir, json, live, live_timeline,
    login, messages, p, some_bytes, start_with_host, tokio,
};
use crate::support::{Proxy, start};

/// The accounts of these tests, and of those of a bad network: the reader's
/// two, then the friend's, which no other test uses where there are enough
/// of them (README).
const OFFLINE_ACCOUNTS: std::ops::Range<usize> = 89..92;
pub(super) const FLIGHT_ACCOUNTS: std::ops::Range<usize> = 92..95;
/// The tests that share some: one at a time.
static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub(super) fn ours(
    accounts: &[TestAccount],
    range: std::ops::Range<usize>,
) -> (&TestAccount, &TestAccount, &TestAccount) {
    let ours = accounts.get(range).unwrap_or(&accounts[..3]);
    (&ours[0], &ours[1], &ours[2])
}

/// What a network's sign-in page answers.
const PORTAL: &str = "<!DOCTYPE html><html><head><title>Wi-Fi on board</title></head>\
                      <body><h1>Welcome on board</h1><a href=\"/buy\">Buy Wi-Fi</a></body></html>";

/// How the network answers.
#[derive(Clone, Copy, Debug)]
enum Net {
    There,
    /// Every request gets the sign-in page, with this status.
    Page(u16),
    /// Every request but the sign-in page's own is sent on to that page.
    Redirect,
}

const NETS: [Net; 7] = [
    Net::There,
    Net::Page(200),
    Net::Redirect,
    Net::Page(401),
    Net::Page(403),
    Net::Page(404),
    Net::Page(511),
];

fn verdict(net: Net, path: &str) -> Verdict {
    match net {
        Net::There => Verdict::Forward,
        Net::Redirect if path != "/portal" => {
            Verdict::Page(302, vec![("Location", "/portal".to_owned())], PORTAL)
        }
        Net::Redirect => Verdict::Page(200, Vec::new(), PORTAL),
        Net::Page(status) => Verdict::Page(status, Vec::new(), PORTAL),
    }
}

async fn raw(ui: &mut Ui, account: &str, method: &str, path: String, body: Value) -> Value {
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
}

/// `count` messages of `account`, as another client of theirs sends them.
pub(super) async fn write(ui: &mut Ui, account: &str, room_id: &str, name: &str, count: usize) {
    for index in 0..count {
        raw(
            ui,
            account,
            "PUT",
            format!(
                "/_matrix/client/v3/rooms/{room_id}/send/m.room.message/test-raw-{name}-{index}-{}",
                &room_id[1..6]
            ),
            json!({ "msgtype": "m.text", "body": format!("{name} {index}") }),
        )
        .await;
    }
}

/// A room of `writer`'s that `reader` joined on its device.
pub(super) async fn shared_room(
    there: &mut Ui,
    writer: &str,
    ui: &mut Ui,
    reader: &str,
    name: &str,
    encrypted: bool,
) -> String {
    let mut request = json!({ "name": name, "invite": [reader], "preset": "private_chat" });
    if encrypted {
        request["initial_state"] = json!([{
            "type": "m.room.encryption",
            "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }]);
    }
    let room_id = there
        .request::<p::RoomCreate>(Some(writer), CreateRoomParams { request })
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(reader), Empty {}).await;
    ui.wait(rooms, "the invitation", |r| {
        r.keyed.get(&room_id).map(|_| ())
    })
    .await;
    ui.request::<p::RoomJoin>(
        Some(reader),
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
    ui.unsubscribe(rooms);
    // The writer can send there only once their own sync has the room.
    let rooms = there.subscribe::<p::Rooms>(Some(writer), Empty {}).await;
    there
        .wait(rooms, "the writer's own room", |r| {
            (r.keyed.get(&room_id)?["membership"] == "joined").then_some(())
        })
        .await;
    there.unsubscribe(rooms);
    room_id
}

pub(super) fn text(room_id: &str, body: &str) -> SendParams {
    SendParams {
        room_id: room_id.to_owned(),
        focus: Focus::Live,
        show_hidden: false,
        content: json!({ "msgtype": "m.text", "body": body }),
        event_type: None,
        reply_to: None,
        txn_id: None,
    }
}

/// The accounts are there, and signed in: as after every start, and while
/// nothing but the network changes.
async fn signed_in(ui: &mut Ui, accounts: &[&str]) {
    let list = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let began = Instant::now();
    ui.wait(list, "the accounts started", |r| {
        (r.keyed.len() == accounts.len() && r.keyed.values().all(|s| s["phase"] == "ready"))
            .then_some(())
    })
    .await;
    assert!(
        began.elapsed() < Duration::from_secs(10),
        "a start waited for the network: {:?}",
        began.elapsed()
    );
    for account in accounts {
        let summary = &ui.replica(list).keyed[*account];
        assert!(summary["attention"].is_null(), "{summary}");
    }
    ui.unsubscribe(list);
}

/// The room is in the list under its name, and its timeline shows `bodies`.
async fn shows(ui: &mut Ui, account: &str, room_id: &str, name: &str, bodies: &[&str]) -> u32 {
    let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
    ui.wait(rooms, "the room by its name", |r| {
        let room = r.keyed.get(room_id)?;
        (room["name"] == name && room["membership"] == "joined").then_some(())
    })
    .await;
    ui.unsubscribe(rooms);
    let timeline = ui
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    ui.wait(timeline, "the messages the device has", |r| {
        let shown = messages(&r.list);
        bodies
            .iter()
            .all(|body| shown.iter().any(|(_, b)| b == body))
            .then_some(())
    })
    .await;
    timeline
}

/// No message of the timeline reads as given up.
fn none_failed(ui: &Ui, timeline: u32, when: &str) {
    for item in &ui.replica(timeline).list {
        assert_ne!(item["sendState"]["t"], "failed", "{when}: {item}");
    }
}

/// The item of the message that says `body`.
async fn item(ui: &mut Ui, timeline: u32, body: &str) -> String {
    ui.wait(timeline, body, |r| {
        let shown = messages(&r.list);
        let (item, _) = shown.iter().find(|(_, b)| *b == body)?;
        item["id"].as_str().map(str::to_owned)
    })
    .await
}

/// Every message of the timeline is sent, up to the one that says `last`.
async fn all_sent(ui: &mut Ui, timeline: u32, last: &str, within: Duration) {
    ui.until_within(within, "everything to be sent", |ui| {
        let shown = messages(&ui.replica(timeline).list);
        let sent = |item: &Value| item["eventId"].is_string();
        (shown.iter().any(|(_, body)| *body == last) && shown.iter().all(|(item, _)| sent(item)))
            .then_some(())
    })
    .await;
}

/// What `account` sent in a room, as the friend's device reads it.
async fn read_by_the_friend(
    there: &mut Ui,
    friend: &str,
    room_id: &str,
    account: &str,
    count: usize,
) -> Vec<String> {
    let timeline = there
        .subscribe::<p::Timeline>(Some(friend), live_timeline(room_id))
        .await;
    let bodies = |list: &[Value]| -> Vec<String> {
        messages(list)
            .iter()
            .filter(|(item, _)| item["sender"] == account)
            .map(|(_, body)| (*body).to_owned())
            .collect()
    };
    let _ = there
        .try_request::<p::TimelinePaginate>(
            Some(friend),
            PaginateParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 50,
            },
        )
        .await;
    there
        .wait(timeline, "what was sent", |r| {
            (bodies(&r.list).len() >= count).then_some(())
        })
        .await;
    // And nothing twice.
    there.pump_for(Duration::from_secs(3)).await;
    let read = bodies(&there.replica(timeline).list);
    there.unsubscribe(timeline);
    read
}

/// The Wi-Fi of a plane answers every request with a page until its user
/// signed in there, in every way such networks do. Both accounts stay signed
/// in, also over a start meanwhile; what they write waits, and goes out once
/// and in order; a deletion and a reaction are not given up; and the page is
/// not kept as the picture that was asked for.
#[tokio::test(flavor = "multi_thread")]
async fn the_sign_in_page_of_a_network_changes_nothing() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _one = ONE.lock().await;
    let (mine_account, second_account, friend_account) = ours(&accounts, OFFLINE_ACCOUNTS);
    let friend_dir = data_dir("page-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, friend_account).await;
    let net = Arc::new(AtomicUsize::new(0));
    let proxy = Proxy::start(&homeserver, {
        let net = net.clone();
        move |seen| verdict(NETS[net.load(SeqCst)], seen.path)
    })
    .await;
    let dir = data_dir("page");
    let (mut backend, _host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine_account).await;
    let second = login(&mut ui, &proxy.url, second_account).await;
    let plain = shared_room(&mut there, &friend, &mut ui, &me, "Plain", false).await;
    let sealed = shared_room(&mut there, &friend, &mut ui, &second, "Sealed", true).await;
    write(&mut there, &friend, &plain, "ground", 3).await;
    let bytes = some_bytes(20_000, 7);
    let picture = {
        let elsewhere = super::OtherClient::login(&homeserver, friend_account).await;
        let answer = elsewhere
            .http
            .post(format!("{homeserver}/_matrix/media/v3/upload"))
            .bearer_auth(&elsewhere.token)
            .header("Content-Type", "image/png")
            .body(bytes.clone())
            .send()
            .await
            .expect("an upload");
        super::json_of(answer).await["content_uri"]
            .as_str()
            .expect("an address")
            .to_owned()
    };
    let picture = MediaRequestParameters {
        source: MediaSource::Plain(OwnedMxcUri::from(picture)),
        format: MediaFormat::File,
    };
    there
        .request::<p::TimelineSend>(Some(&friend), text(&sealed, "sealed ground"))
        .await;
    let mut mine = shows(&mut ui, &me, &plain, "Plain", &["ground 0", "ground 2"]).await;
    let mut others = shows(&mut ui, &second, &sealed, "Sealed", &["sealed ground"]).await;
    // Something of the user's own to delete.
    ui.request::<p::TimelineSend>(Some(&me), text(&plain, "to be deleted"))
        .await;
    all_sent(&mut ui, mine, "to be deleted", Duration::from_secs(30)).await;

    let mut written = Vec::new();
    for (at, kind) in NETS.into_iter().enumerate().skip(1) {
        net.store(at, SeqCst);
        let when = format!("{kind:?}");
        let body = format!("under {when}");
        ui.request::<p::TimelineSend>(Some(&me), text(&plain, &body))
            .await;
        ui.request::<p::TimelineSend>(Some(&second), text(&sealed, &body))
            .await;
        written.push(body);
        if matches!(kind, Net::Page(403)) {
            let (react_to, delete) = (
                item(&mut ui, mine, "ground 1").await,
                item(&mut ui, mine, "to be deleted").await,
            );
            let _ = ui
                .try_request::<p::TimelineReact>(
                    Some(&me),
                    ReactParams {
                        room_id: plain.clone(),
                        focus: Focus::Live,
                        show_hidden: false,
                        item_id: react_to,
                        key: "👍".to_owned(),
                        shortcode: None,
                        join: None,
                    },
                )
                .await;
            let _ = ui
                .try_request::<p::TimelineRedact>(
                    Some(&me),
                    RedactParams {
                        room_id: plain.clone(),
                        focus: Focus::Live,
                        show_hidden: false,
                        item_id: delete,
                        reason: None,
                    },
                )
                .await;
        }
        let fetched = backend.media_content(&me, &picture).await;
        assert!(fetched.is_err(), "{when}: the page was taken for a picture");
        let until = Instant::now() + Duration::from_secs(8);
        while Instant::now() < until {
            ui.pump(Duration::from_millis(100)).await;
            none_failed(&ui, mine, &when);
            none_failed(&ui, others, &when);
        }
        if matches!(kind, Net::Page(200 | 403)) {
            drop(ui);
            backend.shutdown().await;
            drop(backend);
            backend = start_with_host(&dir).await.0;
            ui = Ui::connect(&backend);
            signed_in(&mut ui, &[&me, &second]).await;
            mine = shows(&mut ui, &me, &plain, "Plain", &["ground 0", "ground 2"]).await;
            others = shows(&mut ui, &second, &sealed, "Sealed", &["sealed ground"]).await;
        }
        signed_in(&mut ui, &[&me, &second]).await;
    }

    net.store(0, SeqCst);
    let back = Instant::now();
    all_sent(&mut ui, mine, "under Page(511)", Duration::from_secs(100)).await;
    all_sent(&mut ui, others, "under Page(511)", Duration::from_secs(100)).await;
    eprintln!(
        "everything was sent {:.1?} after the sign-in",
        back.elapsed()
    );
    let session = ui.subscribe::<p::SessionStream>(Some(&me), Empty {}).await;
    let dropped = &ui.replica(session).value["dropped"];
    assert!(dropped.is_null() || *dropped == json!([]), "{dropped}");
    ui.wait(mine, "the reaction and the deletion", |r| {
        let reacted = r.list.iter().any(|item| {
            item["body"]["content"]["body"] == "ground 1"
                && item["reactions"]
                    .as_array()
                    .is_some_and(|all| !all.is_empty())
        });
        let deleted = !messages(&r.list).iter().any(|(_, b)| *b == "to be deleted");
        (reacted && deleted).then_some(())
    })
    .await;
    assert_eq!(
        read_by_the_friend(&mut there, &friend, &sealed, &second, written.len()).await,
        written
    );
    assert_eq!(
        read_by_the_friend(&mut there, &friend, &plain, &me, written.len()).await,
        written
    );
    let fetched = backend.media_content(&me, &picture).await;
    assert!(
        fetched.expect("the picture") == bytes,
        "the picture is not the one that was sent"
    );
    signed_in(&mut ui, &[&me, &second]).await;

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}

/// Started without any network, more than once: each account opens to its
/// rooms and messages, and what is written in between (text, a reply, a
/// picture, an edit, a reaction, a deletion, in two rooms of two accounts)
/// goes out once and in order when the network is back.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_written_without_a_network_goes_out_once() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _one = ONE.lock().await;
    let (mine_account, second_account, friend_account) = ours(&accounts, OFFLINE_ACCOUNTS);
    let friend_dir = data_dir("gone-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, friend_account).await;
    let proxy = Proxy::start(&homeserver, |_| Verdict::Forward).await;
    let dir = data_dir("gone");
    let (mut backend, _) = start_with_host(&dir).await;
    let mut host;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine_account).await;
    let second = login(&mut ui, &proxy.url, second_account).await;
    let plain = shared_room(&mut there, &friend, &mut ui, &me, "Plain", false).await;
    let sealed = shared_room(&mut there, &friend, &mut ui, &second, "Sealed", true).await;
    write(&mut there, &friend, &plain, "ground", 3).await;
    there
        .request::<p::TimelineSend>(Some(&friend), text(&sealed, "sealed ground"))
        .await;
    let mut mine = shows(&mut ui, &me, &plain, "Plain", &["ground 0", "ground 2"]).await;
    shows(&mut ui, &second, &sealed, "Sealed", &["sealed ground"]).await;
    let mut others;
    ui.request::<p::TimelineSend>(Some(&me), text(&plain, "to be deleted"))
        .await;
    all_sent(&mut ui, mine, "to be deleted", Duration::from_secs(30)).await;

    proxy.plug(false);
    for start in 0..2 {
        drop(ui);
        backend.shutdown().await;
        drop(backend);
        (backend, host) = start_with_host(&dir).await;
        ui = Ui::connect(&backend);
        signed_in(&mut ui, &[&me, &second]).await;
        mine = shows(&mut ui, &me, &plain, "Plain", &["ground 0", "ground 2"]).await;
        others = shows(&mut ui, &second, &sealed, "Sealed", &["sealed ground"]).await;
        for earlier in 0..start {
            item(&mut ui, mine, &format!("start {earlier}")).await;
            item(&mut ui, others, &format!("start {earlier}")).await;
        }
        let body = format!("start {start}");
        ui.request::<p::TimelineSend>(Some(&me), text(&plain, &body))
            .await;
        ui.request::<p::TimelineSend>(Some(&second), text(&sealed, &body))
            .await;
        if start == 1 {
            let answered = messages(&ui.replica(mine).list)
                .iter()
                .find(|(_, b)| *b == "ground 2")
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned));
            let mut reply = text(&plain, "a reply");
            reply.reply_to = answered;
            ui.request::<p::TimelineSend>(Some(&me), reply).await;
            host.put_file("picture", some_bytes(50_000, 3));
            ui.request::<p::TimelineSendAttachment>(
                Some(&second),
                attachment(&sealed, Focus::Live, "picture", "picture.png", json!({})),
            )
            .await;
            let edited = item(&mut ui, mine, "start 0").await;
            ui.request::<p::TimelineEdit>(
                Some(&me),
                EditParams {
                    room_id: plain.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    item_id: edited,
                    content: json!({ "msgtype": "m.text", "body": "start 0, edited" }),
                    mentions: None,
                    edit_id: None,
                },
            )
            .await;
            let delete = item(&mut ui, mine, "to be deleted").await;
            ui.request::<p::TimelineRedact>(
                Some(&me),
                RedactParams {
                    room_id: plain.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    item_id: delete,
                    reason: None,
                },
            )
            .await;
        }
        ui.pump_for(Duration::from_secs(6)).await;
        none_failed(&ui, mine, "without a network");
        none_failed(&ui, others, "without a network");
        signed_in(&mut ui, &[&me, &second]).await;
        if start == 1 {
            // Shown under its new words from here on.
            item(&mut ui, mine, "start 0, edited").await;
            break;
        }
    }
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    backend = start_with_host(&dir).await.0;
    ui = Ui::connect(&backend);
    signed_in(&mut ui, &[&me, &second]).await;
    mine = shows(
        &mut ui,
        &me,
        &plain,
        "Plain",
        &["start 0, edited", "a reply"],
    )
    .await;
    others = shows(&mut ui, &second, &sealed, "Sealed", &["start 0", "start 1"]).await;
    assert_eq!(
        attachments(&ui.replica(others).list, "picture.png").len(),
        1
    );

    proxy.plug(true);
    let back = Instant::now();
    all_sent(&mut ui, mine, "a reply", Duration::from_secs(100)).await;
    all_sent(&mut ui, others, "start 1", Duration::from_secs(100)).await;
    eprintln!(
        "everything was sent {:.1?} after the network was back",
        back.elapsed()
    );
    assert_eq!(
        read_by_the_friend(&mut there, &friend, &plain, &me, 3).await,
        ["start 0, edited", "start 1", "a reply"]
    );
    assert_eq!(
        read_by_the_friend(&mut there, &friend, &sealed, &second, 3).await,
        ["start 0", "start 1", "picture.png"]
    );

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}

/// A message that failed for want of a connection goes as soon as sync is
/// answered again, and not once its pause is over: each room's in order, and
/// each message in one request. On a connection that comes and goes every few
/// seconds and lets the syncs through but no message, it is not tried each
/// time.
#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_message_goes_at_once_when_the_connection_is_back() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let _one = ONE.lock().await;
    let (mine_account, _, friend_account) = ours(&accounts, OFFLINE_ACCOUNTS);
    let friend_dir = data_dir("back-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, friend_account).await;
    let cut = Arc::new(AtomicUsize::new(0));
    let proxy = Proxy::start(&homeserver, {
        let cut = cut.clone();
        move |seen| match cut.load(SeqCst) == 1 && seen.path.contains("/send/") {
            true => Verdict::Drop,
            false => Verdict::Forward,
        }
    })
    .await;
    let dir = data_dir("back");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine_account).await;
    ui.window_in_use(&me).await;
    ui.subscribe::<p::InViewStream>(Some(&me), Empty {}).await;
    let mut rooms = Vec::new();
    for (name, encrypted) in [("Plain", false), ("Sealed", true)] {
        let room_id = shared_room(&mut there, &friend, &mut ui, &me, name, encrypted).await;
        let timeline = shows(&mut ui, &me, &room_id, name, &[]).await;
        ui.request::<p::TimelineSend>(Some(&me), text(&room_id, "before"))
            .await;
        all_sent(&mut ui, timeline, "before", Duration::from_secs(30)).await;
        rooms.push((room_id, timeline));
    }

    // Long enough for the pause to be 10 seconds or more.
    proxy.plug(false);
    for body in ["one", "two"] {
        for (room_id, _) in &rooms {
            ui.request::<p::TimelineSend>(Some(&me), text(room_id, body))
                .await;
        }
    }
    ui.pump_for(Duration::from_secs(19)).await;
    let back = Instant::now();
    proxy.plug(true);
    for (_, timeline) in &rooms {
        all_sent(&mut ui, *timeline, "two", Duration::from_secs(60)).await;
    }
    let since = |part: &str| -> Vec<(Instant, String)> {
        let mut lines = proxy.lines(part);
        lines.retain(|(at, _)| *at > back);
        lines
    };
    let answered = since("/sync?").first().expect("a sync").0;
    let sent = since("/send/");
    eprintln!(
        "sync asked {:.1?} after the return, the messages {:?}",
        answered - back,
        sent.iter()
            .map(|(at, _)| at.duration_since(answered))
            .collect::<Vec<_>>()
    );
    assert_eq!(sent.len(), 4, "one request for each message: {sent:?}");
    for (at, line) in &sent {
        let after = at.duration_since(answered);
        assert!(after < Duration::from_secs(4), "{line}: {after:.1?}");
    }

    // The syncs get through every few seconds, a message never does.
    cut.store(1, SeqCst);
    let (plain, timeline) = rooms[0].clone();
    ui.request::<p::TimelineSend>(Some(&me), text(&plain, "three"))
        .await;
    let began = Instant::now();
    let mut here = true;
    while began.elapsed() < Duration::from_secs(45) {
        ui.pump_for(Duration::from_secs(3)).await;
        here = !here;
        proxy.plug(here);
    }
    proxy.plug(true);
    let mut tried = proxy.lines("/send/");
    tried.retain(|(at, _)| *at > began);
    eprintln!("tried {} times in 45 seconds", tried.len());
    assert!(tried.len() <= 6, "{tried:?}");
    none_failed(&ui, timeline, "on a connection that comes and goes");
    cut.store(0, SeqCst);
    all_sent(&mut ui, timeline, "three", Duration::from_secs(90)).await;
    assert_eq!(
        read_by_the_friend(&mut there, &friend, &plain, &me, 4).await,
        ["before", "one", "two", "three"]
    );
    assert_eq!(
        read_by_the_friend(&mut there, &friend, &rooms[1].0, &me, 3).await,
        ["before", "one", "two"]
    );

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}
