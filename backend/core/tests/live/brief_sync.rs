//! The brief sync after pushes, against a real homeserver: what the pushes
//! told of, and what no push told of, is stored when the app opens.

use super::*;
// The apps' runtime, as for every test here (not the crate of the same name).
use super::push::{
    every_message, kept_tag, notifier, push_through, pushed, send, set_token, told,
    until_sync_state,
};
use super::{
    kept::{Writes, run_refused, say},
    tokio,
};
use dirac_core::push::{BriefSync, PushOutcome};
use std::sync::atomic::{AtomicBool, Ordering};

const BUDGET: std::time::Duration = std::time::Duration::from_secs(10);

/// What the reader's device asked, and how the way to its homeserver is.
#[derive(Default)]
struct Way {
    /// The homeserver cannot be reached.
    gone: AtomicBool,
    /// Nothing the room list's sync asks is answered.
    hangs: AtomicBool,
    /// Each sync request: its connection, whether it had a position, whether
    /// it kept the user offline.
    syncs: std::sync::Mutex<Vec<(String, bool, bool)>>,
}

async fn way_to(homeserver: &str) -> (Proxy, Arc<Way>) {
    let way = Arc::new(Way::default());
    let proxy = Proxy::start(homeserver, {
        let way = way.clone();
        move |request| {
            if way.gone.load(Ordering::SeqCst) {
                return Verdict::Drop;
            }
            if request.path.ends_with("/sync") {
                let connection = request.body["conn_id"].as_str().unwrap_or("classic");
                way.syncs.lock().unwrap().push((
                    connection.to_owned(),
                    request.query.contains("pos="),
                    request.query.contains("set_presence=offline"),
                ));
                if connection == "room-list" && way.hangs.load(Ordering::SeqCst) {
                    return Verdict::Hang;
                }
            }
            Verdict::Forward
        }
    })
    .await;
    (proxy, way)
}

async fn room(
    writer_ui: &mut Ui,
    writer: &str,
    reader_ui: &mut Ui,
    reader: &str,
    mut request: Value,
) -> String {
    request["invite"] = json!([reader]);
    let id = writer_ui
        .request::<p::RoomCreate>(Some(writer), CreateRoomParams { request })
        .await
        .room_id;
    super::push::join(reader_ui, reader, &id).await;
    joined_in_list(reader_ui, reader, &id).await;
    id
}

/// Opens the room and waits for these messages in it, in this order at its
/// end.
async fn reads(ui: &mut Ui, account: &str, room_id: &str, wanted: &[String], what: &str) {
    let timeline = ui
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    ui.wait(timeline, what, |r| {
        let bodies: Vec<&str> = messages(&r.list)
            .into_iter()
            .map(|(_, body)| body)
            .collect();
        bodies
            .ends_with(&wanted.iter().map(String::as_str).collect::<Vec<_>>())
            .then_some(())
    })
    .await;
    ui.unsubscribe(timeline);
}

/// Messages pushed while the app was in the background, and those of a room
/// no push told of, are in the stores after the brief sync: the app shows
/// them with the homeserver gone, its process there and started again. The
/// sync tells nothing by itself, marks nothing as read and shows nobody the
/// user as online.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_pushed_is_there_when_the_app_opens_without_the_homeserver() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (proxy, way) = way_to(&homeserver).await;
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let dir = data_dir("brief-reader");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[8]).await;
    let writer_dir = data_dir("brief-writer");
    let writer_backend = start(&writer_dir).await;
    let mut writer_ui = Ui::connect(&writer_backend);
    let writer = login(&mut writer_ui, &homeserver, &accounts[7]).await;

    let mut rooms = Vec::new();
    for name in ["Pushed", "Sealed", "Quiet"] {
        let mut request = if name == "Sealed" {
            super::push::encrypted()
        } else {
            json!({})
        };
        request["name"] = json!(name);
        rooms.push(room(&mut writer_ui, &writer, &mut ui, &reader, request).await);
    }
    let [plain, sealed, quiet] = &rooms[..] else {
        unreachable!()
    };
    ui.request::<p::NotificationsSetRules>(Some(&reader), every_message())
        .await;
    set_token(&mut ui, &reader, &format!("{run}-key")).await;
    let tag = kept_tag(&mut ui, &host, &reader).await;
    let mut n = notifier(&mut ui, &reader).await;
    super::push::until_sync(&mut ui, &reader, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &reader, "idle").await;

    let asked = way.syncs.lock().unwrap().len();
    let passed = proxy.lines("").len();
    let mut written = [Vec::new(), Vec::new(), Vec::new()];
    let mut news = Vec::new();
    for i in 1..=5 {
        for (which, room_id) in [quiet, plain, sealed].into_iter().enumerate() {
            let body = format!("message {i}");
            let event = send(
                &mut writer_ui,
                &writer,
                room_id,
                json!({ "msgtype": "m.text", "body": body }),
            )
            .await;
            written[which].push(body);
            if which > 0 {
                news.push((room_id.clone(), event));
            }
        }
    }
    for (room_id, event) in &news {
        assert_eq!(
            push_through(
                &backend,
                &mut ui,
                &mut [&mut n],
                pushed(&tag, room_id, event)
            )
            .await,
            PushOutcome::Notified
        );
    }
    let ours = [plain.as_str(), sealed.as_str(), quiet.as_str()];
    let said = told(ui.replica(n.told), &ours);
    assert_eq!(said.len(), news.len(), "each told once: {said:?}");
    let cleared = ui.replica(n.clears).values.len();

    let began = std::time::Instant::now();
    assert_eq!(
        backend.sync_briefly_within(tag.clone(), BUDGET).await,
        BriefSync::Completed
    );
    eprintln!("the brief sync took {:?}", began.elapsed());
    until_sync_state(&mut ui, &reader, "idle").await;
    ui.pump_for(std::time::Duration::from_secs(2)).await;
    assert_eq!(
        told(ui.replica(n.told), &ours),
        said,
        "the sync told something"
    );
    assert_eq!(
        ui.replica(n.clears).values.len(),
        cleared,
        "the sync took a notification down"
    );
    for (_, line) in &proxy.lines("")[passed..] {
        assert!(
            !["/receipt/", "/read_markers", "/presence/"]
                .iter()
                .any(|part| line.contains(part)),
            "from the background: {line}"
        );
    }
    {
        let syncs = way.syncs.lock().unwrap();
        let lists: Vec<_> = syncs[asked..]
            .iter()
            .filter(|(connection, ..)| connection == "room-list")
            .collect();
        assert!(!lists.is_empty(), "no sync ran");
        assert!(
            lists.iter().all(|(_, position, _)| *position),
            "it went on from where the last one stopped: {lists:?}"
        );
        assert!(
            syncs[asked..].iter().all(|(.., offline)| *offline),
            "the user showed as online: {:?}",
            &syncs[asked..]
        );
    }
    // The next pushes within the minute cause none.
    let asked = way.syncs.lock().unwrap().len();
    assert_eq!(
        backend.sync_briefly_within(tag, BUDGET).await,
        BriefSync::Recent
    );
    assert_eq!(way.syncs.lock().unwrap().len(), asked);

    way.gone.store(true, Ordering::SeqCst);
    backend.set_background(false);
    for ((room_id, wanted), name) in [quiet, plain, sealed]
        .into_iter()
        .zip(&written)
        .zip(["quiet", "plain", "sealed"])
    {
        let what = format!("the {name} room, without the homeserver");
        reads(&mut ui, &reader, room_id, wanted, &what).await;
    }
    drop(ui);
    backend.shutdown().await;

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    for ((room_id, wanted), name) in [quiet, plain, sealed]
        .into_iter()
        .zip(&written)
        .zip(["quiet", "plain", "sealed"])
    {
        let what = format!("the {name} room after a start, without the homeserver");
        reads(&mut ui, &reader, room_id, wanted, &what).await;
    }
    drop(ui);
    backend.shutdown().await;
    drop(writer_ui);
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
}

/// A push that comes while a brief sync waits for its homeserver is told as
/// soon as ever, also when its message needs a key only the encryption
/// sync's turn brings; the brief sync gives way, and the next one brings
/// everything.
#[tokio::test(flavor = "multi_thread")]
async fn a_brief_sync_gives_way_to_a_push() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (proxy, way) = way_to(&homeserver).await;
    let run = format!("dirac-test-{}", dirac_core::util::random_id());
    let dir = data_dir("brief-gives-way");
    let (backend, host) = start_with_host(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[10]).await;
    let writer_dir = data_dir("brief-gives-way-writer");
    let writer_backend = start(&writer_dir).await;
    let mut writer_ui = Ui::connect(&writer_backend);
    let writer = login(&mut writer_ui, &homeserver, &accounts[7]).await;
    let mut request = super::push::encrypted();
    request["name"] = json!("Never written in");
    let sealed = room(&mut writer_ui, &writer, &mut ui, &reader, request).await;
    ui.request::<p::NotificationsSetRules>(Some(&reader), every_message())
        .await;
    set_token(&mut ui, &reader, &format!("{run}-key")).await;
    let tag = kept_tag(&mut ui, &host, &reader).await;
    let mut n = notifier(&mut ui, &reader).await;
    super::push::until_sync(&mut ui, &reader, "running").await;
    backend.set_background(true);
    until_sync_state(&mut ui, &reader, "idle").await;

    way.hangs.store(true, Ordering::SeqCst);
    let asked = way.syncs.lock().unwrap().len();
    let syncing = tokio::spawn({
        let (backend, tag) = (backend.clone(), tag.clone());
        async move { backend.sync_briefly_within(tag, BUDGET).await }
    });
    ui.until("the brief sync's requests", |_| {
        let syncs = way.syncs.lock().unwrap();
        ["room-list", "encryption"]
            .iter()
            .all(|one| {
                syncs[asked..]
                    .iter()
                    .any(|(connection, ..)| connection == one)
            })
            .then_some(())
    })
    .await;
    // The room's first message: its key is on its way.
    let event = send(
        &mut writer_ui,
        &writer,
        &sealed,
        json!({ "msgtype": "m.text", "body": "now" }),
    )
    .await;
    let began = std::time::Instant::now();
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &sealed, &event)
        )
        .await,
        PushOutcome::Notified
    );
    let took = began.elapsed();
    eprintln!("the push during a brief sync took {took:?}");
    assert!(took < BUDGET, "it waited for the brief sync: {took:?}");
    assert_eq!(syncing.await.unwrap(), BriefSync::Cut);
    let shown = ui
        .replica(n.told)
        .values
        .iter()
        .find(|one| one["eventId"] == event.as_str())
        .cloned()
        .expect("told");
    assert_eq!(shown["type"], "m.room.message", "with its text: {shown}");

    way.hangs.store(false, Ordering::SeqCst);
    assert_eq!(
        backend.sync_briefly_within(tag, BUDGET).await,
        BriefSync::Completed
    );
    way.gone.store(true, Ordering::SeqCst);
    backend.set_background(false);
    reads(
        &mut ui,
        &reader,
        &sealed,
        &["now".to_owned()],
        "the message",
    )
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(writer_ui);
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
}

/// A push starts the app, with a read, the mark it cleared and a pin that
/// the homeserver did not take before the app was closed. The brief sync
/// after it brings the message, sends none of the three and loses none: the
/// app that opens sends each once, and has the new message alone unread.
#[tokio::test(flavor = "multi_thread")]
async fn what_is_kept_over_a_close_waits_for_the_app_through_a_brief_sync() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (proxy, writes) = Writes::to(&homeserver).await;
    let dir = data_dir("brief-kept");
    let both = [&accounts[8], &accounts[7]];
    let token = format!("dirac-test-{}-key", dirac_core::util::random_id());
    let left = run_refused(&dir, (&homeserver, &proxy), &writes, both, Some(&token)).await;
    let (reader, room_id) = (left.me, left.room_id);
    let tag = left.tag.expect("it gets pushes");
    let friend = OtherClient::login(&homeserver, &accounts[7]).await;
    let event = say(&friend, &room_id, "three").await;
    writes.away.store(false, Ordering::SeqCst);

    let backend = Backend::start_with_background(Arc::new(DirHost::new(&dir, "Dirac test")), true)
        .await
        .expect("backend starts");
    let mut ui = Ui::connect(&backend);
    let mut n = notifier(&mut ui, &reader).await;
    assert_eq!(
        push_through(
            &backend,
            &mut ui,
            &mut [&mut n],
            pushed(&tag, &room_id, &event)
        )
        .await,
        PushOutcome::Notified
    );
    // Nothing is sealed: no homeserver holds it up.
    let began = std::time::Instant::now();
    assert_eq!(
        backend.sync_briefly_within(tag, BUDGET).await,
        BriefSync::Completed
    );
    assert!(began.elapsed() < BUDGET / 2, "{:?}", began.elapsed());
    ui.pump_for(std::time::Duration::from_secs(3)).await;
    assert_eq!(
        writes.taken(),
        Vec::<String>::new(),
        "sent from the background"
    );

    backend.set_background(false);
    ui.until("all three to be taken", |_| {
        (writes.taken() == ["mark", "pin", "read"]).then_some(())
    })
    .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&reader), Empty {}).await;
    let new_alone = |r: &Replica| {
        let unread = &r.keyed.get(&room_id)?["unread"];
        (unread["messages"] == 1 && unread["markedUnread"] == false).then_some(())
    };
    ui.wait(rooms, "the new message alone unread", new_alone)
        .await;
    ui.pump_for(std::time::Duration::from_secs(3)).await;
    assert_eq!(writes.taken(), ["mark", "pin", "read"], "once is enough");
    // Also with the pin back, an event of the user's own after the message.
    let shown = ui.replica(rooms);
    assert!(
        new_alone(shown).is_some(),
        "{}",
        shown.keyed[&room_id]["unread"]
    );
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
