//! How many requests the homeserver gets from an account nobody writes to,
//! with a room and its member list open, and that a homeserver that refuses
//! or is slow gets fewer of them, not more.

use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering::SeqCst},
    },
    time::Duration,
};

use super::{
    CreateRoomParams, Empty, TypingParams, Ui, Verdict, data_dir, json, live, live_timeline, login,
    messages, p, start, tokio,
};
use crate::{
    stall::{ONE, STALL_ACCOUNTS},
    support::{Proxy, Seen},
};

const PASSES: u8 = 0;
const REFUSES: u8 = 1;
const SLOW: u8 = 2;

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
/// passes, refuses or delays everything.
struct Opened {
    ui: Ui,
    reader: String,
    proxy: Proxy,
    how: Arc<AtomicU8>,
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
    let proxy = Proxy::start(&homeserver, {
        let how = how.clone();
        move |_: &Seen<'_>| match how.load(SeqCst) {
            REFUSES => Verdict::Answer(
                429,
                json!({ "errcode": "M_UNKNOWN", "error": "Server is unavailable" }),
            ),
            SLOW => Verdict::Hold(SLOW_BY),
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
        self.writer
            .get_room(&matrix_sdk::ruma::RoomId::parse(&self.room_id).unwrap())
            .expect("the writer's room")
            .send(
                matrix_sdk::ruma::events::room::message::RoomMessageEventContent::text_plain(body),
            )
            .await
            .expect("the message");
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

    async fn close(self) {
        drop(self.ui);
        self.backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&self.dir);
    }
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
    /// classic syncs.
    beats: usize,
    /// Looks at presence, the account's own and others'.
    looks: usize,
    /// Everything else together: one pass of a rare net.
    rest: usize,
}

fn within(counts: &BTreeMap<String, usize>, what: &str, ceiling: Ceiling) {
    let polls = of(counts, "_msc3575/sync");
    let beats = of(counts, "GET v3/sync") + of(counts, "/read_markers");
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
            looks: 1,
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
            beats: 6,
            looks: 4,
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
            beats: 6,
            looks: 1,
            rest: 3,
        },
    );
    online.abort();
    open.close().await;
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
    let besides = total(&counts)
        - of(&counts, "/send/")
        - of(&counts, "/typing/")
        - of(&counts, "_msc3575/sync");
    assert!(besides <= 40, "{counts:#?}");
    open.close().await;
}

/// A homeserver that takes long over each answer gets no more requests than
/// one that answers at once, and one that refuses everything gets few, and
/// fewer the longer it does; what was written meanwhile shows once it answers
/// again.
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
    let from = std::time::Instant::now();
    let refused = open.count("refusing").await;
    // Not by the count of a quiet account that is answered, which asks twice
    // in half a minute: the pauses grow until it is asked as rarely.
    assert!(total(&refused) <= 24, "{refused:#?}");
    let late = open
        .proxy
        .times("")
        .into_iter()
        .filter(|at| at.duration_since(from) > COUNTED / 2)
        .count();
    assert!(late * 2 <= total(&refused), "{late} of {refused:#?}");
    open.how.store(PASSES, SeqCst);
    open.hears("written after the refusals", Duration::from_secs(90))
        .await;
    open.close().await;
}

/// An account whose keys are backed up asks about the backup as it starts,
/// and not again while nothing changes it, nor in a conversation in an
/// encrypted room. The homeserver is a little way off, as most are.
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
    // One for the automatic restore, one for what the settings show.
    let asked = of(&started, VERSION);
    assert!((1..=3).contains(&asked), "{asked} times: {started:#?}");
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
