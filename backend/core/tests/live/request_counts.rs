//! How many requests the homeserver gets from an account nobody writes to,
//! with a room and its member list open, and that a homeserver that refuses
//! or is slow gets fewer of them, not more.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering::SeqCst},
    },
    time::Duration,
};

use percent_encoding::percent_decode_str;
use serde_json::Value;

use super::{
    CreateRoomParams, Direction, Empty, Focus, OtherClient, PaginateParams, RoomParams,
    TypingParams, Ui, Verdict, counts_unread, data_dir, json, live, live_timeline, login, messages,
    p, start, tokio, unread_of,
};
use crate::{
    stall::{ONE, STALL_ACCOUNTS},
    support::{Proxy, Seen},
};

const PASSES: u8 = 0;
const REFUSES: u8 = 1;
const SLOW: u8 = 2;
/// Answers the room list's sync at once and with the position it was asked
/// with, as Synapse does for an open invitation while an older write is not
/// done.
const REPEATS: u8 = 3;

/// How a sync's path ends.
const SYNC: &str = "_msc3575/sync";

/// How long each part of a test counts for.
const COUNTED: Duration = Duration::from_secs(120);
/// How long a slow homeserver takes over every answer.
const SLOW_BY: Duration = Duration::from_secs(5);
/// How long a request takes to a homeserver a little way off.
const FAR: Duration = Duration::from_millis(150);

/// A request without what differs from one to the next: `GET
/// presence/_/status`.
fn endpoint(line: &str) -> String {
    let mut words = line.split(' ');
    let (method, path) = (words.next().unwrap_or(""), words.next().unwrap_or(""));
    let path = path.split('?').next().unwrap_or("");
    let parts: Vec<_> = path
        .trim_start_matches("/_matrix/client/")
        .split('/')
        .map(|part| {
            let txn = part.len() == 32 && part.bytes().all(|b| b.is_ascii_hexdigit());
            let named = txn || part.starts_with(['@', '!', '$', '%']) || part.len() > 40;
            if named { "_" } else { part }
        })
        .collect();
    format!("{method} {}", parts.join("/"))
}

/// One account with a room of two open, signed in through a proxy that
/// passes, refuses or delays everything, or repeats itself.
struct Opened {
    ui: Ui,
    reader: String,
    proxy: Proxy,
    how: Arc<AtomicU8>,
    /// The connection of each sync request that was refused or got a repeated
    /// answer, in order.
    refused: Arc<Mutex<Vec<String>>>,
    timeline: u32,
    members: u32,
    room_id: String,
    writer: matrix_sdk::Client,
    backend: dirac_core::Backend,
    dir: std::path::PathBuf,
}

async fn opened(name: &str) -> Option<Opened> {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return None;
    };
    assert!(accounts.len() >= STALL_ACCOUNTS.end);
    let how = Arc::new(AtomicU8::new(PASSES));
    let refused = Arc::new(Mutex::new(Vec::new()));
    let proxy = Proxy::start(&homeserver, {
        let (how, refused) = (how.clone(), refused.clone());
        move |request: &Seen<'_>| match how.load(SeqCst) {
            REFUSES => {
                if request.path.ends_with(SYNC) {
                    let connection = request.body["conn_id"].as_str().unwrap_or_default();
                    refused.lock().unwrap().push(connection.to_owned());
                }
                Verdict::Answer(
                    429,
                    json!({ "errcode": "M_UNKNOWN", "error": "Server is unavailable" }),
                )
            }
            SLOW => Verdict::Hold(SLOW_BY),
            REPEATS if request.path.ends_with(SYNC) && request.body["conn_id"] == "room-list" => {
                let pos = request
                    .query
                    .split('&')
                    .find_map(|pair| pair.strip_prefix("pos="));
                match pos {
                    Some(pos) => {
                        refused.lock().unwrap().push("room-list".to_owned());
                        let pos = percent_decode_str(pos).decode_utf8().unwrap();
                        Verdict::Answer(200, json!({ "pos": pos, "lists": {}, "rooms": {} }))
                    }
                    None => Verdict::Forward,
                }
            }
            _ => Verdict::Forward,
        }
    })
    .await;
    let writer = super::sdk_client(&homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let dir = data_dir(&format!("requests-{name}"));
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[STALL_ACCOUNTS.start + 1]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&reader),
            CreateRoomParams {
                request: json!({
                    "name": "Nobody writes",
                    "invite": [writer.user_id().unwrap()],
                    "preset": "private_chat",
                }),
            },
        )
        .await
        .room_id;
    writer
        .join_room_by_id(&matrix_sdk::ruma::RoomId::parse(&room_id).unwrap())
        .await
        .expect("the writer joins");
    super::joined_in_list(&mut ui, &reader, &room_id).await;
    // As the page has it: the room, its member list and the account's own
    // window.
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    let members = ui
        .subscribe::<p::PresenceStream>(
            Some(&reader),
            p::presence::PresenceParams {
                room_id: Some(room_id.clone()),
                users: vec![],
            },
        )
        .await;
    ui.subscribe::<p::OwnPresenceStream>(Some(&reader), Empty {})
        .await;
    // What a start does once is not counted.
    ui.pump_for(Duration::from_secs(60)).await;
    Some(Opened {
        ui,
        reader,
        proxy,
        how,
        refused,
        timeline,
        members,
        room_id,
        writer,
        backend,
        dir,
    })
}

impl Opened {
    /// The requests of the next `COUNTED`, by endpoint.
    async fn count(&mut self, what: &str) -> BTreeMap<String, usize> {
        let from = std::time::Instant::now();
        self.ui.pump_for(COUNTED).await;
        self.since(from, what)
    }

    /// The requests since `from`, by endpoint.
    fn since(&self, from: std::time::Instant, what: &str) -> BTreeMap<String, usize> {
        let mut counts = BTreeMap::new();
        for (at, line) in self.proxy.lines("") {
            if at >= from {
                *counts.entry(endpoint(&line)).or_default() += 1;
            }
        }
        eprintln!(
            "MEASURE requests in {:.0?}, {what}: {} {counts:#?}",
            from.elapsed(),
            counts.values().sum::<usize>()
        );
        counts
    }

    /// A message written now is shown within `patience`.
    async fn hears(&mut self, body: &str, patience: Duration) {
        self.write(body).await;
        let timeline = self.timeline;
        self.ui
            .until_within(patience, body, |ui| {
                messages(&ui.replica(timeline).list)
                    .iter()
                    .any(|(_, shown)| *shown == body)
                    .then_some(())
            })
            .await;
    }

    async fn write(&self, body: &str) {
        self.writer
            .get_room(&matrix_sdk::ruma::RoomId::parse(&self.room_id).unwrap())
            .expect("the writer's room")
            .send(
                matrix_sdk::ruma::events::room::message::RoomMessageEventContent::text_plain(body),
            )
            .await
            .expect("the message");
    }

    async fn close(self) {
        drop(self.ui);
        self.backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

async fn synapse() -> bool {
    let (homeserver, _) = live().expect("a test homeserver");
    super::whereabouts::takes_changes(&homeserver).await
}

fn total(counts: &BTreeMap<String, usize>) -> usize {
    counts.values().sum()
}

fn of(counts: &BTreeMap<String, usize>, part: &str) -> usize {
    counts
        .iter()
        .filter(|(line, _)| line.contains(part))
        .map(|(_, count)| count)
        .sum()
}

/// How many requests of a kind an account may cost in [`COUNTED`].
struct Ceiling {
    /// The two long polls, and one that something ended early.
    polls: usize,
    /// What says of the account that it is online or idle: read markers and
    /// changes of presence.
    beats: usize,
    /// Looks at presence, the account's own and others'.
    looks: usize,
    /// Everything else together: one pass of a rare net.
    rest: usize,
}

fn within(counts: &BTreeMap<String, usize>, what: &str, ceiling: Ceiling) {
    let polls = of(counts, SYNC);
    let beats = of(counts, "PUT v3/presence/") + of(counts, "/read_markers");
    assert_eq!(of(counts, "GET v3/sync"), 0, "{what}: {counts:#?}");
    let looks = of(counts, "GET v3/presence/");
    let rest = total(counts) - polls - beats - looks;
    for (kind, count, most) in [
        ("polls", polls, ceiling.polls),
        ("beats", beats, ceiling.beats),
        ("looks at presence", looks, ceiling.looks),
        ("others", rest, ceiling.rest),
    ] {
        assert!(
            count <= most,
            "{what}: {count} {kind}, at most {most}: {counts:#?}"
        );
    }
}

/// An account with a room open that nothing happens in, whose other member
/// is online all along, costs its two long polls, its own presence and a
/// look now and then at who is shown, and nothing else: with someone at the
/// window, with nobody there, and with the page hidden.
#[tokio::test(flavor = "multi_thread")]
async fn a_quiet_room_costs_few_requests() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("quiet").await else {
        return;
    };
    let account = open.reader.clone();
    // Synapse has to hear from a device every half minute: idle, a read goes
    // before each change; in use, one after every second read marker.
    let (idle_looks, used_looks) = if synapse().await { (5, 3) } else { (1, 1) };
    let online = tokio::spawn({
        let writer = open.writer.clone();
        async move {
            use matrix_sdk::ruma::{api::client::presence::set_presence, presence::PresenceState};
            let me = writer.user_id().unwrap().to_owned();
            loop {
                let _ = writer
                    .send(set_presence::v3::Request::new(
                        me.clone(),
                        PresenceState::Online,
                    ))
                    .await;
                tokio::time::sleep(Duration::from_secs(25)).await;
            }
        }
    });
    // The writer's row in view.
    let row = open
        .ui
        .subscribe::<p::PresenceStream>(
            Some(&account),
            p::presence::PresenceParams {
                room_id: None,
                users: vec![open.writer.user_id().unwrap().to_string()],
            },
        )
        .await;
    open.ui.pump_for(Duration::from_secs(5)).await;
    let unused = open.count("nobody at the window").await;
    within(
        &unused,
        "nobody at the window",
        Ceiling {
            polls: 10,
            beats: 5,
            looks: idle_looks,
            rest: 3,
        },
    );
    open.ui
        .request::<p::PresenceInUse>(Some(&account), Empty {})
        .await;
    open.ui.pump_for(Duration::from_secs(20)).await;
    let used = open.count("someone at the window").await;
    within(
        &used,
        "someone at the window",
        Ceiling {
            polls: 10,
            beats: 5,
            looks: 4 + used_looks,
            rest: 3,
        },
    );
    // The page hidden closes what asks about presence. The account stays
    // online until nobody has been there for the idle time.
    open.ui.unsubscribe(row);
    open.ui.unsubscribe(open.members);
    let hidden = open.count("hidden").await;
    within(
        &hidden,
        "hidden",
        Ceiling {
            polls: 10,
            beats: 5,
            looks: used_looks,
            rest: 3,
        },
    );
    online.abort();
    open.close().await;
}

/// The one window says which room is in front of the user in it.
async fn in_front(ui: &mut Ui, account: &str, room: Option<&str>) {
    ui.request::<p::NotificationsInFront>(
        Some(account),
        p::notifications::InFrontParams {
            window: "the one window".to_owned(),
            room_id: room.map(ToOwned::to_owned),
        },
    )
    .await;
}

/// What an account writes for its other devices about the room in front of
/// the user: nothing while it has no other, nothing for rooms passed by or
/// muted, and once for one the user stays in.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_in_front_is_told_only_where_it_can_matter() {
    const WORD: &str = "PUT v3/user/_/account_data/chat.dirac.in_front";
    let _one = ONE.lock().await;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    // Without the devices other tests left.
    let account = &accounts[STALL_ACCOUNTS.start + 1];
    super::clean_account(&homeserver, account)
        .await
        .expect("a clean account");
    let mut open = opened("front").await.expect("a homeserver");
    let me = open.reader.clone();
    let mut rooms = Vec::new();
    for i in 0..5 {
        let request = json!({ "name": format!("Room {i}"), "preset": "private_chat" });
        let room = open
            .ui
            .request::<p::RoomCreate>(Some(&me), CreateRoomParams { request })
            .await
            .room_id;
        super::joined_in_list(&mut open.ui, &me, &room).await;
        rooms.push(room);
    }
    let long = Duration::from_secs(10);

    let from = std::time::Instant::now();
    in_front(&mut open.ui, &me, Some(&rooms[0])).await;
    open.ui.pump_for(long).await;
    in_front(&mut open.ui, &me, None).await;
    let alone = of(&open.since(from, "the only device, one room"), WORD);

    let other_dir = data_dir("requests-front-other");
    let other = start(&other_dir).await;
    let mut other_ui = Ui::connect(&other);
    assert_eq!(login(&mut other_ui, &homeserver, account).await, me);
    // Its keys reach the first.
    open.ui.pump_for(long).await;

    let from = std::time::Instant::now();
    for room in &rooms[1..] {
        in_front(&mut open.ui, &me, Some(room)).await;
        open.ui.pump_for(Duration::from_secs(1)).await;
    }
    in_front(&mut open.ui, &me, None).await;
    open.ui.pump_for(long).await;
    let passed = of(&open.since(from, "four rooms passed by"), WORD);

    let from = std::time::Instant::now();
    // As a window repeats it.
    for _ in 0..3 {
        in_front(&mut open.ui, &me, Some(&rooms[0])).await;
        open.ui.pump_for(long).await;
    }
    let stayed = of(&open.since(from, "a room stayed in"), WORD);

    open.ui
        .request::<p::NotificationsMuteRoom>(
            Some(&me),
            p::notifications::MuteRoomParams {
                room_id: open.room_id.clone(),
                muted: true,
            },
        )
        .await;
    open.ui.pump_for(Duration::from_secs(5)).await;
    let from = std::time::Instant::now();
    let muted = open.room_id.clone();
    in_front(&mut open.ui, &me, Some(&muted)).await;
    open.ui.pump_for(long).await;
    let muted = of(&open.since(from, "a muted room"), WORD);

    eprintln!("MEASURE words: alone {alone}, passed by {passed}, stayed {stayed}, muted {muted}");
    drop(other_ui);
    other.shutdown().await;
    let _ = std::fs::remove_dir_all(&other_dir);
    open.close().await;
    assert_eq!((alone, passed, stayed, muted), (0, 0, 1, 0));
}

/// Someone who types for five seconds and sends, every ten seconds, adds the
/// messages, what says that they type, and little else.
#[tokio::test(flavor = "multi_thread")]
async fn writing_adds_little_but_the_messages() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("writing").await else {
        return;
    };
    let account = open.reader.clone();
    open.ui
        .request::<p::PresenceInUse>(Some(&account), Empty {})
        .await;
    open.ui.pump_for(Duration::from_secs(5)).await;
    let typing = |typing| TypingParams {
        room_id: open.room_id.clone(),
        typing,
    };
    let (typing, still) = (typing(true), typing(false));
    let from = std::time::Instant::now();
    let rounds = 12;
    for round in 0..rounds {
        for _ in 0..5 {
            open.ui
                .request::<p::RoomSetTyping>(Some(&account), typing.clone())
                .await;
            open.ui.pump_for(Duration::from_secs(1)).await;
        }
        super::send_text(
            &mut open.ui,
            &account,
            open.timeline,
            &open.room_id,
            json!({ "msgtype": "m.text", "body": format!("words {round}") }),
            None,
        )
        .await;
        open.ui
            .request::<p::RoomSetTyping>(Some(&account), still.clone())
            .await;
        let next = Duration::from_secs(10) * (round + 1);
        open.ui.pump_for(next.saturating_sub(from.elapsed())).await;
    }
    let counts = open.since(from, "typing and sending");
    assert_eq!(of(&counts, "/send/"), rounds as usize);
    // A start and a stop each time.
    assert!(
        of(&counts, "/typing/") <= 2 * rounds as usize,
        "{counts:#?}"
    );
    // A sync request ends with each thing it brings, on one connection.
    let besides =
        total(&counts) - of(&counts, "/send/") - of(&counts, "/typing/") - of(&counts, SYNC);
    assert!(besides <= 40, "{counts:#?}");
    open.close().await;
}

/// A homeserver that takes long over each answer gets no more requests than
/// one that answers at once, and one that refuses everything is asked by one
/// sync for both; what was written meanwhile shows within seconds once it
/// answers again.
#[tokio::test(flavor = "multi_thread")]
async fn a_homeserver_in_trouble_gets_fewer_requests() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("trouble").await else {
        return;
    };
    let account = open.reader.clone();
    open.ui
        .request::<p::PresenceInUse>(Some(&account), Empty {})
        .await;
    open.ui.pump_for(Duration::from_secs(5)).await;
    let healthy = total(&open.count("answering").await);
    open.how.store(SLOW, SeqCst);
    let slow = total(&open.count("answering slowly").await);
    // Room for a rare read that falls in one and not in the other.
    assert!(slow <= healthy + 2, "{slow} when slow, {healthy} before");
    open.how.store(REFUSES, SeqCst);
    let refused = open.count("refusing").await;
    // One sync asks about every 8 seconds: the one that brings the messages,
    // or the other as long as a poll of that one is still open. From then on
    // the other leaves it to it, but for its first tries and once in half a
    // minute.
    let syncs = open.refused.lock().unwrap().clone();
    let alone = syncs
        .iter()
        .position(|connection| connection == "room-list")
        .expect("the sync that brings the messages is refused");
    let beside = syncs[alone..]
        .iter()
        .filter(|connection| *connection == "encryption")
        .count();
    let one = syncs.len() - beside;
    eprintln!("MEASURE refused syncs: {one} at the pace of one, {beside} beside");
    assert!((1..=6).contains(&beside), "{beside} of {syncs:?}");
    assert!((1..=17).contains(&one), "{one} of {syncs:?}");
    assert!(total(&refused) - of(&refused, SYNC) <= 6, "{refused:#?}");
    open.how.store(PASSES, SeqCst);
    open.hears("written after the refusals", Duration::from_secs(20))
        .await;
    open.close().await;
}

/// Opens the room as the page does (its details, timeline, members and the
/// presence of who is in it), and closes it after a while: what it asked the
/// homeserver, long polls left out.
async fn opens(ui: &mut Ui, proxy: &Proxy, account: &str, room_id: &str, what: &str) -> Asked {
    let from = std::time::Instant::now();
    let room = RoomParams {
        room_id: room_id.to_owned(),
    };
    let details = ui
        .subscribe::<p::RoomStream>(Some(account), room.clone())
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(account), live_timeline(room_id))
        .await;
    let members = ui.subscribe::<p::Members>(Some(account), room).await;
    let presence = ui
        .subscribe::<p::PresenceStream>(
            Some(account),
            p::presence::PresenceParams {
                room_id: Some(room_id.to_owned()),
                users: vec![],
            },
        )
        .await;
    // Back to the room's start: what a later opening asks for is held.
    loop {
        let page = PaginateParams {
            room_id: room_id.to_owned(),
            focus: Focus::Live,
            show_hidden: false,
            dir: Direction::Back,
            count: 80,
        };
        let paged = ui.request::<p::TimelinePaginate>(Some(account), page).await;
        if paged.reached_end {
            break;
        }
    }
    ui.wait(details, "the whole member list", |r| {
        (r.value["membersLoaded"] == true).then_some(())
    })
    .await;
    ui.pump_for(Duration::from_secs(12)).await;
    let shown = messages(&ui.replica(timeline).list).len();
    assert!(shown >= WRITTEN, "{what}: {shown}");
    for stream in [details, timeline, members, presence] {
        ui.unsubscribe(stream);
    }
    let mut asked = BTreeMap::new();
    for (at, line) in proxy.lines("") {
        if at >= from && !line.contains(SYNC) {
            *asked.entry(endpoint(&line)).or_default() += 1;
        }
    }
    eprintln!(
        "MEASURE opening a room, {what}: {} {asked:#?}",
        total(&asked)
    );
    asked
}

type Asked = BTreeMap<String, usize>;

/// The messages of the room opened again.
const WRITTEN: usize = 60;

/// What a room's opening asks for is kept: its history and its member list
/// are not asked for again when it is opened again, and its history not
/// after a restart either.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_opened_again_asks_for_nothing_it_has() {
    let _one = ONE.lock().await;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let writer = super::sdk_client(&homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let proxy = Proxy::start(&homeserver, |_: &Seen<'_>| Verdict::Forward).await;
    let dir = data_dir("requests-opening");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[STALL_ACCOUNTS.start + 1]).await;
    let room_id = ui
        .request::<p::RoomCreate>(
            Some(&reader),
            CreateRoomParams {
                request: json!({
                    "name": "Opened again",
                    "invite": [writer.user_id().unwrap()],
                    "preset": "private_chat",
                }),
            },
        )
        .await
        .room_id;
    let room = matrix_sdk::ruma::RoomId::parse(&room_id).unwrap();
    writer
        .join_room_by_id(&room)
        .await
        .expect("the writer joins");
    super::joined_in_list(&mut ui, &reader, &room_id).await;
    // Another run of the app, which did not see what is written now.
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    let written = writer.get_room(&room).expect("the writer's room");
    for n in 0..WRITTEN {
        written
            .send(
                matrix_sdk::ruma::events::room::message::RoomMessageEventContent::text_plain(
                    format!("line {n}"),
                ),
            )
            .await
            .expect("the message");
    }

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    super::joined_in_list(&mut ui, &reader, &room_id).await;
    ui.pump_for(Duration::from_secs(20)).await;
    let first = opens(&mut ui, &proxy, &reader, &room_id, "the first time").await;
    assert!(of(&first, "/members") <= 1, "{first:#?}");
    let second = opens(&mut ui, &proxy, &reader, &room_id, "again").await;
    for kept in ["/members", "/messages", "/state", "/context", "/event/"] {
        assert_eq!(of(&second, kept), 0, "{kept}: {second:#?}");
    }
    drop(ui);
    backend.shutdown().await;
    drop(backend);

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    super::joined_in_list(&mut ui, &reader, &room_id).await;
    ui.pump_for(Duration::from_secs(20)).await;
    let later = opens(&mut ui, &proxy, &reader, &room_id, "after a restart").await;
    assert!(of(&later, "/members") <= 1, "{later:#?}");
    assert_eq!(of(&later, "/messages"), 0, "{later:#?}");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// The homeserver lists the threads of a room once: a room opened again shows
/// them, and one started meanwhile, from what the syncs brought.
#[tokio::test(flavor = "multi_thread")]
async fn the_threads_of_a_room_are_listed_once() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("threads").await else {
        return;
    };
    let room_id = matrix_sdk::ruma::RoomId::parse(&open.room_id).unwrap();
    let written = open.writer.get_room(&room_id).expect("the writer's room");
    let thread = async |name: &str| {
        let content = json!({ "msgtype": "m.text", "body": name });
        let root = written.send_raw("m.room.message", content).await;
        let root = root.expect("the root").response.event_id;
        let reply = json!({
            "msgtype": "m.text", "body": format!("about {name}"),
            "m.relates_to": { "rel_type": "m.thread", "event_id": root },
        });
        let reply = written.send_raw("m.room.message", reply).await;
        reply.expect("the reply");
        root.to_string()
    };
    let params = RoomParams {
        room_id: open.room_id.clone(),
    };
    let shows = |ui: &Ui, stream: u32, root: &str| ui.replica(stream).keyed.contains_key(root);
    let account = open.reader.clone();
    let mut roots = vec![thread("the first").await];
    let mut asked = Vec::new();
    for visit in 0..3 {
        let from = std::time::Instant::now();
        let stream = open
            .ui
            .subscribe::<p::Threads>(Some(&account), params.clone())
            .await;
        for root in &roots {
            open.ui
                .until_within(Duration::from_secs(20), "the thread", |ui| {
                    shows(ui, stream, root).then_some(())
                })
                .await;
        }
        open.ui.pump_for(Duration::from_secs(5)).await;
        open.ui.unsubscribe(stream);
        asked.push(of(&open.since(from, "a visit"), "/threads"));
        if visit == 0 {
            roots.push(thread("started while away").await);
        }
        open.ui.pump_for(Duration::from_secs(3)).await;
    }
    assert_eq!(asked, [1, 0, 0]);
    open.close().await;
}

/// A reply this device knows only from the homeserver's list of threads, and
/// that is deleted while nobody looks at the room, does not show again when
/// the kept list does.
#[tokio::test(flavor = "multi_thread")]
async fn a_reply_deleted_behind_a_closed_room_does_not_show_again() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("deleted-reply").await else {
        return;
    };
    let room_id = matrix_sdk::ruma::RoomId::parse(&open.room_id).unwrap();
    let written = open.writer.get_room(&room_id).expect("the writer's room");
    let send = async |body: &str, root: Option<&str>| {
        let mut content = json!({ "msgtype": "m.text", "body": body });
        if let Some(root) = root {
            content["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": root });
        }
        let sent = written.send_raw("m.room.message", content).await;
        sent.expect("sent").response.event_id
    };
    let account = open.reader.clone();
    // Nothing but the end of what follows reaches this device by a sync, nor
    // is the room's history read: it is away meanwhile.
    open.ui.unsubscribe(open.timeline);
    open.how.store(REFUSES, SeqCst);
    open.ui.pump_for(Duration::from_secs(1)).await;
    let root = send("a question", None).await.to_string();
    send("the first answer", Some(&root)).await;
    let last = send("the second answer", Some(&root)).await;
    for n in 0..90 {
        send(&format!("aside {n}"), None).await;
    }
    open.how.store(PASSES, SeqCst);
    let params = RoomParams {
        room_id: open.room_id.clone(),
    };
    let latest = |ui: &Ui, stream: u32| {
        let thread = ui.replica(stream).keyed.get(&root)?;
        Some(thread["latest"].to_string())
    };
    let stream = open
        .ui
        .subscribe::<p::Threads>(Some(&account), params.clone())
        .await;
    open.ui
        .until_within(Duration::from_secs(60), "the thread", |ui| {
            let latest = latest(ui, stream)?;
            latest.contains("the second answer").then_some(())
        })
        .await;
    open.ui.pump_for(Duration::from_secs(5)).await;
    open.ui.unsubscribe(stream);
    open.ui.pump_for(Duration::from_secs(1)).await;
    let deleted = written.redact(&last, None, None).await;
    deleted.expect("the reply is deleted");
    open.ui.pump_for(Duration::from_secs(5)).await;

    let stream = open
        .ui
        .subscribe::<p::Threads>(Some(&account), params)
        .await;
    let until = std::time::Instant::now() + Duration::from_secs(10);
    let mut seen = None;
    while std::time::Instant::now() < until {
        open.ui.pump_for(Duration::from_millis(50)).await;
        seen = latest(&open.ui, stream);
        let shown = seen.as_deref().unwrap_or_default();
        assert!(!shown.contains("the second answer"), "{shown}");
    }
    let seen = seen.expect("the thread is still listed");
    assert!(seen.contains("the first answer"), "{seen}");
    open.close().await;
}

/// Short messages sent in a row cost little but themselves: what is typed in
/// a moment is told to nobody.
#[tokio::test(flavor = "multi_thread")]
async fn short_messages_cost_little_but_themselves() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("short").await else {
        return;
    };
    let account = open.reader.clone();
    let typing = |typing| TypingParams {
        room_id: open.room_id.clone(),
        typing,
    };
    let (typing, still) = (typing(true), typing(false));
    let from = std::time::Instant::now();
    let rounds = 10;
    for round in 0..rounds {
        // The page waits for neither: the first is answered once the room
        // is told, or need not be.
        open.ui
            .start::<p::RoomSetTyping>(Some(&account), typing.clone());
        open.ui.pump_for(Duration::from_secs(1)).await;
        // The page tells as it sends, not once the message is there.
        open.ui
            .start::<p::RoomSetTyping>(Some(&account), still.clone());
        super::send_text(
            &mut open.ui,
            &account,
            open.timeline,
            &open.room_id,
            json!({ "msgtype": "m.text", "body": format!("word {round}") }),
            None,
        )
        .await;
        open.ui.pump_for(Duration::from_secs(1)).await;
    }
    let counts = open.since(from, "short messages");
    assert_eq!(of(&counts, "/send/"), rounds);
    assert_eq!(of(&counts, "/typing/"), 0, "{counts:#?}");
    open.close().await;
}

/// An account whose keys are backed up asks about the backup once as it
/// starts, and not again while nothing changes it, nor in a conversation in
/// an encrypted room. The homeserver is a little way off, as most are.
#[tokio::test(flavor = "multi_thread")]
async fn a_start_and_a_conversation_ask_little_about_the_keys() {
    const VERSION: &str = "GET v3/room_keys/version";
    let _one = ONE.lock().await;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let proxy = Proxy::start(&homeserver, |_: &Seen<'_>| Verdict::Hold(FAR)).await;
    let writer_dir = data_dir("requests-start-writer");
    let writer_backend = start(&writer_dir).await;
    let mut writer_ui = Ui::connect(&writer_backend);
    let writer = login(&mut writer_ui, &homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let dir = data_dir("requests-start");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[STALL_ACCOUNTS.start + 1]).await;
    let (key, _) = super::answer_passwords::<p::CryptoResetIdentity>(
        &mut ui,
        &reader,
        Default::default(),
        &[&accounts[STALL_ACCOUNTS.start + 1].password],
    )
    .await
    .expect("the reset with the password");
    super::keep_key(&mut ui, &reader, &key).await;
    let room_id = writer_ui
        .request::<p::RoomCreate>(
            Some(&writer),
            CreateRoomParams {
                request: json!({
                    "invite": [reader],
                    "preset": "trusted_private_chat",
                    "initial_state": [{
                        "type": "m.room.encryption", "state_key": "",
                        // Each message under a key of its own: a message to
                        // this device with every one.
                        "content": {
                            "algorithm": "m.megolm.v1.aes-sha2",
                            "rotation_period_msgs": 1,
                        },
                    }],
                }),
            },
        )
        .await
        .room_id;
    let rooms = ui.subscribe::<p::Rooms>(Some(&reader), Empty {}).await;
    ui.wait(rooms, "the invite", |r| r.keyed.get(&room_id).map(|_| ()))
        .await;
    ui.request::<p::RoomJoin>(
        Some(&reader),
        super::JoinParams {
            id_or_alias: room_id.clone(),
            via: vec![],
        },
    )
    .await;
    super::joined_in_list(&mut ui, &reader, &room_id).await;
    super::joined_in_list(&mut writer_ui, &writer, &room_id).await;
    let writer_timeline = writer_ui
        .subscribe::<p::Timeline>(Some(&writer), live_timeline(&room_id))
        .await;
    ui.pump_for(Duration::from_secs(20)).await;
    drop(ui);
    backend.shutdown().await;

    let from_start = std::time::Instant::now();
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    // As the page has it.
    ui.subscribe::<p::SessionStream>(Some(&reader), Empty {})
        .await;
    ui.subscribe::<p::Rooms>(Some(&reader), Empty {}).await;
    ui.subscribe::<p::KeyBackupStream>(Some(&reader), Empty {})
        .await;
    ui.subscribe::<p::OwnPresenceStream>(Some(&reader), Empty {})
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    // Past the first repeat, 30 s on, of what is asked again.
    ui.pump_for(Duration::from_secs(40)).await;
    let count = |from: std::time::Instant, what: &str| {
        let mut counts = BTreeMap::new();
        for (at, line) in proxy.lines("") {
            if at >= from {
                eprintln!("MEASURE {what} {:.2?} {line}", at.duration_since(from));
                *counts.entry(endpoint(&line)).or_default() += 1;
            }
        }
        eprintln!("MEASURE {what}: {counts:#?}");
        counts
    };
    let started: BTreeMap<String, usize> = count(from_start, "start");

    let from = std::time::Instant::now();
    for index in 0..5 {
        let body = format!("under a key of its own {index}");
        super::send_text(
            &mut writer_ui,
            &writer,
            writer_timeline,
            &room_id,
            json!({ "msgtype": "m.text", "body": body }),
            None,
        )
        .await;
        ui.wait(timeline, "the message", |r| {
            messages(&r.list)
                .iter()
                .any(|(_, shown)| *shown == body)
                .then_some(())
        })
        .await;
        ui.pump_for(Duration::from_secs(8)).await;
    }
    let talked = count(from, "conversation");

    // Emoji used in what is sent are written for the other devices together.
    let from = std::time::Instant::now();
    for index in 0..6 {
        let content = json!({ "msgtype": "m.text", "body": format!("yes {index} \u{1f389}") });
        super::send_text(&mut ui, &reader, timeline, &room_id, content, None).await;
        ui.pump_for(Duration::from_secs(2)).await;
    }
    ui.pump_for(Duration::from_secs(25)).await;
    let used = count(from, "emoji used");
    let written = of(&used, "chat.dirac.emoji_usage");
    assert!((1..=2).contains(&written), "{written} times: {used:#?}");
    // One answer serves the automatic restore and what the settings show.
    assert_eq!(of(&started, VERSION), 1, "{started:#?}");
    let again: Vec<_> = proxy
        .lines("room_keys/version")
        .into_iter()
        .filter(|(at, _)| *at > from_start + Duration::from_secs(10) && *at < from)
        .collect();
    assert!(again.is_empty(), "asked again: {again:?}");
    assert_eq!(of(&talked, VERSION), 0, "{talked:#?}");
    drop((ui, writer_ui));
    backend.shutdown().await;
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
}

/// A message as another client sends it.
async fn say(client: &OtherClient, room_id: &str, content: serde_json::Value) -> String {
    let txn = matrix_sdk::ruma::TransactionId::new();
    let path = format!("rooms/{room_id}/send/m.room.message/{txn}");
    let url = format!("{}/_matrix/client/v3/{path}", client.homeserver);
    let request = client.http.put(url).bearer_auth(&client.token);
    let answer = request
        .header("Content-Type", "application/json")
        .body(content.to_string())
        .send()
        .await
        .expect("a message sent");
    let sent = super::json_of(answer).await;
    sent["event_id"].as_str().expect("its event").to_owned()
}

/// The account read the room up to this event, on another device.
async fn read_up_to(client: &OtherClient, room_id: &str, event_id: &str) {
    let path = format!("rooms/{room_id}/receipt/m.read/{event_id}");
    let url = format!("{}/_matrix/client/v3/{path}", client.homeserver);
    let request = client.http.post(url).bearer_auth(&client.token);
    let answer = request
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await
        .expect("a receipt sent");
    assert!(answer.status().is_success(), "{answer:?}");
}

/// What was written while the device was off, more than a sync brings, counts
/// without a room being opened: mentions, threads and encrypted rooms too.
/// Where the homeserver's sync counts nothing, one request for its list of
/// notifications does it, after a start and after an absence, and there is
/// none in use (`DIRAC_TEST_IN_USE` seconds; from 300 on an absence follows).
#[tokio::test(flavor = "multi_thread")]
async fn what_a_sync_skipped_is_asked_for_once() {
    const LIST: &str = "v3/notifications";
    const PLAIN: u64 = 60;
    const SECRET: u64 = 25;
    let in_use = std::env::var("DIRAC_TEST_IN_USE")
        .ok()
        .and_then(|secs| secs.parse().ok())
        .unwrap_or(60);
    let _one = ONE.lock().await;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let once = usize::from(!counts_unread(&homeserver).await);
    let how = Arc::new(AtomicU8::new(PASSES));
    let proxy = Proxy::start(&homeserver, {
        let how = how.clone();
        move |_: &Seen<'_>| match how.load(SeqCst) {
            REFUSES => Verdict::Drop,
            _ => Verdict::Forward,
        }
    })
    .await;
    let writer_dir = data_dir("requests-skipped-writer");
    let writer_backend = start(&writer_dir).await;
    let mut there = Ui::connect(&writer_backend);
    let writer = login(&mut there, &homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let account = &accounts[STALL_ACCOUNTS.start + 1];
    let elsewhere = OtherClient::login(&homeserver, account).await;
    let dir = data_dir("requests-skipped");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, account).await;

    let mut chats = Vec::new();
    for encrypted in [false, true] {
        let mut request = json!({ "name": "Skipped", "invite": [me], "preset": "private_chat" });
        if encrypted {
            request["initial_state"] = json!([{
                "type": "m.room.encryption", "state_key": "",
                "content": { "algorithm": "m.megolm.v1.aes-sha2" },
            }]);
        }
        let room_id = there
            .request::<p::RoomCreate>(Some(&writer), CreateRoomParams { request })
            .await
            .room_id;
        elsewhere.join(&room_id).await;
        super::joined_in_list(&mut ui, &me, &room_id).await;
        super::joined_in_list(&mut there, &writer, &room_id).await;
        chats.push(room_id);
    }
    let [plain, secret] = &chats[..] else {
        unreachable!()
    };
    let secret_there = there
        .subscribe::<p::Timeline>(Some(&writer), live_timeline(secret))
        .await;
    let client = OtherClient::login(&homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let text = |body: String| json!({ "msgtype": "m.text", "body": body });
    let named = |body: &str| json!({ "msgtype": "m.text", "body": body, "m.mentions": { "user_ids": [me] } });
    let whisper = async |there: &mut Ui, content| {
        super::send_text(there, &writer, secret_there, secret, content, None).await
    };
    let root = say(&client, plain, text("root".into())).await;
    let known = whisper(&mut there, text("known".into())).await;
    for (room_id, event) in [(plain, &root), (secret, &known)] {
        read_up_to(&elsewhere, room_id, event).await;
    }
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.wait(rooms, "both read", |r| {
        let read = |id: &String| unread_of(r, id) == Some((0, 0, 0, false));
        (read(plain) && read(secret)).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;

    let mut reply = named("in a thread");
    reply["m.relates_to"] = json!({
        "rel_type": "m.thread", "event_id": root,
        "is_falling_back": true, "m.in_reply_to": { "event_id": root },
    });
    say(&client, plain, reply).await;
    say(&client, plain, named("early")).await;
    for index in 2..PLAIN {
        say(&client, plain, text(format!("away {index}"))).await;
    }
    whisper(&mut there, named("early")).await;
    for index in 1..SECRET {
        whisper(&mut there, text(format!("away {index}"))).await;
    }

    let from = std::time::Instant::now();
    let asked = || -> Vec<String> {
        let lines = proxy.lines(LIST).into_iter();
        lines
            .filter(|(at, _)| *at >= from)
            .map(|(_, line)| line)
            .collect()
    };
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let of_room = |r: &super::support::Replica, id: &str| {
        unread_of(r, id).map(|(messages, _, mentions, _)| (messages, mentions))
    };
    ui.wait(rooms, "everything written meanwhile to count", |r| {
        let now = (of_room(r, plain)?, of_room(r, secret)?);
        // A homeserver's own count does not see into an encrypted room, nor
        // has it a mention apart from a thread's.
        let whole = now.0.0 == PLAIN && now.1.0 == SECRET;
        (whole && (once == 0 || (now.0.1 == 2 && now.1.1 == 1))).then_some(())
    })
    .await;
    eprintln!("MEASURE counted after {:.2?}", from.elapsed());
    assert_eq!(asked().len(), once, "{:?}", asked());
    assert!(
        asked().iter().all(|line| line.ends_with("?limit=100")),
        "{:?}",
        asked()
    );

    // In use, with bursts that syncs skip parts of.
    for _ in 0..3 {
        ui.pump_for(Duration::from_secs(in_use / 3)).await;
        let hurried = (0..10).map(|_| say(&client, plain, text("in a hurry".into())));
        futures_util::future::join_all(hurried).await;
    }
    ui.pump_for(Duration::from_secs(5)).await;
    assert_eq!(asked().len(), once, "in use: {:?}", asked());

    // Read on another device: gone here.
    let last = say(&client, plain, text("last".into())).await;
    read_up_to(&elsewhere, plain, &last).await;
    ui.wait(rooms, "the room read elsewhere", |r| {
        (of_room(r, plain)? == (0, 0)).then_some(())
    })
    .await;

    if in_use >= 300 {
        how.store(REFUSES, SeqCst);
        ui.pump_for(Duration::from_secs(5)).await;
        for index in 0..PLAIN {
            say(&client, plain, text(format!("gone {index}"))).await;
        }
        ui.pump_for(Duration::from_secs(70)).await;
        how.store(PASSES, SeqCst);
        ui.until_within(
            Duration::from_secs(60),
            "what came meanwhile to count",
            |ui| (of_room(ui.replica(rooms), plain)?.0 == PLAIN).then_some(()),
        )
        .await;
        ui.pump_for(Duration::from_secs(30)).await;
        assert_eq!(asked().len(), 2 * once, "after an absence: {:?}", asked());
    }
    drop((ui, there));
    backend.shutdown().await;
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
}

/// How many threads the room opened below has.
const THREADS: usize = 20;

/// Opening a room with many threads costs the homeserver one page of their
/// list, and no question about edits where that page says it all. Where it
/// does not, the questions come a few at a time and once: not when the room
/// is opened again. Every thread reads as its newest edit.
#[tokio::test(flavor = "multi_thread")]
async fn a_room_with_many_threads_is_opened_with_few_questions() {
    let _one = ONE.lock().await;
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let writer = super::sdk_client(&homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let reads = super::sdk_client(&homeserver, &accounts[STALL_ACCOUNTS.start + 1]).await;
    let request = matrix_sdk::ruma::api::client::room::create_room::v3::Request::new();
    let room = writer.create_room(request).await.expect("the room");
    let reader_id = reads.user_id().unwrap();
    room.invite_user_by_id(reader_id).await.expect("invited");
    let own = reads.join_room_by_id(room.room_id()).await;
    let own = own.expect("joined");
    let send = async |content: Value| {
        let sent = room.send_raw("m.room.message", content).await;
        sent.expect("sent").response.event_id.to_string()
    };
    let text = |body: &str| json!({ "msgtype": "m.text", "body": body });
    let edit = async |target: &str, body: &str| {
        let mut content = text(&format!("* {body}"));
        content["m.new_content"] = text(body);
        content["m.relates_to"] = json!({ "rel_type": "m.replace", "event_id": target });
        send(content).await;
    };
    // Every fourth root and every fifth reply was edited.
    let mut first_reply = String::new();
    let mut expected = Vec::new();
    for n in 0..THREADS {
        let (mut asks, mut says) = (format!("question {n}"), format!("answer {n}"));
        let root = send(text(&asks)).await;
        let mut content = text(&says);
        content["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": root });
        let reply = send(content).await;
        if n == 0 {
            first_reply = reply.clone();
        }
        if n % 4 == 1 {
            asks = format!("question {n}, edited");
            edit(&root, &asks).await;
        }
        if n % 5 == 2 {
            says = format!("answer {n}, edited");
            edit(&reply, &says).await;
        }
        expected.push((root, asks, says));
    }
    for n in 0..WRITTEN {
        send(text(&format!("aside {n}"))).await;
    }
    // The newest message is the reader's own, from elsewhere: the sync that
    // opens the room then leaves a gap, with nothing missing after it.
    let sent = own.send_raw("m.room.message", text("the last word")).await;
    sent.expect("sent");

    let away = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let proxy = Proxy::start(&homeserver, {
        let away = away.clone();
        move |_: &Seen<'_>| match away.load(SeqCst) {
            true => Verdict::Answer(429, json!({ "errcode": "M_UNKNOWN", "error": "no" })),
            false => Verdict::Forward,
        }
    })
    .await;
    let dir = data_dir("requests-many-threads");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let reader = login(&mut ui, &proxy.url, &accounts[STALL_ACCOUNTS.start + 1]).await;
    let room_id = room.room_id().to_string();
    // Of how many messages the homeserver's list does not tell whether they
    // were edited: of none on Synapse, of the replies on Continuwuity.
    let whole = matrix_sdk::room::ListThreadsOptions {
        limit: Some(30u32.into()),
        ..Default::default()
    };
    let list = own.list_threads(whole).await.expect("the list");
    let list: Vec<Value> = list
        .chunk
        .iter()
        .map(|root| serde_json::from_str(root.raw().json().get()).unwrap())
        .collect();
    assert_eq!(list.len(), THREADS);
    let relations = "/unsigned/m.relations";
    let unsaid: usize = [
        format!("{relations}/m.replace"),
        format!("{relations}/m.thread/latest_event{relations}/m.replace"),
    ]
    .iter()
    .map(|edit| {
        let told = list.iter().any(|root| root.pointer(edit).is_some());
        if told { 0 } else { THREADS }
    })
    .sum();
    eprintln!("MEASURE the list leaves {unsaid} messages open");

    // Opened at once, before the app warms its rooms.
    super::joined_in_list(&mut ui, &reader, &room_id).await;
    let params = RoomParams {
        room_id: room_id.clone(),
    };
    let mut visits = Vec::new();
    for visit in ["the first time", "again", "after a gap", "a gap meanwhile"] {
        let gap = visit.contains("gap");
        let mut open = None;
        if visit == "a gap meanwhile" {
            // Open for longer than the list is waited for.
            let threads = ui.subscribe::<p::Threads>(Some(&reader), params.clone());
            open = Some(threads.await);
            ui.pump_for(Duration::from_secs(12)).await;
        }
        if gap {
            // The next sync skips an edit of a thread's root and one of its
            // latest reply.
            away.store(true, SeqCst);
            let (root, asks, says) = &mut expected[0];
            *asks = format!("question 0, {visit}");
            *says = format!("answer 0, {visit}");
            for n in 0..2 * WRITTEN {
                // Not first: a sync that waits already brings that. Nor
                // among the newest, which are read from the gap right away.
                if n == WRITTEN / 3 {
                    edit(root, asks).await;
                    edit(&first_reply, says).await;
                }
                send(text(&format!("meanwhile {n}"))).await;
            }
            away.store(false, SeqCst);
        }
        let from = std::time::Instant::now();
        // The room open beside the list fills its gap, edits and all: there
        // the list is on its own.
        let timeline = if gap {
            None
        } else {
            let timeline = live_timeline(&room_id);
            Some(ui.subscribe::<p::Timeline>(Some(&reader), timeline).await)
        };
        let threads = match open {
            Some(threads) => threads,
            None => {
                let threads = ui.subscribe::<p::Threads>(Some(&reader), params.clone());
                threads.await
            }
        };
        ui.until_within(Duration::from_secs(120), "every thread as edited", |ui| {
            let shown = &ui.replica(threads).keyed;
            expected
                .iter()
                .all(|(root, asks, says)| {
                    shown.get(root).is_some_and(|thread| {
                        thread["root"]["body"]["content"]["body"] == **asks
                            && thread["latest"]["body"]["content"]["body"] == **says
                    })
                })
                .then_some(())
        })
        .await;
        eprintln!(
            "MEASURE every thread as edited after {:.1?}",
            from.elapsed()
        );
        ui.pump_for(Duration::from_secs(15)).await;
        ui.unsubscribe(threads);
        if let Some(timeline) = timeline {
            ui.unsubscribe(timeline);
        }
        let mut asked = Vec::new();
        for (at, line) in proxy.lines("") {
            if at >= from && !line.contains(SYNC) {
                let after = at.duration_since(from).as_millis();
                let query = line.split('?').nth(1).unwrap_or("").to_owned();
                let line = format!("{} {query}", endpoint(&line));
                eprintln!("{visit} {after:>6} ms {line}");
                asked.push(line);
            }
        }
        let count = |part: &str| asked.iter().filter(|line| line.contains(part)).count();
        // Those of the list alone: after a gap the counts of the threads are
        // asked for too, with larger pages.
        let counted = (count("/threads limit=30"), count("/m.replace"));
        eprintln!("MEASURE {visit}: {counted:?} of {}", asked.len());
        visits.push(counted);
        ui.pump_for(Duration::from_secs(3)).await;
    }
    let [(pages, edits), again, after_gap @ ..] = &visits[..] else {
        panic!("{visits:?}");
    };
    assert_eq!(*pages, 1, "the list");
    assert!(*edits <= unsaid, "{edits} asked for, {unsaid} not told");
    assert_eq!(*again, (0, 0), "opened again");
    for (pages, edits) in after_gap {
        // The gap may come after the list was asked for.
        assert!((1..=2).contains(pages), "after a gap: {pages}");
        assert!(
            *edits <= unsaid,
            "after a gap: {edits} asked for, {unsaid} not told"
        );
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A homeserver that answers the room list's sync at once and with nothing
/// new, over and over, is asked a few times a second and not as fast as it
/// answers. What it has to say afterwards is shown soon, and messages that
/// come one after the other are never waited with.
#[tokio::test(flavor = "multi_thread")]
async fn repeated_answers_are_asked_for_slowly() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("repeated").await else {
        return;
    };
    let patience = Duration::from_secs(20);
    let mut took = Vec::new();
    for n in 0..30 {
        let sent = std::time::Instant::now();
        open.hears(&format!("ordinary {n}"), patience).await;
        took.push(sent.elapsed());
    }
    took.sort();
    eprintln!(
        "MEASURE an ordinary message is shown after {:.0?}, at most {:.0?}",
        took[took.len() / 2],
        took[took.len() - 1]
    );

    let lasts = Duration::from_secs(3);
    open.how.store(REPEATS, SeqCst);
    // Ends the long poll that is there. Whether it still shows depends on what
    // else ended it.
    open.write("the last news").await;
    let refused = open.refused.clone();
    open.ui
        .until_within(patience, "a repeated answer", |_| {
            (!refused.lock().unwrap().is_empty()).then_some(())
        })
        .await;
    open.ui.pump_for(lasts).await;
    let asked = open.refused.lock().unwrap().len();
    open.how.store(PASSES, SeqCst);
    let sent = std::time::Instant::now();
    open.hears("the next news", patience).await;
    let shown = sent.elapsed();
    eprintln!("MEASURE {asked} requests in {lasts:.0?} of repeated answers, then news {shown:.0?}");
    assert!(
        (5..=20).contains(&asked),
        "{asked} requests in {lasts:.0?} of repeated answers"
    );
    assert!(shown < Duration::from_secs(2), "the news took {shown:.0?}");
    open.close().await;
}
