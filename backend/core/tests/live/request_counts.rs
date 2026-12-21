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
    CreateRoomParams, Empty, Ui, Verdict, data_dir, json, live, live_timeline, login, messages, p,
    start, tokio,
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
            let named = part.starts_with(['@', '!', '$', '%']) || part.len() > 40;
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
    ui.subscribe::<p::PresenceStream>(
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
        let mut counts = BTreeMap::new();
        for (at, line) in self.proxy.lines("") {
            if at >= from {
                *counts.entry(endpoint(&line)).or_default() += 1;
            }
        }
        eprintln!(
            "MEASURE requests in {COUNTED:?}, {what}: {} {counts:#?}",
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

/// An account with a room open that nothing happens in costs its two long
/// polls, its own presence and a look at who is shown, and nothing else.
#[tokio::test(flavor = "multi_thread")]
async fn a_quiet_room_costs_few_requests() {
    let _one = ONE.lock().await;
    let Some(mut open) = opened("quiet").await else {
        return;
    };
    let unused = open.count("nobody at the window").await;
    let account = open.reader.clone();
    open.ui
        .request::<p::PresenceInUse>(Some(&account), Empty {})
        .await;
    open.ui.pump_for(Duration::from_secs(5)).await;
    let used = open.count("someone at the window").await;
    for (counts, polls) in [(&unused, 10), (&used, 28)] {
        assert!(of(counts, "_msc3575/sync") <= polls, "{counts:#?}");
        // What keeps an idle account idle on Synapse, and only there.
        assert!(of(counts, "GET v3/sync") <= 7, "{counts:#?}");
        // The other member's, and the account's own.
        assert!(of(counts, "GET v3/presence/") <= 8, "{counts:#?}");
        assert!(of(counts, "/read_markers") <= 7, "{counts:#?}");
        let named =
            of(counts, "/sync") + of(counts, "GET v3/presence/") + of(counts, "/read_markers");
        // Room for one pass of a rare net.
        assert!(total(counts) <= named + 3, "{counts:#?}");
    }
    open.close().await;
}

/// A homeserver that refuses everything, or takes long over each answer,
/// gets fewer requests than one that answers at once, and what was written
/// meanwhile shows once it answers again.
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
    assert!(slow <= healthy, "{slow} when slow, {healthy} before");
    open.how.store(REFUSES, SeqCst);
    let refused = total(&open.count("refusing").await);
    assert!(refused < healthy, "{refused} refused, {healthy} before");
    open.how.store(PASSES, SeqCst);
    open.hears("written after the refusals", Duration::from_secs(90))
        .await;
    open.close().await;
}
