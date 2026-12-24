//! An open room keeps the rows it shows over a sync with a gap, and loads
//! what is missing in place.

use std::{
    collections::HashSet,
    sync::{
        Arc,
        atomic::{AtomicU8, AtomicU32, Ordering},
    },
};

use dirac_protocol::timeline::FillGapParams;

use super::{
    Focus, OtherClient, PaginateParams, Proxy, Ui, Value, Verdict, data_dir, json, json_of, live,
    live_timeline, login, messages, p, start, tokio,
};
use dirac_protocol::{
    rooms::{CreateRoomParams, JoinParams, MarkRoomReadParams, UsersParams},
    timeline::{Direction, MarkReadParams, SendParams},
};

/// The accounts only these tests use: the presence tests count what reaches
/// theirs (`PRESENCE_ACCOUNTS`), and these tests sign in, join rooms and
/// ignore users. The first two tests share a writer.
const GAP_ACCOUNTS: std::ops::Range<usize> = 39..45;

/// What the timeline shows: (item ID, message text), oldest first.
fn shown(list: &[Value]) -> Vec<(String, String)> {
    messages(list)
        .into_iter()
        .map(|(item, body)| (item["id"].as_str().unwrap().to_owned(), body.to_owned()))
        .collect()
}

/// Sends a message as `writer`, past any backend.
async fn send(writer: &OtherClient, room_id: &str, text: String, txn: String) {
    json_of(
        writer
            .http
            .put(format!(
                "{}/_matrix/client/v3/rooms/{room_id}/send/m.room.message/{txn}",
                writer.homeserver
            ))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(json!({ "msgtype": "m.text", "body": text }).to_string())
            .send()
            .await
            .expect("the writer can send"),
    )
    .await;
}

/// Says that `writer` types in the room: what a sync brings at once, rows
/// unchanged.
async fn typing(writer: &OtherClient, room_id: &str) {
    json_of(
        writer
            .http
            .put(format!(
                "{}/_matrix/client/v3/rooms/{room_id}/typing/{}",
                writer.homeserver, writer.user_id
            ))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(json!({ "typing": true, "timeout": 5_000 }).to_string())
            .send()
            .await
            .expect("the writer can type"),
    )
    .await;
}

/// Makes a room as `writer` with `reader` (`invite`d along with `others`),
/// writes `texts` into it (each by the client given), joins it as `reader`
/// and opens it, scrolled back to its first message. Returns the room, the
/// timeline stream and its rows.
async fn open_room(
    ui: &mut Ui,
    reader: &str,
    writer: &OtherClient,
    others: &[&OtherClient],
    texts: &[(&OtherClient, String)],
) -> (String, u32, Vec<(String, String)>) {
    let mut invite = vec![reader.to_owned()];
    invite.extend(others.iter().map(|other| other.user_id.clone()));
    let created = json_of(
        writer
            .http
            .post(format!(
                "{}/_matrix/client/v3/createRoom",
                writer.homeserver
            ))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(json!({ "name": "Gap", "preset": "private_chat", "invite": invite }).to_string())
            .send()
            .await
            .expect("the writer can create a room"),
    )
    .await;
    let room_id = created["room_id"].as_str().expect("a room ID").to_owned();
    for other in others {
        json_of(
            other
                .http
                .post(format!(
                    "{}/_matrix/client/v3/join/{room_id}",
                    other.homeserver
                ))
                .bearer_auth(&other.token)
                .header("Content-Type", "application/json")
                .body("{}")
                .send()
                .await
                .expect("the other can join"),
        )
        .await;
    }
    let run = std::process::id();
    for (index, (sender, text)) in texts.iter().enumerate() {
        send(
            sender,
            &room_id,
            text.clone(),
            format!("gap-open-{run}-{index}"),
        )
        .await;
    }

    let rooms = ui
        .subscribe::<p::Rooms>(Some(reader), super::Empty {})
        .await;
    ui.wait(rooms, "the invite", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.request::<p::RoomJoin>(
        Some(reader),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(reader), live_timeline(&room_id))
        .await;
    for _ in 0..10 {
        if shown(&ui.replica(timeline).list).len() >= texts.len() {
            break;
        }
        ui.request::<p::TimelinePaginate>(
            Some(reader),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 50,
            },
        )
        .await;
        ui.pump(std::time::Duration::from_millis(200)).await;
    }
    let rows = ui
        .wait(timeline, "every message written before", |r| {
            let rows = shown(&r.list);
            (rows.len() == texts.len()).then_some(rows)
        })
        .await;
    (room_id, timeline, rows)
}

/// The open room's rows stay over a sync with a gap: none goes, none comes
/// again with another ID, and the gap is marked before the first message
/// after it. Filling the gap brings every missing message in between, once,
/// in order, and the rows around it stay.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_room_keeps_its_rows_over_a_gap_and_fills_it_in_place() {
    // Written before the room is opened, and read back to the first.
    const BEFORE: usize = 30;
    // Written while the device does not sync: more than a sync brings back.
    const AWAY: usize = 120;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= GAP_ACCOUNTS.end,
        "this test needs accounts {GAP_ACCOUNTS:?}"
    );
    let writer = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start]).await;
    let dir = data_dir("gap-kept");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &homeserver, &accounts[GAP_ACCOUNTS.start + 1]).await;

    let created = json_of(
        writer
            .http
            .post(format!("{homeserver}/_matrix/client/v3/createRoom"))
            .bearer_auth(&writer.token)
            .header("Content-Type", "application/json")
            .body(
                json!({ "name": "Gap", "preset": "private_chat", "invite": [reader] }).to_string(),
            )
            .send()
            .await
            .expect("the writer can create a room"),
    )
    .await;
    let room_id = created["room_id"].as_str().expect("a room ID").to_owned();
    let run = std::process::id();
    for index in 0..BEFORE {
        send(
            &writer,
            &room_id,
            format!("before {index}"),
            format!("gap-before-{run}-{index}"),
        )
        .await;
    }

    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    ui.wait(rooms, "the invite", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.request::<p::RoomJoin>(
        Some(&reader),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;

    // The room is open, scrolled back to its first message.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    for _ in 0..10 {
        if shown(&ui.replica(timeline).list).len() >= BEFORE {
            break;
        }
        ui.request::<p::TimelinePaginate>(
            Some(&reader),
            PaginateParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                dir: Direction::Back,
                count: 50,
            },
        )
        .await;
        ui.pump(std::time::Duration::from_millis(200)).await;
    }
    let before = ui
        .wait(timeline, "every message written before", |r| {
            let rows = shown(&r.list);
            (rows.len() == BEFORE).then_some(rows)
        })
        .await;
    let cleared = ui.replica(timeline).cleared;

    // Away for longer than a sync reaches.
    backend.set_background(true);
    ui.pump(std::time::Duration::from_secs(2)).await;
    for index in 0..AWAY {
        send(
            &writer,
            &room_id,
            format!("away {index}"),
            format!("gap-away-{run}-{index}"),
        )
        .await;
    }
    backend.set_background(false);
    let last = format!("away {}", AWAY - 1);
    ui.wait(timeline, "the newest message", |r| {
        shown(&r.list)
            .iter()
            .any(|(_, body)| *body == last)
            .then_some(())
    })
    .await;

    // Nothing shown went, nor came again: the rows before are all there, with
    // their IDs, and the timeline was never cleared.
    let replica = ui.replica(timeline);
    assert_eq!(replica.cleared, cleared, "the timeline was cleared");
    let now = shown(&replica.list);
    assert_eq!(&now[..BEFORE], &before[..], "the rows shown before stay");
    let missing = BEFORE + AWAY - now.len();
    assert!(missing > 0, "the sync had no gap: {} rows", now.len());
    let marked: Vec<&Value> = replica
        .list
        .iter()
        .filter(|item| item["gapBefore"] == true)
        .collect();
    assert_eq!(marked.len(), 1, "one gap is marked");
    assert_eq!(
        marked[0]["id"], now[BEFORE].0,
        "the gap is marked on the first message after it"
    );

    // Filling the gap brings the rest in between.
    for _ in 0..20 {
        let Some(event_id) = ui
            .replica(timeline)
            .list
            .iter()
            .find(|item| item["gapBefore"] == true)
            .and_then(|item| item["eventId"].as_str())
            .map(str::to_owned)
        else {
            break;
        };
        let filled = ui
            .request::<p::TimelineFillGap>(
                Some(&reader),
                FillGapParams {
                    room_id: room_id.clone(),
                    focus: Focus::Live,
                    show_hidden: false,
                    event_id,
                    after: false,
                    count: 50,
                },
            )
            .await;
        if filled.closed {
            break;
        }
        ui.pump(std::time::Duration::from_millis(200)).await;
    }
    let all = ui
        .wait(timeline, "every message, the gap filled", |r| {
            let rows = shown(&r.list);
            (rows.len() == BEFORE + AWAY && r.list.iter().all(|item| item["gapBefore"] != true))
                .then_some(rows)
        })
        .await;
    let expected: Vec<String> = (0..BEFORE)
        .map(|index| format!("before {index}"))
        .chain((0..AWAY).map(|index| format!("away {index}")))
        .collect();
    assert_eq!(
        all.iter().map(|(_, body)| body.clone()).collect::<Vec<_>>(),
        expected
    );
    let ids: HashSet<&String> = all.iter().map(|(id, _)| id).collect();
    assert_eq!(ids.len(), all.len(), "each message has one row");
    assert_eq!(&all[..BEFORE], &before[..], "the rows shown before stay");
    let kept: Vec<&(String, String)> = now[BEFORE..].iter().collect();
    assert!(
        kept.iter().all(|row| all.contains(row)),
        "the rows after the gap stay"
    );
    assert_eq!(
        ui.replica(timeline).cleared,
        cleared,
        "the timeline was cleared"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A sync started again (the app back in front) answers with the newest
/// messages, which the open room has already: no gap comes of it, nothing is
/// cleared, and the rows stay with their IDs.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_room_keeps_its_rows_over_a_sync_started_again() {
    const BEFORE: usize = 30;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= GAP_ACCOUNTS.end,
        "this test needs accounts {GAP_ACCOUNTS:?}"
    );
    let writer = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start]).await;
    let dir = data_dir("gap-restart");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &homeserver, &accounts[GAP_ACCOUNTS.start + 2]).await;
    let texts: Vec<_> = (0..BEFORE)
        .map(|index| (&writer, format!("before {index}")))
        .collect();
    let (room_id, timeline, before) = open_room(&mut ui, &reader, &writer, &[], &texts).await;
    let cleared = ui.replica(timeline).cleared;
    let run = std::process::id();

    // Started again with nothing new, then with two new messages.
    for round in 0..2 {
        backend.set_background(true);
        ui.pump(std::time::Duration::from_secs(2)).await;
        if round == 1 {
            for index in 0..2 {
                send(
                    &writer,
                    &room_id,
                    format!("after {index}"),
                    format!("gap-restart-{run}-{index}"),
                )
                .await;
            }
        }
        backend.set_background(false);
        ui.pump(std::time::Duration::from_secs(5)).await;
    }
    let now = ui
        .wait(timeline, "the new messages", |r| {
            let rows = shown(&r.list);
            (rows.len() == BEFORE + 2).then_some(rows)
        })
        .await;
    ui.pump(std::time::Duration::from_secs(2)).await;
    let replica = ui.replica(timeline);
    assert_eq!(replica.cleared, cleared, "the timeline was cleared");
    assert_eq!(&now[..BEFORE], &before[..], "the rows shown before stay");
    assert!(
        replica.list.iter().all(|item| item["gapBefore"] != true),
        "a sync started again made a gap"
    );
    assert_eq!(shown(&replica.list), now);

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A sync can tell that it skipped messages and bring none: the homeserver
/// leaves out what someone ignored wrote last. Nothing on screen can mark what
/// is missing then, so it comes in by itself, below the rows shown, which stay.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_room_fills_a_gap_after_its_newest_message_by_itself() {
    const BEFORE: usize = 30;
    // Written while the device does not sync, and left out of every answer
    // from then on: more than a sync brings back.
    const LEFT_OUT: usize = 120;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= GAP_ACCOUNTS.end,
        "this test needs accounts {GAP_ACCOUNTS:?}"
    );
    let failures = Arc::new(AtomicU32::new(0));
    let failing = failures.clone();
    let proxy = Proxy::start(&homeserver, move |request| {
        let left_out = |event: &Value| event["content"]["body"] == "left out";
        if request.path.ends_with("/sync") {
            return Verdict::Edit(Box::new(move |status, mut body| {
                if let Some(rooms) = body.get_mut("rooms").and_then(Value::as_object_mut) {
                    for room in rooms.values_mut() {
                        if let Some(timeline) =
                            room.get_mut("timeline").and_then(Value::as_array_mut)
                        {
                            timeline.retain(|event| !left_out(event));
                        }
                    }
                }
                (status, body)
            }));
        }
        if request.path.ends_with("/messages") {
            // The first fills fail: nothing asks for the messages again but
            // the device itself.
            if failing
                .try_update(Ordering::SeqCst, Ordering::SeqCst, |left| {
                    left.checked_sub(1)
                })
                .is_ok()
            {
                return Verdict::Answer(
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "not now" }),
                );
            }
            return Verdict::Edit(Box::new(move |status, mut body| {
                if let Some(chunk) = body.get_mut("chunk").and_then(Value::as_array_mut) {
                    chunk.retain(|event| !left_out(event));
                }
                (status, body)
            }));
        }
        Verdict::Forward
    })
    .await;
    let writer = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start]).await;
    let dir = data_dir("gap-after");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[GAP_ACCOUNTS.start + 2]).await;
    let texts: Vec<_> = (0..BEFORE)
        .map(|index| (&writer, format!("before {index}")))
        .collect();
    let (room_id, timeline, before) = open_room(&mut ui, &reader, &writer, &[], &texts).await;
    let cleared = ui.replica(timeline).cleared;
    let run = std::process::id();

    backend.set_background(true);
    let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
    while std::time::Instant::now() < until {
        ui.pump(std::time::Duration::from_millis(200)).await;
    }
    for index in 0..5 {
        send(
            &writer,
            &room_id,
            format!("away {index}"),
            format!("gap-after-{run}-{index}"),
        )
        .await;
    }
    for index in 0..LEFT_OUT {
        send(
            &writer,
            &room_id,
            "left out".to_owned(),
            format!("gap-after-out-{run}-{index}"),
        )
        .await;
    }
    failures.store(3, Ordering::SeqCst);
    backend.set_background(false);
    let now = ui
        .wait(timeline, "the messages the sync skipped", |r| {
            let rows = shown(&r.list);
            (rows.len() == BEFORE + 5).then_some(rows)
        })
        .await;
    assert_eq!(failures.load(Ordering::SeqCst), 0, "no fill failed");
    assert_eq!(&now[..BEFORE], &before[..], "the rows shown before stay");
    let away: Vec<&str> = now[BEFORE..].iter().map(|(_, body)| &**body).collect();
    assert_eq!(away, ["away 0", "away 1", "away 2", "away 3", "away 4"]);
    assert_eq!(
        ui.replica(timeline).cleared,
        cleared,
        "the timeline was cleared"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The missing messages of an open room load through a bad connection without
/// the user's doing: the fill goes on trying while requests are dropped, and
/// asks at once when the homeserver is reached again. Nothing shown changes
/// meanwhile. Only the homeserver's refusal comes back as an error.
#[tokio::test(flavor = "multi_thread")]
async fn a_gap_is_filled_through_a_bad_connection_and_fails_only_when_refused() {
    use std::time::{Duration, Instant};
    const BEFORE: usize = 30;
    const AWAY: usize = 120;
    // What the link does.
    const FINE: u8 = 0;
    const DROPS_PAGES: u8 = 1;
    const DROPS_ALL: u8 = 2;
    const REFUSES_PAGES: u8 = 3;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let link = Arc::new(AtomicU8::new(FINE));
    let dropped = Arc::new(AtomicU32::new(0));
    // The pages passed on to the homeserver whose answer has not come back.
    let pages_out = Arc::new(AtomicU32::new(0));
    struct Out(Arc<AtomicU32>);
    impl Drop for Out {
        fn drop(&mut self) {
            self.0.fetch_sub(1, Ordering::SeqCst);
        }
    }
    let proxy = Proxy::start(&homeserver, {
        let (link, dropped, pages_out) = (link.clone(), dropped.clone(), pages_out.clone());
        move |request| {
            let page = request.path.contains("/messages");
            match link.load(Ordering::SeqCst) {
                DROPS_PAGES | DROPS_ALL if page => {
                    dropped.fetch_add(1, Ordering::SeqCst);
                    Verdict::Drop
                }
                DROPS_ALL => Verdict::Drop,
                REFUSES_PAGES if page => {
                    Verdict::Answer(403, json!({ "errcode": "M_FORBIDDEN", "error": "no" }))
                }
                _ if page => {
                    pages_out.fetch_add(1, Ordering::SeqCst);
                    let out = Out(pages_out.clone());
                    Verdict::Edit(Box::new(move |status, body| {
                        drop(out);
                        (status, body)
                    }))
                }
                _ => Verdict::Forward,
            }
        }
    })
    .await;
    let writer = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start]).await;
    let dir = data_dir("gap-bad-link");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[GAP_ACCOUNTS.start + 1]).await;
    let texts: Vec<_> = (0..BEFORE)
        .map(|index| (&writer, format!("before {index}")))
        .collect();
    let (room_id, timeline, before) = open_room(&mut ui, &reader, &writer, &[], &texts).await;
    let cleared = ui.replica(timeline).cleared;

    backend.set_background(true);
    ui.pump(Duration::from_secs(2)).await;
    for index in 0..AWAY {
        send(
            &writer,
            &room_id,
            format!("away {index}"),
            format!("gap-bad-link-{}-{index}", std::process::id()),
        )
        .await;
    }
    link.store(DROPS_PAGES, Ordering::SeqCst);
    backend.set_background(false);
    let last = format!("away {}", AWAY - 1);
    let now = ui
        .wait(timeline, "the newest message", |r| {
            let rows = shown(&r.list);
            rows.iter().any(|(_, body)| *body == last).then_some(rows)
        })
        .await;
    let gap = |ui: &Ui| {
        ui.replica(timeline)
            .list
            .iter()
            .find(|item| item["gapBefore"] == true)
            .and_then(|item| item["eventId"].as_str().map(str::to_owned))
    };
    let fill = |event_id: String| FillGapParams {
        room_id: room_id.clone(),
        focus: Focus::Live,
        show_hidden: false,
        event_id,
        after: false,
        count: 20,
    };
    let after = |pause: u64, to: u8| {
        let link = link.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(pause)).await;
            link.store(to, Ordering::SeqCst);
            Instant::now()
        })
    };

    // The pages are dropped for a while, with everything else fine.
    let at = gap(&ui).expect("the sync had a gap");
    let fine = after(5, FINE);
    ui.request::<p::TimelineFillGap>(Some(&reader), fill(at))
        .await;
    let fine = fine.await.unwrap();
    eprintln!(
        "dropped {} pages; filled {:?} after the last",
        dropped.load(Ordering::SeqCst),
        fine.elapsed()
    );
    assert!(
        dropped.load(Ordering::SeqCst) > 1,
        "no page was asked again"
    );
    let replica = ui.replica(timeline);
    assert_eq!(replica.cleared, cleared, "the timeline was cleared");
    let rows = shown(&replica.list);
    assert_eq!(rows[..BEFORE], before[..], "the rows shown before stay");
    assert!(now.iter().all(|row| rows.contains(row)), "the rows stay");

    // Nothing gets through, until the waits have grown to 16 s: the fill does
    // not sit the last one out.
    let at = ui
        .wait(timeline, "the rest of the gap", |r| {
            r.list
                .iter()
                .find(|item| item["gapBefore"] == true)
                .and_then(|item| item["eventId"].as_str().map(str::to_owned))
        })
        .await;
    link.store(DROPS_ALL, Ordering::SeqCst);
    // A connection that is lost loses the sync's long poll too, which the
    // proxy holds open: the poll is answered now, and the next one dropped.
    typing(&writer, &room_id).await;
    let fine = after(17, FINE);
    ui.request::<p::TimelineFillGap>(Some(&reader), fill(at))
        .await;
    let took = fine.await.unwrap().elapsed();
    eprintln!("filled {took:?} after the connection came back");
    assert!(took < Duration::from_secs(11), "waited on: {took:?}");

    // Refused: said, and the gap stays marked for the user to try again.
    // Not only the user's fills page: the room fills its newest gap by itself,
    // and readying it does too. Once the homeserver refuses every page, the
    // gap moves no more but for pages already on their way: those are waited
    // for, and the timeline's rows for what they brought.
    link.store(REFUSES_PAGES, Ordering::SeqCst);
    ui.until("the pages on their way", |_| {
        (pages_out.load(Ordering::SeqCst) == 0).then_some(())
    })
    .await;
    let mut at = gap(&ui);
    loop {
        ui.pump_for(Duration::from_secs(1)).await;
        let now = gap(&ui);
        if now == at {
            break;
        }
        at = now;
    }
    let at = at.expect("more is missing");
    let refused = ui
        .try_request::<p::TimelineFillGap>(Some(&reader), fill(at.clone()))
        .await
        .expect_err("the homeserver refuses the page");
    assert_eq!(
        refused.matrix.as_ref().map(|matrix| matrix.status),
        Some(403),
        "not the homeserver's refusal: {}",
        refused.message
    );
    ui.pump_for(Duration::from_secs(1)).await;
    assert_eq!(gap(&ui), Some(at), "the gap stays marked");
    link.store(FINE, Ordering::SeqCst);
    while let Some(at) = gap(&ui) {
        ui.request::<p::TimelineFillGap>(Some(&reader), fill(at))
            .await;
        ui.pump(Duration::from_millis(200)).await;
    }
    // The mark goes a moment before the last rows come.
    let all: Vec<String> = ui
        .wait(timeline, "every message, the gap filled", |r| {
            let rows = shown(&r.list);
            (rows.len() == BEFORE + AWAY).then_some(rows)
        })
        .await
        .into_iter()
        .map(|(_, body)| body)
        .collect();
    let expected: Vec<String> = (0..BEFORE)
        .map(|index| format!("before {index}"))
        .chain((0..AWAY).map(|index| format!("away {index}")))
        .collect();
    assert_eq!(all, expected);
    assert_eq!(
        ui.replica(timeline).cleared,
        cleared,
        "the timeline was cleared"
    );

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Ignoring someone takes their rows out of the open room, in place: the
/// other rows stay with their IDs and the timeline is not cleared. The same
/// holds for a timeline focused on an event, when it is the room's only one
/// open.
#[tokio::test(flavor = "multi_thread")]
async fn ignoring_someone_takes_their_rows_out_of_an_open_room_in_place() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= GAP_ACCOUNTS.end,
        "this test needs accounts {GAP_ACCOUNTS:?}"
    );
    let writer = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start + 3]).await;
    let ignored = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start + 4]).await;
    let dir = data_dir("gap-ignore");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &homeserver, &accounts[GAP_ACCOUNTS.start + 5]).await;
    let texts: Vec<_> = (0..20)
        .map(|index| {
            if index % 3 == 1 {
                (&ignored, format!("ignored {index}"))
            } else {
                (&writer, format!("kept {index}"))
            }
        })
        .collect();
    let (room_id, timeline, before) =
        open_room(&mut ui, &reader, &writer, &[&ignored], &texts).await;
    let cleared = ui.replica(timeline).cleared;

    ui.request::<p::UserIgnore>(
        Some(&reader),
        UsersParams {
            user_ids: vec![ignored.user_id.clone()],
        },
    )
    .await;
    let kept: Vec<(String, String)> = before
        .iter()
        .filter(|(_, body)| body.starts_with("kept"))
        .cloned()
        .collect();
    let now = ui
        .wait(timeline, "the ignored rows gone", |r| {
            let rows = shown(&r.list);
            rows.iter()
                .all(|(_, body)| !body.starts_with("ignored"))
                .then_some(rows)
        })
        .await;
    ui.pump(std::time::Duration::from_secs(2)).await;
    assert_eq!(now, kept, "the other rows stay, with their IDs");
    assert_eq!(shown(&ui.replica(timeline).list), kept);
    assert_eq!(
        ui.replica(timeline).cleared,
        cleared,
        "the timeline was cleared"
    );

    // No longer ignored: the open room keeps what it shows.
    ui.request::<p::UserUnignore>(
        Some(&reader),
        UsersParams {
            user_ids: vec![ignored.user_id.clone()],
        },
    )
    .await;
    ui.pump(std::time::Duration::from_secs(5)).await;
    assert_eq!(shown(&ui.replica(timeline).list), kept);
    assert_eq!(
        ui.replica(timeline).cleared,
        cleared,
        "the timeline was cleared"
    );

    // A timeline focused on an event, the only one of the room left open
    // (a jump to a message), loses the ignored rows in place too: it is not
    // emptied and loaded again.
    let middle = &kept[kept.len() / 2];
    let event_id = ui
        .replica(timeline)
        .list
        .iter()
        .find(|item| item["id"].as_str() == Some(middle.0.as_str()))
        .and_then(|item| item["eventId"].as_str())
        .expect("the middle row has an event ID")
        .to_owned();
    let focused = ui
        .subscribe::<p::Timeline>(
            Some(&reader),
            super::TimelineParams {
                room_id: room_id.clone(),
                focus: Focus::Event {
                    event_id: event_id.clone(),
                },
                show_hidden: false,
            },
        )
        .await;
    let around = ui
        .wait(
            focused,
            "the rows around the message, ignored ones too",
            |r| {
                let rows = shown(&r.list);
                (rows.iter().any(|(_, body)| body == &middle.1)
                    && rows.iter().any(|(_, body)| body.starts_with("ignored")))
                .then_some(rows)
            },
        )
        .await;
    ui.unsubscribe(timeline);
    ui.pump(std::time::Duration::from_secs(2)).await;
    let focused_cleared = ui.replica(focused).cleared;
    ui.request::<p::UserIgnore>(
        Some(&reader),
        UsersParams {
            user_ids: vec![ignored.user_id.clone()],
        },
    )
    .await;
    let around_kept: Vec<(String, String)> = around
        .iter()
        .filter(|(_, body)| !body.starts_with("ignored"))
        .cloned()
        .collect();
    let now = ui
        .wait(focused, "the ignored rows gone around the message", |r| {
            let rows = shown(&r.list);
            rows.iter()
                .all(|(_, body)| !body.starts_with("ignored"))
                .then_some(rows)
        })
        .await;
    ui.pump(std::time::Duration::from_secs(2)).await;
    assert_eq!(now, around_kept, "the other rows stay, with their IDs");
    assert_eq!(shown(&ui.replica(focused).list), around_kept);
    assert_eq!(
        ui.replica(focused).cleared,
        focused_cleared,
        "the focused timeline was cleared"
    );
    ui.request::<p::UserUnignore>(
        Some(&reader),
        UsersParams {
            user_ids: vec![ignored.user_id.clone()],
        },
    )
    .await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Every read of an encrypted direct chat takes its count to nothing at
/// once: the open room read at its end, Mark as Read, and a read on another
/// device of the account. So it is where the newest event is a reaction, and
/// after a sync that skipped part of what came in.
#[tokio::test(flavor = "multi_thread")]
async fn every_read_of_a_direct_chat_clears_its_count_at_once() {
    // As long as a sync or two and the homeserver's answer take, and well
    // short of the next time the homeserver's counts are asked for.
    const AT_ONCE: std::time::Duration = std::time::Duration::from_secs(4);
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(
        accounts.len() >= GAP_ACCOUNTS.end,
        "this test needs accounts {GAP_ACCOUNTS:?}"
    );
    let friend_dir = data_dir("dm-read-friend");
    let friend_backend = start(&friend_dir).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, &accounts[GAP_ACCOUNTS.start]).await;
    let dir = data_dir("dm-read");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &homeserver, &accounts[GAP_ACCOUNTS.start + 1]).await;
    let elsewhere = OtherClient::login(&homeserver, &accounts[GAP_ACCOUNTS.start + 1]).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), super::Empty {}).await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&friend),
            CreateRoomParams {
                request: json!({
                    "is_direct": true,
                    "invite": [me],
                    "preset": "trusted_private_chat",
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
    ui.wait(rooms, "the invite", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.request::<p::RoomJoin>(
        Some(&me),
        JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    ui.wait(rooms, "the direct chat joined", |r| {
        let room = r.keyed.get(&room_id)?;
        (room["membership"] == "joined" && room["isDirect"] == true && room["encrypted"] == true)
            .then_some(())
    })
    .await;
    super::joined_in_list(&mut there, &friend, &room_id).await;
    let theirs = there
        .subscribe::<p::Timeline>(Some(&friend), live_timeline(&room_id))
        .await;
    there
        .wait(theirs, "the other joined", |r| {
            r.list
                .iter()
                .any(|item| item["body"]["t"] == "membership" && item["body"]["userId"] == *me)
                .then_some(())
        })
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let total = |unread: &Value| {
        ["messages", "notifications", "mentions"]
            .iter()
            .map(|key| unread[*key].as_u64().unwrap_or_default())
            .sum::<u64>()
    };

    for away in [false, true] {
        for read in ["at its end", "Mark as Read", "another device"] {
            let what = format!("{read}, away: {away}");
            if away {
                backend.set_background(true);
                let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
                while std::time::Instant::now() < until {
                    ui.pump(std::time::Duration::from_millis(200)).await;
                }
            }
            let mut last = String::new();
            for index in 0..if away { 30 } else { 2 } {
                last = format!("{what} {index}");
                there
                    .request::<p::TimelineSend>(
                        Some(&friend),
                        SendParams {
                            room_id: room_id.clone(),
                            focus: Focus::Live,
                            show_hidden: false,
                            content: json!({ "msgtype": "m.text", "body": last }),
                            event_type: None,
                            reply_to: None,
                            txn_id: None,
                        },
                    )
                    .await;
            }
            let target = there
                .wait(theirs, "the last message sent", |r| {
                    messages(&r.list)
                        .iter()
                        .find(|(_, body)| *body == last)
                        .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
                })
                .await;
            let reaction = there
                .request::<p::RawRequest>(
                    Some(&friend),
                    super::RawRequestParams {
                        method: "PUT".to_owned(),
                        path: format!(
                            "/_matrix/client/v3/rooms/{room_id}/send/m.reaction/test-raw-dm-read-{}-{}",
                            std::process::id(),
                            what.replace([' ', ',', ':'], "")
                        ),
                        query: None,
                        body: Some(json!({ "m.relates_to": {
                            "rel_type": "m.annotation", "event_id": target, "key": "\u{1f44d}",
                        } })),
                    },
                )
                .await;
            let newest = reaction["event_id"].as_str().unwrap().to_owned();
            if away {
                backend.set_background(false);
            }
            ui.wait(timeline, "the last message and its reaction", |r| {
                messages(&r.list)
                    .iter()
                    .any(|(item, body)| {
                        *body == last
                            && item["reactions"]
                                .as_array()
                                .is_some_and(|reactions| !reactions.is_empty())
                    })
                    .then_some(())
            })
            .await;
            ui.wait(rooms, "the chat to show as unread", |r| {
                let unread = &r.keyed.get(&room_id)?["unread"];
                (total(unread) > 0 && unread["dot"] == true).then_some(())
            })
            .await;

            match read {
                "at its end" => {
                    ui.request::<p::TimelineMarkRead>(
                        Some(&me),
                        MarkReadParams {
                            room_id: room_id.clone(),
                            focus: Focus::Live,
                            show_hidden: false,
                            private: false,
                            up_to: Some(target),
                            seen_ago: None,
                        },
                    )
                    .await;
                }
                "Mark as Read" => {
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
                }
                _ => {
                    json_of(
                        elsewhere
                            .http
                            .post(format!(
                                "{homeserver}/_matrix/client/v3/rooms/{room_id}/read_markers"
                            ))
                            .bearer_auth(&elsewhere.token)
                            .header("Content-Type", "application/json")
                            .body(json!({ "m.fully_read": newest, "m.read": newest }).to_string())
                            .send()
                            .await
                            .expect("the other device reads"),
                    )
                    .await;
                }
            }
            let from = std::time::Instant::now();
            let clear = |r: &super::support::Replica| {
                r.keyed
                    .get(&room_id)
                    .map(|room| &room["unread"])
                    .is_some_and(|unread| total(unread) == 0 && unread["dot"] == false)
            };
            while !clear(ui.replica(rooms)) {
                let unread = &ui.replica(rooms).keyed[&room_id]["unread"];
                assert!(from.elapsed() < AT_ONCE, "still unread ({what}): {unread}");
                ui.pump(std::time::Duration::from_millis(100)).await;
            }
            eprintln!("read {what}: clear after {:?}", from.elapsed());
            // It stays clear, also once the homeserver counted again.
            let until = std::time::Instant::now() + std::time::Duration::from_secs(12);
            while std::time::Instant::now() < until {
                ui.pump(std::time::Duration::from_millis(500)).await;
                let replica = ui.replica(rooms);
                assert!(
                    clear(replica),
                    "unread again ({what}): {}",
                    replica.keyed[&room_id]["unread"]
                );
            }
        }
    }

    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&friend_dir);
}
