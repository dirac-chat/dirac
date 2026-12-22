//! A thread knows the replies a sync skipped: an open one loads them in
//! place, one opened later has them, and what its root and the list of
//! threads say of it keeps up.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use super::{
    Focus, OtherClient, PATIENCE, Proxy, TimelineParams, Ui, Value, Verdict, data_dir, json,
    json_of, live, live_timeline, login, messages, p, start, summary_text, tokio,
};
use dirac_protocol::{
    rooms::{CreateRoomParams, JoinParams, RoomParams},
    timeline::{FillGapParams, SendParams},
};

/// The accounts only these tests use: the writer, the reader, and the writer
/// of the encrypted room. Each test has a room and a device of the reader's of
/// its own.
const THREAD_GAP_ACCOUNTS: std::ops::Range<usize> = 69..72;

/// More than a sync brings back.
const AWAY: usize = 40;

/// Someone who writes past any backend.
struct Writer {
    client: OtherClient,
    sent: usize,
}

impl Writer {
    async fn put(&mut self, room_id: &str, kind: &str, content: Value) -> String {
        self.sent += 1;
        let txn = format!("thread-gap-{}-{}", std::process::id(), self.sent);
        json_of(
            self.client
                .http
                .put(format!(
                    "{}/_matrix/client/v3/rooms/{room_id}/send/{kind}/{txn}",
                    self.client.homeserver
                ))
                .bearer_auth(&self.client.token)
                .header("Content-Type", "application/json")
                .body(content.to_string())
                .send()
                .await
                .expect("the writer can send"),
        )
        .await["event_id"]
            .as_str()
            .expect("an event ID")
            .to_owned()
    }

    async fn say(&mut self, room_id: &str, text: &str) -> String {
        self.put(
            room_id,
            "m.room.message",
            json!({ "msgtype": "m.text", "body": text }),
        )
        .await
    }

    async fn reply(&mut self, room_id: &str, root: &str, text: &str) -> String {
        self.put(
            room_id,
            "m.room.message",
            json!({
                "msgtype": "m.text", "body": text,
                "m.relates_to": { "rel_type": "m.thread", "event_id": root },
            }),
        )
        .await
    }
}

impl Writer {
    async fn redact(&mut self, room_id: &str, event_id: &str) {
        self.sent += 1;
        let txn = format!("thread-gap-{}-{}", std::process::id(), self.sent);
        json_of(
            self.client
                .http
                .put(format!(
                    "{}/_matrix/client/v3/rooms/{room_id}/redact/{event_id}/{txn}",
                    self.client.homeserver
                ))
                .bearer_auth(&self.client.token)
                .header("Content-Type", "application/json")
                .body("{}")
                .send()
                .await
                .expect("the writer can delete"),
        )
        .await;
    }
}

fn accounts_of(accounts: &[super::TestAccount]) -> &[super::TestAccount] {
    assert!(
        accounts.len() >= THREAD_GAP_ACCOUNTS.end,
        "these tests need accounts {THREAD_GAP_ACCOUNTS:?}"
    );
    &accounts[THREAD_GAP_ACCOUNTS]
}

/// What a timeline shows: (item ID, message text), oldest first.
fn shown(list: &[Value]) -> Vec<(String, String)> {
    messages(list)
        .into_iter()
        .map(|(item, body)| (item["id"].as_str().unwrap().to_owned(), body.to_owned()))
        .collect()
}

fn texts(list: &[Value]) -> Vec<String> {
    shown(list).into_iter().map(|(_, body)| body).collect()
}

fn thread_of(room_id: &str, root: &str) -> TimelineParams {
    TimelineParams {
        room_id: room_id.to_owned(),
        focus: Focus::Thread {
            root_id: root.to_owned(),
        },
        show_hidden: false,
    }
}

/// Makes a room as `writer` with `reader` in it, and gives its ID.
async fn room_with(ui: &mut Ui, reader: &str, writer: &Writer, rooms: u32) -> String {
    let client = &writer.client;
    let created = json_of(
        client
            .http
            .post(format!(
                "{}/_matrix/client/v3/createRoom",
                client.homeserver
            ))
            .bearer_auth(&client.token)
            .header("Content-Type", "application/json")
            .body(
                json!({ "name": "Thread gap", "preset": "private_chat", "invite": [reader] })
                    .to_string(),
            )
            .send()
            .await
            .expect("the writer can create a room"),
    )
    .await;
    let room_id = created["room_id"].as_str().expect("a room ID").to_owned();
    ui.wait(rooms, "the invite", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    join(ui, reader, rooms, &room_id).await;
    room_id
}

async fn join(ui: &mut Ui, reader: &str, rooms: u32, room_id: &str) {
    ui.request::<p::RoomJoin>(
        Some(reader),
        JoinParams {
            id_or_alias: room_id.to_owned(),
            via: vec![],
        },
    )
    .await;
    ui.wait(rooms, "the room joined", |r| {
        (r.keyed.get(room_id)?["membership"] == "joined").then_some(())
    })
    .await;
}

/// Loads the room's own timeline until a thread's root shows: what a sync
/// skipped, as the client does where the gap comes into view, and then what is
/// before everything loaded.
async fn page_to_root(ui: &mut Ui, reader: &str, room_id: &str, open: &Open) {
    for _ in 0..20 {
        if ui
            .replica(open.timeline)
            .list
            .iter()
            .any(|item| item["eventId"] == *open.root)
        {
            return;
        }
        let gap = ui
            .replica(open.timeline)
            .list
            .iter()
            .find(|item| item["gapBefore"] == true)
            .and_then(|item| item["eventId"].as_str().map(str::to_owned));
        if let Some(event_id) = gap {
            ui.request::<p::TimelineFillGap>(
                Some(reader),
                FillGapParams {
                    room_id: room_id.to_owned(),
                    focus: Focus::Live,
                    show_hidden: false,
                    event_id,
                    after: false,
                    count: 50,
                },
            )
            .await;
            ui.pump_for(Duration::from_millis(200)).await;
            continue;
        }
        ui.request::<p::TimelinePaginate>(
            Some(reader),
            super::PaginateParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                dir: super::Direction::Back,
                count: 50,
            },
        )
        .await;
        ui.pump_for(Duration::from_millis(200)).await;
    }
    panic!("the thread's root does not show in the room");
}

/// Loads what the syncs skipped of the room, as the client does where the gaps
/// come into view: every reply of the thread is unread then, by its list.
async fn all_unread(ui: &mut Ui, reader: &str, room_id: &str, open: &Open, replies: usize) {
    for _ in 0..20 {
        let gap = ui
            .replica(open.timeline)
            .list
            .iter()
            .find(|item| item["gapBefore"] == true)
            .and_then(|item| item["eventId"].as_str().map(str::to_owned));
        let Some(event_id) = gap else { break };
        ui.request::<p::TimelineFillGap>(
            Some(reader),
            FillGapParams {
                room_id: room_id.to_owned(),
                focus: Focus::Live,
                show_hidden: false,
                event_id,
                after: false,
                count: 50,
            },
        )
        .await;
        ui.pump_for(Duration::from_millis(200)).await;
    }
    let replies = u64::try_from(replies).unwrap();
    ui.wait(open.threads, "every reply unread", |r| {
        (listed(r, &open.root)?.1 == replies).then_some(())
    })
    .await;
}

/// Loads an open thread back to its root.
async fn page_to_start(ui: &mut Ui, reader: &str, room_id: &str, root: &str) {
    for _ in 0..10 {
        let page = ui
            .request::<p::TimelinePaginate>(
                Some(reader),
                super::PaginateParams {
                    room_id: room_id.to_owned(),
                    focus: Focus::Thread {
                        root_id: root.to_owned(),
                    },
                    show_hidden: false,
                    dir: super::Direction::Back,
                    count: 50,
                },
            )
            .await;
        if page.reached_end {
            return;
        }
    }
    panic!("the thread's start was not reached");
}

/// What the room's own timeline says below a thread's root: how many replies
/// and the latest.
fn chip(list: &[Value], root: &str) -> Option<(u64, String)> {
    let item = list.iter().find(|item| item["eventId"] == root)?;
    let summary = item.get("threadSummary")?;
    Some((
        summary["count"].as_u64()?,
        summary_text(&summary["latest"]["event"])
            .unwrap_or("-")
            .to_owned(),
    ))
}

/// What the list of the room's threads says of one: its latest reply and how
/// many are unread.
fn listed(threads: &super::Replica, root: &str) -> Option<(String, u64)> {
    let thread = threads.keyed.get(root)?;
    Some((
        summary_text(&thread["latest"]).unwrap_or("-").to_owned(),
        thread["unread"]["messages"].as_u64().unwrap_or_default(),
    ))
}

/// The streams of a room with a thread open beside it.
struct Open {
    root: String,
    panel: Option<u32>,
    timeline: u32,
    threads: u32,
}

/// Follows the streams until everything the thread has shows everywhere, and
/// some of its replies as unread (`all_unread`: those the room has loaded), and
/// gives what was seen on the way, with the times: for the report, and for a
/// failure's message.
async fn settle(ui: &mut Ui, open: &Open, expected: &[String], within: Duration) -> Vec<String> {
    let started = Instant::now();
    let mut log: Vec<String> = Vec::new();
    let mut last = String::new();
    loop {
        ui.pump(Duration::from_millis(50)).await;
        let panel = open.panel.map(|panel| texts(&ui.replica(panel).list));
        let marks = open.panel.map_or(0, |panel| {
            ui.replica(panel)
                .list
                .iter()
                .filter(|item| item["gapBefore"] == true || item["gapAfter"] == true)
                .count()
        });
        let chip = chip(&ui.replica(open.timeline).list, &open.root);
        let listed = listed(ui.replica(open.threads), &open.root);
        let newest = expected.last().expect("replies");
        let replies = u64::try_from(expected.len() - 1).unwrap();
        let state = format!(
            "panel {:?} of {}, marks {marks}, chip {chip:?}, list {listed:?}",
            panel.as_ref().map(Vec::len),
            expected.len(),
        );
        if state != last {
            log.push(format!("{:>6} ms: {state}", started.elapsed().as_millis()));
            last = state;
        }
        if panel.as_ref().is_none_or(|panel| panel == expected)
            && marks == 0
            && chip.as_ref() == Some(&(replies, newest.clone()))
            && listed
                .as_ref()
                .is_some_and(|(latest, unread)| latest == newest && (1..=replies).contains(unread))
        {
            return log;
        }
        if started.elapsed() > within {
            let missing: Vec<&String> = panel.as_ref().map_or_else(Vec::new, |panel| {
                expected
                    .iter()
                    .filter(|text| !panel.contains(text))
                    .collect()
            });
            panic!(
                "after {within:?} the thread still misses {} ({:?}…):\n{}",
                missing.len(),
                missing.first(),
                log.join("\n")
            );
        }
    }
}

/// Away for longer than a sync reaches.
async fn leave(ui: &mut Ui, backend: &super::Backend) {
    backend.set_background(true);
    ui.pump_for(Duration::from_secs(2)).await;
}

/// The room of a test: a thread with a few replies, and messages after it.
struct Scene {
    backend: super::Backend,
    ui: Ui,
    reader: String,
    writer: Writer,
    room_id: String,
    open: Open,
    /// The thread's messages, its root first.
    said: Vec<String>,
}

impl Scene {
    async fn new(dir: &std::path::PathBuf, url: &str, homeserver: &str) -> Self {
        let (_, accounts) = live().expect("asked for before");
        let accounts = accounts_of(&accounts);
        let mut writer = Writer {
            client: OtherClient::login(homeserver, &accounts[0]).await,
            sent: 0,
        };
        let backend = start(dir).await;
        let mut ui = Ui::connect(&backend);
        let reader = login(&mut ui, url, &accounts[1]).await;
        let rooms = ui
            .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
            .await;
        let room_id = room_with(&mut ui, &reader, &writer, rooms).await;
        let root = writer.say(&room_id, "the root").await;
        let mut said = vec!["the root".to_owned()];
        for index in 0..5 {
            let text = format!("before {index}");
            writer.reply(&room_id, &root, &text).await;
            said.push(text);
        }
        let timeline = ui
            .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
            .await;
        let threads = ui
            .subscribe::<p::Threads>(
                Some(&reader),
                RoomParams {
                    room_id: room_id.clone(),
                },
            )
            .await;
        let panel = ui
            .subscribe::<p::Timeline>(Some(&reader), thread_of(&room_id, &root))
            .await;
        page_to_start(&mut ui, &reader, &room_id, &root).await;
        let open = Open {
            root,
            panel: Some(panel),
            timeline,
            threads,
        };
        settle(&mut ui, &open, &said, Duration::from_secs(30)).await;
        all_unread(&mut ui, &reader, &room_id, &open, said.len() - 1).await;
        Self {
            backend,
            ui,
            reader,
            writer,
            room_id,
            open,
            said,
        }
    }

    /// Writes `AWAY` replies with messages of the room between them, then
    /// `after` messages of the room.
    async fn write_away(&mut self, after: usize) {
        for index in 0..AWAY {
            let text = format!("away {index}");
            self.writer
                .reply(&self.room_id, &self.open.root, &text)
                .await;
            self.said.push(text);
            if index % 2 == 0 {
                self.writer
                    .say(&self.room_id, &format!("beside {index}"))
                    .await;
            }
        }
        for index in 0..after {
            self.writer
                .say(&self.room_id, &format!("later {index}"))
                .await;
        }
    }

    async fn end(self, dir: &std::path::PathBuf) {
        drop(self.ui);
        self.backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// An open thread gets what a sync skipped, though the sync brings none of
/// its replies: in place, with the rows it showed kept. What its root says of
/// it and the list of threads follow.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_thread_gets_the_replies_a_sync_skipped() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("thread-gap-silent");
    let mut scene = Scene::new(&dir, &homeserver, &homeserver).await;
    let panel = scene.open.panel.unwrap();
    let before = shown(&scene.ui.replica(panel).list);
    let cleared = scene.ui.replica(panel).cleared;
    leave(&mut scene.ui, &scene.backend).await;
    scene.write_away(25).await;
    scene.backend.set_background(false);
    let log = settle(
        &mut scene.ui,
        &scene.open,
        &scene.said,
        Duration::from_secs(40),
    )
    .await;
    eprintln!("no reply in the sync:\n{}", log.join("\n"));
    assert_eq!(
        shown(&scene.ui.replica(panel).list)[..before.len()],
        before[..],
        "the rows shown before stay"
    );
    assert_eq!(
        scene.ui.replica(panel).cleared,
        cleared,
        "the thread was cleared"
    );
    all_unread(
        &mut scene.ui,
        &scene.reader,
        &scene.room_id,
        &scene.open,
        scene.said.len() - 1,
    )
    .await;
    scene.end(&dir).await;
}

/// The same where the sync does bring the thread's newest replies, with the
/// ones it skipped before them.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_thread_gets_the_replies_skipped_before_its_newest() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("thread-gap-inner");
    let mut scene = Scene::new(&dir, &homeserver, &homeserver).await;
    let panel = scene.open.panel.unwrap();
    let before = shown(&scene.ui.replica(panel).list);
    let cleared = scene.ui.replica(panel).cleared;
    leave(&mut scene.ui, &scene.backend).await;
    scene.write_away(0).await;
    scene.backend.set_background(false);
    let log = settle(
        &mut scene.ui,
        &scene.open,
        &scene.said,
        Duration::from_secs(40),
    )
    .await;
    eprintln!("replies in the sync:\n{}", log.join("\n"));
    assert_eq!(
        shown(&scene.ui.replica(panel).list)[..before.len()],
        before[..],
        "the rows shown before stay"
    );
    assert_eq!(
        scene.ui.replica(panel).cleared,
        cleared,
        "the thread was cleared"
    );
    all_unread(
        &mut scene.ui,
        &scene.reader,
        &scene.room_id,
        &scene.open,
        scene.said.len() - 1,
    )
    .await;
    scene.end(&dir).await;
}

/// A thread opened only after the sync that skipped its replies has them,
/// and so it has after a restart.
#[tokio::test(flavor = "multi_thread")]
async fn a_thread_opened_after_a_gap_has_every_reply() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("thread-gap-later");
    let mut scene = Scene::new(&dir, &homeserver, &homeserver).await;
    for restart in [false, true] {
        // Closed while the replies are skipped.
        let panel = scene.open.panel.take().unwrap();
        scene.ui.unsubscribe(panel);
        if restart {
            let Scene {
                backend,
                ui,
                reader,
                mut writer,
                room_id,
                open,
                mut said,
            } = scene;
            drop(ui);
            backend.shutdown().await;
            for index in 0..AWAY {
                let text = format!("stopped {index}");
                writer.reply(&room_id, &open.root, &text).await;
                said.push(text);
            }
            for index in 0..25 {
                writer.say(&room_id, &format!("much later {index}")).await;
            }
            let backend = start(&dir).await;
            let mut ui = Ui::connect(&backend);
            let rooms = ui
                .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
                .await;
            ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
                .await;
            let timeline = ui
                .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
                .await;
            let threads = ui
                .subscribe::<p::Threads>(
                    Some(&reader),
                    RoomParams {
                        room_id: room_id.clone(),
                    },
                )
                .await;
            scene = Scene {
                backend,
                ui,
                reader,
                writer,
                room_id,
                open: Open {
                    timeline,
                    threads,
                    ..open
                },
                said,
            };
        } else {
            leave(&mut scene.ui, &scene.backend).await;
            scene.write_away(25).await;
            scene.backend.set_background(false);
        }
        // The sync is in.
        let newest = if restart { "much later 24" } else { "later 24" };
        scene
            .ui
            .wait(scene.open.timeline, "the newest message", |r| {
                texts(&r.list)
                    .iter()
                    .any(|text| text == newest)
                    .then_some(())
            })
            .await;
        page_to_root(&mut scene.ui, &scene.reader, &scene.room_id, &scene.open).await;
        let panel = scene
            .ui
            .subscribe::<p::Timeline>(
                Some(&scene.reader),
                thread_of(&scene.room_id, &scene.open.root),
            )
            .await;
        scene.open.panel = Some(panel);
        // It opens on its newest replies: the rest is above them.
        page_to_start(
            &mut scene.ui,
            &scene.reader,
            &scene.room_id,
            &scene.open.root,
        )
        .await;
        let log = settle(
            &mut scene.ui,
            &scene.open,
            &scene.said,
            Duration::from_secs(40),
        )
        .await;
        eprintln!("opened after, restart {restart}:\n{}", log.join("\n"));
        all_unread(
            &mut scene.ui,
            &scene.reader,
            &scene.room_id,
            &scene.open,
            scene.said.len() - 1,
        )
        .await;
    }
    scene.end(&dir).await;
}

/// While the replies a sync skipped cannot be loaded, the open thread keeps
/// its rows and says where replies may be missing. They load when the user
/// asks again.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_thread_says_so_while_skipped_replies_cannot_be_loaded() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let refusing = Arc::new(AtomicBool::new(false));
    let refuses = refusing.clone();
    let proxy = Proxy::start(&homeserver, move |request| {
        if request.path.contains("/relations/") && refuses.load(Ordering::SeqCst) {
            return Verdict::Answer(403, json!({ "errcode": "M_FORBIDDEN", "error": "not now" }));
        }
        Verdict::Forward
    })
    .await;
    let dir = data_dir("thread-gap-refused");
    let mut scene = Scene::new(&dir, &proxy.url, &homeserver).await;
    let panel = scene.open.panel.unwrap();
    let before = shown(&scene.ui.replica(panel).list);
    let cleared = scene.ui.replica(panel).cleared;
    leave(&mut scene.ui, &scene.backend).await;
    scene.write_away(25).await;
    refusing.store(true, Ordering::SeqCst);
    scene.backend.set_background(false);
    let marked = |list: &[Value]| -> Vec<String> {
        list.iter()
            .filter(|item| item["gapAfter"] == true)
            .map(|item| item["eventId"].as_str().expect("an event ID").to_owned())
            .collect()
    };
    let at = scene
        .ui
        .wait(panel, "the missing replies marked", |r| {
            marked(&r.list).pop()
        })
        .await;
    let started = Instant::now();
    while started.elapsed() < Duration::from_secs(4) {
        scene.ui.pump(Duration::from_millis(50)).await;
        let list = &scene.ui.replica(panel).list;
        assert_eq!(shown(list), before, "the rows shown stay");
        assert_eq!(
            marked(list),
            std::slice::from_ref(&at),
            "the gap stays marked"
        );
    }
    assert_eq!(
        scene
            .ui
            .replica(panel)
            .list
            .iter()
            .find(|item| item["eventId"] == *at)
            .and_then(|item| item["body"]["content"]["body"].as_str()),
        Some("before 4"),
        "the gap is after the newest reply shown"
    );
    let fill = FillGapParams {
        room_id: scene.room_id.clone(),
        focus: Focus::Thread {
            root_id: scene.open.root.clone(),
        },
        show_hidden: false,
        event_id: at,
        after: true,
        count: 50,
    };
    scene
        .ui
        .try_request::<p::TimelineFillGap>(Some(&scene.reader), fill.clone())
        .await
        .expect_err("the homeserver refuses the replies");
    refusing.store(false, Ordering::SeqCst);
    scene
        .ui
        .request::<p::TimelineFillGap>(Some(&scene.reader), fill)
        .await;
    let log = settle(
        &mut scene.ui,
        &scene.open,
        &scene.said,
        Duration::from_secs(40),
    )
    .await;
    eprintln!("after a refusal:\n{}", log.join("\n"));
    assert_eq!(
        shown(&scene.ui.replica(panel).list)[..before.len()],
        before[..],
        "the rows shown before stay"
    );
    assert_eq!(
        scene.ui.replica(panel).cleared,
        cleared,
        "the thread was cleared"
    );
    all_unread(
        &mut scene.ui,
        &scene.reader,
        &scene.room_id,
        &scene.open,
        scene.said.len() - 1,
    )
    .await;
    scene.end(&dir).await;
}

/// A thread whose root the sync skipped too shows whole, in the list of
/// threads, under its root and opened. And a thread closed over two syncs
/// that each skipped replies has those of both.
#[tokio::test(flavor = "multi_thread")]
async fn a_thread_that_started_while_away_shows_whole() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("thread-gap-root");
    let mut scene = Scene::new(&dir, &homeserver, &homeserver).await;
    let panel = scene.open.panel.take().unwrap();
    scene.ui.unsubscribe(panel);
    leave(&mut scene.ui, &scene.backend).await;
    let late = scene.writer.say(&scene.room_id, "the late root").await;
    let mut late_said = vec!["the late root".to_owned()];
    for index in 0..8 {
        let text = format!("late {index}");
        scene.writer.reply(&scene.room_id, &late, &text).await;
        late_said.push(text);
    }
    scene.write_away(25).await;
    scene.backend.set_background(false);
    scene
        .ui
        .wait(scene.open.timeline, "the newest message", |r| {
            texts(&r.list)
                .iter()
                .any(|text| text == "later 24")
                .then_some(())
        })
        .await;
    // Away again, with the first thread's replies of the first time not asked
    // for: it was closed.
    leave(&mut scene.ui, &scene.backend).await;
    for index in 0..AWAY {
        let text = format!("again {index}");
        scene
            .writer
            .reply(&scene.room_id, &scene.open.root, &text)
            .await;
        scene.said.push(text);
    }
    for index in 0..25 {
        scene
            .writer
            .say(&scene.room_id, &format!("at last {index}"))
            .await;
    }
    scene.backend.set_background(false);
    scene
        .ui
        .wait(scene.open.timeline, "the newest message again", |r| {
            texts(&r.list)
                .iter()
                .any(|text| text == "at last 24")
                .then_some(())
        })
        .await;
    let said = scene.said.clone();
    let mut open = Open { ..scene.open };
    for (root, expected) in [(late, late_said), (open.root.clone(), said)] {
        open.root = root;
        page_to_root(&mut scene.ui, &scene.reader, &scene.room_id, &open).await;
        open.panel = Some(
            scene
                .ui
                .subscribe::<p::Timeline>(
                    Some(&scene.reader),
                    thread_of(&scene.room_id, &open.root),
                )
                .await,
        );
        // What is further up than the screenful that loads by itself, as the
        // client does where a gap's row comes into view.
        for _ in 0..4 {
            let panel = scene.ui.replica(open.panel.unwrap());
            let Some(event_id) = panel
                .list
                .iter()
                .find(|item| item["gapBefore"] == true)
                .and_then(|item| item["eventId"].as_str().map(str::to_owned))
            else {
                scene.ui.pump_for(Duration::from_millis(500)).await;
                continue;
            };
            scene
                .ui
                .request::<p::TimelineFillGap>(
                    Some(&scene.reader),
                    FillGapParams {
                        room_id: scene.room_id.clone(),
                        focus: Focus::Thread {
                            root_id: open.root.clone(),
                        },
                        show_hidden: false,
                        event_id,
                        after: false,
                        count: 50,
                    },
                )
                .await;
        }
        page_to_start(&mut scene.ui, &scene.reader, &scene.room_id, &open.root).await;
        let log = settle(&mut scene.ui, &open, &expected, Duration::from_secs(40)).await;
        eprintln!("{}:\n{}", expected[0], log.join("\n"));
        all_unread(
            &mut scene.ui,
            &scene.reader,
            &scene.room_id,
            &open,
            expected.len() - 1,
        )
        .await;
    }
    drop(scene.ui);
    scene.backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A thread of an encrypted room, written by another device of Dirac's: the
/// replies a sync skipped come in place, and can be read.
#[tokio::test(flavor = "multi_thread")]
async fn an_open_encrypted_thread_gets_the_replies_a_sync_skipped() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let accounts = accounts_of(&accounts);
    let writer_dir = data_dir("thread-gap-sealed-writer");
    let writer_backend = start(&writer_dir).await;
    let mut there = Ui::connect(&writer_backend);
    let writer = login(&mut there, &homeserver, &accounts[2]).await;
    let dir = data_dir("thread-gap-sealed");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &homeserver, &accounts[1]).await;
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    let room_id = there
        .request::<p::RoomCreate>(
            Some(&writer),
            CreateRoomParams {
                request: json!({
                    "name": "Sealed thread gap",
                    "preset": "private_chat",
                    "invite": [reader],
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
    join(&mut ui, &reader, rooms, &room_id).await;
    super::joined_in_list(&mut there, &writer, &room_id).await;
    let theirs = there
        .subscribe::<p::Timeline>(Some(&writer), live_timeline(&room_id))
        .await;
    there
        .wait(theirs, "the other joined", |r| {
            r.list
                .iter()
                .any(|item| item["body"]["t"] == "membership" && item["body"]["userId"] == *reader)
                .then_some(())
        })
        .await;
    let say = async |there: &mut Ui, focus: Focus, text: &str| {
        there
            .request::<p::TimelineSend>(
                Some(&writer),
                SendParams {
                    room_id: room_id.clone(),
                    focus,
                    show_hidden: false,
                    content: json!({ "msgtype": "m.text", "body": text }),
                    event_type: None,
                    reply_to: None,
                    txn_id: None,
                },
            )
            .await;
    };
    say(&mut there, Focus::Live, "the root").await;
    let root = there
        .wait(theirs, "the root sent", |r| {
            messages(&r.list)
                .iter()
                .find(|(_, body)| *body == "the root")
                .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
        })
        .await;
    let in_thread = Focus::Thread {
        root_id: root.clone(),
    };
    let their_panel = there
        .subscribe::<p::Timeline>(Some(&writer), thread_of(&room_id, &root))
        .await;
    let mut said = vec!["the root".to_owned()];
    for index in 0..5 {
        let text = format!("before {index}");
        say(&mut there, in_thread.clone(), &text).await;
        said.push(text);
    }
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&reader),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let panel = ui
        .subscribe::<p::Timeline>(Some(&reader), thread_of(&room_id, &root))
        .await;
    let sent = async |there: &mut Ui, sub: u32, text: &str| {
        there
            .until_within(Duration::from_secs(120), "the messages sent", |ui| {
                messages(&ui.replica(sub).list)
                    .iter()
                    .any(|(item, body)| *body == text && item["eventId"].is_string())
                    .then_some(())
            })
            .await;
    };
    sent(&mut there, their_panel, "before 4").await;
    page_to_start(&mut ui, &reader, &room_id, &root).await;
    let open = Open {
        root,
        panel: Some(panel),
        timeline,
        threads,
    };
    settle(&mut ui, &open, &said, Duration::from_secs(40)).await;
    let before = shown(&ui.replica(panel).list);
    let cleared = ui.replica(panel).cleared;

    leave(&mut ui, &backend).await;
    for index in 0..AWAY {
        let text = format!("away {index}");
        say(&mut there, in_thread.clone(), &text).await;
        said.push(text);
    }
    sent(&mut there, their_panel, said.last().unwrap()).await;
    for index in 0..25 {
        say(&mut there, Focus::Live, &format!("later {index}")).await;
    }
    sent(&mut there, theirs, "later 24").await;
    backend.set_background(false);
    let log = settle(&mut ui, &open, &said, Duration::from_secs(60)).await;
    eprintln!("encrypted:\n{}", log.join("\n"));
    assert_eq!(
        shown(&ui.replica(panel).list)[..before.len()],
        before[..],
        "the rows shown before stay"
    );
    assert_eq!(ui.replica(panel).cleared, cleared, "the thread was cleared");
    all_unread(&mut ui, &reader, &room_id, &open, said.len() - 1).await;

    drop(ui);
    drop(there);
    backend.shutdown().await;
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
}

/// The list of a room's threads comes by itself, and reads as the threads do
/// now, where the homeserver could not be asked at first: a device new to the
/// room, in which nothing else happens.
#[tokio::test(flavor = "multi_thread")]
async fn a_list_of_threads_that_could_not_be_asked_for_comes_by_itself() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let accounts = accounts_of(&accounts);
    let mut writer = Writer {
        client: OtherClient::login(&homeserver, &accounts[0]).await,
        sent: 0,
    };
    let first_dir = data_dir("thread-list-failed-first");
    let first = start(&first_dir).await;
    let mut ui = Ui::connect(&first);
    let reader = login(&mut ui, &homeserver, &accounts[1]).await;
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    let room_id = room_with(&mut ui, &reader, &writer, rooms).await;
    drop(ui);
    first.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);

    let edit = |of: &str, text: &str| {
        json!({
            "msgtype": "m.text", "body": format!("* {text}"),
            "m.new_content": { "msgtype": "m.text", "body": text },
            "m.relates_to": { "rel_type": "m.replace", "event_id": of },
        })
    };
    let root = writer.say(&room_id, "a question").await;
    let answer = writer.reply(&room_id, &root, "an answer").await;
    for (of, text) in [
        (&root, "a question, edited"),
        (&answer, "an answer, edited"),
    ] {
        writer.put(&room_id, "m.room.message", edit(of, text)).await;
    }
    // More than a new device loads by itself, so that only the homeserver's
    // list tells of the thread.
    for index in 0..4 * AWAY {
        writer.say(&room_id, &format!("later {index}")).await;
    }

    // From the first time each is asked, for a while: the list is refused as
    // by a homeserver that restarts, and the edits are lost on the way.
    const FAILING: Duration = Duration::from_secs(5);
    let since: Arc<std::sync::Mutex<[Option<Instant>; 2]>> = Default::default();
    let failed = Arc::new([AtomicBool::new(false), AtomicBool::new(false)]);
    let fails = failed.clone();
    // Each of those requests, when and how it was answered, for a failure to
    // tell which was never asked again.
    let asks: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
    let asked = asks.clone();
    let opened = Instant::now();
    let proxy = Proxy::start(&homeserver, move |request| {
        let which = if request.path.ends_with("/threads") {
            0
        } else if request.path.contains("/relations/") && request.path.contains("m.replace") {
            1
        } else {
            return Verdict::Forward;
        };
        let began = *since.lock().unwrap()[which].get_or_insert_with(Instant::now);
        let failing = began.elapsed() <= FAILING;
        asked.lock().unwrap().push(format!(
            "{:?} {} {}",
            opened.elapsed(),
            request.path,
            if failing { "failed" } else { "forwarded" }
        ));
        if !failing {
            return Verdict::Forward;
        }
        fails[which].store(true, Ordering::SeqCst);
        if which == 0 {
            Verdict::Answer(
                400,
                json!({ "errcode": "M_UNKNOWN", "error": "not at the moment" }),
            )
        } else {
            Verdict::Drop
        }
    })
    .await;
    let dir = data_dir("thread-list-failed");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[1]).await;
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let threads = ui
        .subscribe::<p::Threads>(
            Some(&reader),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let started = Instant::now();
    let read = ui
        .done_within(PATIENCE, "the thread as it reads now", |ui| {
            let r = ui.replica(threads);
            let thread = r.keyed.get(&root)?;
            (r.complete
                && summary_text(&thread["root"]) == Some("a question, edited")
                && summary_text(&thread["latest"]) == Some("an answer, edited"))
            .then_some(())
        })
        .await;
    if read.is_none() {
        let r = ui.replica(threads);
        let thread = r.keyed.get(&root);
        panic!(
            "the thread does not read as it does now: complete {}, root {:?}, latest {:?} \
             (the answer is {answer}); asked: {:#?}",
            r.complete,
            thread.and_then(|thread| summary_text(&thread["root"])),
            thread.and_then(|thread| summary_text(&thread["latest"])),
            asks.lock().unwrap(),
        );
    }
    eprintln!(
        "the list came after {:?}; the list failed: {}, the edits failed: {}",
        started.elapsed(),
        failed[0].load(Ordering::SeqCst),
        failed[1].load(Ordering::SeqCst),
    );
    assert!(failed[0].load(Ordering::SeqCst), "the list was refused");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A reply that was deleted while the device was away reads as deleted once
/// it is back, though no sync tells of the deletion: one the open thread
/// showed, one that came and went while away, and one in a thread opened
/// later, also after a restart.
#[tokio::test(flavor = "multi_thread")]
async fn a_reply_deleted_in_what_a_sync_skipped_does_not_stay() {
    let Some((homeserver, _)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let dir = data_dir("thread-gap-deletion");
    let mut scene = Scene::new(&dir, &homeserver, &homeserver).await;
    let panel = scene.open.panel.unwrap();
    let id_of = |ui: &Ui, text: &str| {
        messages(&ui.replica(panel).list)
            .into_iter()
            .find(|(_, body)| *body == text)
            .and_then(|(item, _)| item["eventId"].as_str().map(str::to_owned))
            .expect("the reply shows")
    };
    let open_one = id_of(&scene.ui, "before 1");
    let later_one = id_of(&scene.ui, "before 3");
    let rows = scene.ui.replica(panel).list.len();

    // Deleted among what the sync skips, the thread open.
    leave(&mut scene.ui, &scene.backend).await;
    scene.writer.redact(&scene.room_id, &open_one).await;
    let room_id = scene.room_id.clone();
    let root = scene.open.root.clone();
    let short_lived = scene.writer.reply(&room_id, &root, "short-lived").await;
    scene.writer.redact(&room_id, &short_lived).await;
    scene.write_away(25).await;
    scene.backend.set_background(false);
    scene.said.retain(|text| text != "before 1");
    let log = gone(&mut scene.ui, panel, &scene.said, "before 1").await;
    eprintln!("deleted with the thread open:\n{log}");
    assert!(
        scene.ui.replica(panel).list.len() >= rows,
        "no row goes: a deleted reply keeps its place"
    );

    // Deleted with the thread closed and the app not running.
    scene.ui.unsubscribe(panel);
    let Scene {
        backend,
        ui,
        reader,
        mut writer,
        open,
        mut said,
        ..
    } = scene;
    drop(ui);
    backend.shutdown().await;
    writer.redact(&room_id, &later_one).await;
    for index in 0..AWAY {
        let text = format!("stopped {index}");
        writer.reply(&room_id, &open.root, &text).await;
        said.push(text);
    }
    said.retain(|text| text != "before 3");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    let panel = ui
        .subscribe::<p::Timeline>(Some(&reader), thread_of(&room_id, &open.root))
        .await;
    page_to_start(&mut ui, &reader, &room_id, &open.root).await;
    let log = gone(&mut ui, panel, &said, "before 3").await;
    eprintln!("deleted while the app was not running:\n{log}");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Follows an open thread until it shows `expected` and nothing else, and
/// gives how long the deleted reply still showed after the rest was there.
async fn gone(ui: &mut Ui, panel: u32, expected: &[String], deleted: &str) -> String {
    let started = Instant::now();
    let mut whole = None;
    loop {
        ui.pump(Duration::from_millis(50)).await;
        let shown = texts(&ui.replica(panel).list);
        if whole.is_none() && expected.iter().all(|text| shown.contains(text)) {
            whole = Some(started.elapsed());
        }
        if shown == expected {
            return format!(
                "every reply after {whole:?}, the deleted one gone after {:?}",
                started.elapsed()
            );
        }
        assert!(
            started.elapsed() < Duration::from_secs(40),
            "every reply after {whole:?}; the deleted one still shows: {}; shown {shown:?}",
            shown.iter().any(|text| text == deleted),
        );
    }
}

/// The list of a room's threads goes beyond the homeserver's first page: more
/// come as the UI asks, until all are there. A thread that was active last is
/// among the first whatever page the homeserver has it on (some list threads by
/// the message they start at), and so is what a sync skipped.
#[tokio::test(flavor = "multi_thread")]
async fn the_list_of_threads_goes_on_and_misses_no_active_one() {
    const THREADS: usize = 75;

    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let accounts = accounts_of(&accounts);
    let mut writer = Writer {
        client: OtherClient::login(&homeserver, &accounts[0]).await,
        sent: 0,
    };
    let first_dir = data_dir("thread-list-long-first");
    let first = start(&first_dir).await;
    let mut ui = Ui::connect(&first);
    let reader = login(&mut ui, &homeserver, &accounts[1]).await;
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    let room_id = room_with(&mut ui, &reader, &writer, rooms).await;
    drop(ui);
    first.shutdown().await;
    let _ = std::fs::remove_dir_all(&first_dir);

    let mut roots = Vec::new();
    for index in 0..THREADS {
        roots.push(writer.say(&room_id, &format!("question {index}")).await);
    }
    for (index, root) in roots.iter().enumerate() {
        writer
            .reply(&room_id, root, &format!("answer {index}"))
            .await;
    }
    // The oldest is answered once more, then nobody speaks in a thread for
    // longer than a new device loads by itself.
    writer.reply(&room_id, &roots[0], "a late answer").await;
    for index in 0..AWAY {
        writer.say(&room_id, &format!("later {index}")).await;
    }

    let dir = data_dir("thread-list-long");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &homeserver, &accounts[1]).await;
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
    ui.wait(rooms, "the room", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    let room = RoomParams {
        room_id: room_id.clone(),
    };
    ui.subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    let threads = ui
        .subscribe::<p::Threads>(Some(&reader), room.clone())
        .await;
    let latest = |r: &super::Replica, root: &str| {
        summary_text(&r.keyed.get(root)?["latest"]).map(str::to_owned)
    };
    let newest: Vec<&String> = roots.iter().rev().take(29).chain([&roots[0]]).collect();
    let started = Instant::now();
    ui.wait(threads, "the threads active last", |r| {
        (newest.iter().all(|root| r.keyed.contains_key(*root))
            && latest(r, &roots[0]).as_deref() == Some("a late answer"))
        .then_some(())
    })
    .await;
    let mut counts = vec![ui.replica(threads).keyed.len()];
    eprintln!("the first {} after {:?}", counts[0], started.elapsed());
    assert!(counts[0] < THREADS, "not all at once");
    assert!(!ui.replica(threads).complete, "more are to come");
    loop {
        let shown: Vec<String> = ui.replica(threads).keyed.keys().cloned().collect();
        let more = ui
            .request::<p::ThreadsMore>(Some(&reader), room.clone())
            .await;
        ui.pump_for(Duration::from_millis(200)).await;
        let now = ui.replica(threads);
        assert!(
            shown.iter().all(|root| now.keyed.contains_key(root)),
            "a thread went"
        );
        counts.push(now.keyed.len());
        if more.reached_end {
            break;
        }
        assert!(counts.len() < 8, "the end never comes: {counts:?}");
    }
    eprintln!("listed, ask after ask: {counts:?}");
    assert_eq!(ui.replica(threads).keyed.len(), THREADS);
    ui.wait(threads, "the list to be all there is", |r| {
        (r.complete && r.keyed.len() == THREADS).then_some(())
    })
    .await;

    // While away an old thread is answered and a new one starts.
    leave(&mut ui, &backend).await;
    writer
        .reply(&room_id, &roots[1], "answered while away")
        .await;
    let new = writer.say(&room_id, "asked while away").await;
    writer.reply(&room_id, &new, "and answered").await;
    for index in 0..2 * AWAY {
        writer.say(&room_id, &format!("much later {index}")).await;
    }
    backend.set_background(false);
    let started = Instant::now();
    ui.wait(threads, "what a sync skipped", |r| {
        (latest(r, &roots[1]).as_deref() == Some("answered while away")
            && latest(r, &new).as_deref() == Some("and answered"))
        .then_some(())
    })
    .await;
    eprintln!("what a sync skipped after {:?}", started.elapsed());
    assert_eq!(ui.replica(threads).keyed.len(), THREADS + 1);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
