//! What a large account costs, measured without a homeserver: 2,000 rooms,
//! 200 spaces, a room with 50,000 members and 300,000 messages, all made up,
//! served by a homeserver that lives in a process of its own.
//!
//!     cargo run --release -p dirac-core --features live-tests --example scale -- <folder>
//!
//! Every step runs in a new process, so that a start is a cold one and the
//! memory is that step's own. Output is one JSON object per measurement:
//! `ms` is the time until what is named was there, `cpu_ms` the processor
//! time of the backend's process until it was quiet again, `wrote_kib` what it
//! handed the system to write, `rss_mib` its memory then and `live_mib` what it
//! had allocated.
//!
//! The steps, each also run alone as `scale <step> <folder> <server>`:
//! `fill` signs in and takes the account in, `start` starts on it again with
//! nothing new, `behind` starts with news in 500 rooms, `use` opens rooms,
//! syncs, searches and then does nothing. `scale server <port>` is the
//! homeserver. `SCALE_ROOMS`, `SCALE_SPACES`, `SCALE_MEMBERS` and
//! `SCALE_MESSAGES` make a smaller or larger account, `SCALE_KEYED=1` encrypts
//! the stores as the desktop app does.

#![recursion_limit = "256"]

#[path = "../tests/support/mod.rs"]
mod support;

#[path = "scale/homeserver.rs"]
mod homeserver;
#[path = "scale/measure.rs"]
mod measure;

use std::{
    path::{Path, PathBuf},
    process::{Command as Process, Stdio},
    sync::Arc,
    time::{Duration, Instant},
};

use dirac_core::{
    Backend,
    host::native::DirHost,
    protocol::{
        self as p, Empty,
        auth::LoginPasswordParams,
        rooms::RoomParams,
        search::{SearchFilter, SearchParams, SetIndexingParams},
        timeline::TimelineParams,
    },
    store_key::StoreKey,
};
use homeserver::Account;
use measure::{Allocations, Span};
use serde_json::json;
use support::Ui;

#[global_allocator]
static ALLOCATIONS: Allocations = Allocations;

const PATIENCE: Duration = Duration::from_secs(900);
/// How long the backend may take to come to rest.
const REST: Duration = Duration::from_secs(60);

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    match arguments[..] {
        ["server", port] => homeserver::run(Account::from_env(), port.parse().expect("a port")),
        ["fill", dir, server] => run(fill(dir.into(), server.to_owned())),
        ["start", dir, server] => run(again(dir.into(), server.to_owned(), "start")),
        ["behind", dir, server] => run(again(dir.into(), server.to_owned(), "behind")),
        ["use", dir, server] => run(in_use(dir.into(), server.to_owned())),
        [dir] => everything(Path::new(dir)),
        _ => eprintln!("usage: scale <folder>"),
    }
}

fn run(step: impl Future<Output = ()>) {
    if std::env::var_os("RUST_LOG").is_some() {
        tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
            .with_writer(std::io::stderr)
            .init();
    }
    let runtime = dirac_core::runtime::runtime().expect("a runtime");
    runtime.block_on(step);
    runtime.shutdown_timeout(Duration::from_secs(10));
}

fn everything(dir: &Path) {
    let program = std::env::current_exe().expect("this program");
    let mut server = Process::new(&program)
        .args(["server", "0"])
        .stdout(Stdio::piped())
        .spawn()
        .expect("the homeserver starts");
    let mut address = String::new();
    std::io::BufRead::read_line(
        &mut std::io::BufReader::new(server.stdout.take().expect("its output")),
        &mut address,
    )
    .expect("its address");
    for step in ["fill", "start", "behind", "use"] {
        let status = Process::new(&program)
            .arg(step)
            .arg(dir)
            .arg(address.trim())
            .status()
            .expect("the step runs");
        assert!(status.success(), "{step} failed");
    }
    let _ = server.kill();
    let _ = server.wait();
}

/// A backend on `dir` as the desktop app starts one: alone on its stores,
/// and with `SCALE_KEYED` with them encrypted.
async fn backend(dir: &Path) -> Backend {
    let key = std::env::var_os("SCALE_KEYED").map(|_| StoreKey::new([7; 32]));
    let host = Arc::new(DirHost::new(dir, "Dirac scale").with_store_key(key));
    host.take_root_lock(Duration::from_secs(10))
        .expect("nobody else on the folder");
    Backend::start(host).await.expect("the backend starts")
}

/// The streams the web client holds for an account whatever it shows.
async fn window(ui: &mut Ui, account: &str) -> (u32, u32) {
    let rooms = ui.subscribe::<p::Rooms>(Some(account), Empty {}).await;
    let spaces = ui.subscribe::<p::Spaces>(Some(account), Empty {}).await;
    ui.subscribe::<p::SessionStream>(Some(account), Empty {})
        .await;
    ui.subscribe::<p::InViewStream>(Some(account), Empty {})
        .await;
    ui.subscribe::<p::TypingRooms>(Some(account), Empty {})
        .await;
    ui.subscribe::<p::IncomingCalls>(Some(account), Empty {})
        .await;
    ui.subscribe::<p::OwnPresenceStream>(Some(account), Empty {})
        .await;
    ui.subscribe::<p::SearchIndexStream>(Some(account), Empty {})
        .await;
    (rooms, spaces)
}

/// Takes in what the backend says until it neither says nor does anything
/// for two seconds, as far as that shows in its processor time. Says so when
/// it never came to rest.
async fn settle(ui: &mut Ui) {
    let mut busy = measure::cpu();
    let mut quiet = Instant::now();
    let patience = Instant::now() + REST;
    while quiet.elapsed() < Duration::from_secs(2) {
        if Instant::now() > patience {
            println!("{}", json!({ "no_rest_within_s": REST.as_secs() }));
            return;
        }
        ui.pump_for(Duration::from_millis(200)).await;
        let now = measure::cpu();
        // Less than a hundredth of a core, which the looks here take.
        if now - busy > Duration::from_millis(6) {
            quiet = Instant::now();
        }
        busy = now;
    }
}

async fn fill(dir: PathBuf, server: String) {
    let account = Account::from_env();
    let backend = backend(&dir).await;
    let mut ui = Ui::connect(&backend);
    let pending = ui
        .request::<p::AccountsBeginLogin>(None, Default::default())
        .await
        .account;
    ui.discover(&pending, &server).await;
    let mut span = Span::new("sign in, whole room list");
    let me = ui
        .request::<p::AuthLoginPassword>(
            Some(&pending),
            LoginPasswordParams {
                server: server.clone(),
                user: "me".to_owned(),
                password: "secret".to_owned(),
                device_name: None,
            },
        )
        .await
        .account;
    let (rooms, _) = window(&mut ui, &me).await;
    // The web client hands the app's choice to every account.
    ui.request::<p::SearchSetIndexing>(
        Some(&me),
        SetIndexingParams {
            enabled: true,
            only_if_unset: true,
        },
    )
    .await;
    let all = account.rooms + account.spaces;
    ui.until_within(PATIENCE, "every room", |ui| {
        (ui.replica(rooms).keyed.len() == all).then_some(())
    })
    .await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({ "rooms": all }));

    let mut span = Span::new("all messages taken in");
    homeserver::tell(&server, "/control/fill").await;
    ui.until_asked(&server).await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({ "messages": account.messages, "disk_mib": measure::disk_mib(&dir) }));
    homeserver::tell(&server, "/control/log").await;
    backend.shutdown().await;
}

async fn again(dir: PathBuf, server: String, step: &'static str) {
    let account = Account::from_env();
    if step == "behind" {
        homeserver::tell(&server, "/control/changes?rooms=500").await;
    }
    let mut span = Span::new(if step == "behind" {
        "start with news in 500 rooms"
    } else {
        "start"
    });
    let backend = backend(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let me = ui
        .until("the account", |ui| {
            let accounts = &ui.replica(accounts).keyed;
            accounts.keys().next().cloned()
        })
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let all = account.rooms + account.spaces;
    ui.until("every room", |ui| {
        (ui.replica(rooms).keyed.len() == all).then_some(())
    })
    .await;
    span.there();
    ui.unsubscribe(rooms);
    window(&mut ui, &me).await;
    if step == "behind" {
        ui.until_asked(&server).await;
        span.lap("news_ms");
    }
    settle(&mut ui).await;
    span.done(json!({}));
    homeserver::tell(&server, "/control/log").await;
    backend.shutdown().await;
}

async fn open_room(ui: &mut Ui, me: &str, account: &Account, index: usize, what: &'static str) {
    let room_id = account.room_id(index);
    let mut span = Span::new(what);
    let room = ui
        .subscribe::<p::RoomStream>(
            Some(me),
            RoomParams {
                room_id: room_id.clone(),
            },
        )
        .await;
    let timeline = ui
        .subscribe::<p::Timeline>(
            Some(me),
            TimelineParams {
                room_id: room_id.clone(),
                focus: Default::default(),
                show_hidden: false,
            },
        )
        .await;
    ui.until("messages", |ui| {
        (ui.replica(timeline).list.len() > 10).then_some(())
    })
    .await;
    span.there();
    settle(ui).await;
    span.done(json!({ "items": ui.replica(timeline).list.len() }));
    ui.unsubscribe(timeline);
    ui.unsubscribe(room);
}

async fn in_use(dir: PathBuf, server: String) {
    let account = Account::from_env();
    let backend = backend(&dir).await;
    let mut ui = Ui::connect(&backend);
    let accounts = ui.subscribe::<p::Accounts>(None, Empty {}).await;
    let me = ui
        .until("the account", |ui| {
            ui.replica(accounts).keyed.keys().next().cloned()
        })
        .await;
    let (rooms, _) = window(&mut ui, &me).await;
    settle(&mut ui).await;

    open_room(&mut ui, &me, &account, 5, "open a room").await;
    open_room(&mut ui, &me, &account, 5, "open it again").await;
    open_room(&mut ui, &me, &account, 1, "open a room with many messages").await;
    open_room(&mut ui, &me, &account, 0, "open the room of many members").await;

    let mut span = Span::new("list the many members");
    let members = ui
        .subscribe::<p::Members>(
            Some(&me),
            RoomParams {
                room_id: account.room_id(0),
            },
        )
        .await;
    span.lap("first_ms");
    ui.until_within(PATIENCE, "every member", |ui| {
        (ui.replica(members).keyed.len() >= account.members).then_some(())
    })
    .await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({}));

    let mut span = Span::new("one message in the room of many members, its members listed");
    homeserver::tell(&server, "/control/burst?room=0&events=1&each=1").await;
    ui.until_asked(&server).await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({}));
    ui.unsubscribe(members);

    let mut span = Span::new("a sync with news in 500 rooms");
    homeserver::tell(&server, "/control/changes?rooms=500").await;
    ui.until_asked(&server).await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({}));

    let mut span = Span::new("the same with one message in one room");
    homeserver::tell(&server, "/control/burst?room=7&events=1&each=1").await;
    ui.until_asked(&server).await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({}));

    let timeline = ui
        .subscribe::<p::Timeline>(
            Some(&me),
            TimelineParams {
                room_id: account.room_id(3),
                focus: Default::default(),
                show_hidden: false,
            },
        )
        .await;
    settle(&mut ui).await;
    let mut span = Span::new("a burst of 1,000 messages in the open room, ten a sync");
    homeserver::tell(&server, "/control/burst?room=3&events=1000&each=10").await;
    ui.until_asked(&server).await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({ "items": ui.replica(timeline).list.len() }));
    let mut span = Span::new("a burst of 1,000 messages, a room each");
    homeserver::tell(&server, "/control/scatter?events=1000").await;
    ui.until_asked(&server).await;
    span.there();
    settle(&mut ui).await;
    span.done(json!({}));
    ui.unsubscribe(timeline);

    for (what, text) in [
        ("search a rare word", "lighthouse"),
        ("search a common word", "water"),
    ] {
        let mut span = Span::new(what);
        let page = ui
            .request::<p::SearchMessages>(
                Some(&me),
                SearchParams {
                    filter: SearchFilter {
                        rooms: (0..account.rooms)
                            .map(|room| account.room_id(room))
                            .collect(),
                        terms: text.to_owned(),
                        ..Default::default()
                    },
                    order: Default::default(),
                    limit: 20,
                    cursor: None,
                },
            )
            .await;
        span.there();
        span.done(json!({ "results": page.results.len() }));
    }

    settle(&mut ui).await;
    let mut span = Span::new("a minute of nothing");
    // Without `pump_for`, which looks every 50 milliseconds.
    let until = Instant::now() + Duration::from_secs(60);
    while let Some(left) = until.checked_duration_since(Instant::now()) {
        ui.pump(left).await;
    }
    span.there();
    span.done(json!({ "rooms": ui.replica(rooms).keyed.len() }));
    homeserver::tell(&server, "/control/log").await;
    span = Span::new("close");
    backend.shutdown().await;
    span.there();
    span.done(json!({ "disk_mib": measure::disk_mib(&dir) }));
}

/// Waits until the backend took in everything the homeserver had for it: it
/// asks for more once it did.
trait UntilAsked {
    async fn until_asked(&mut self, server: &str);
}

impl UntilAsked for Ui {
    async fn until_asked(&mut self, server: &str) {
        let patience = Instant::now() + PATIENCE;
        loop {
            if homeserver::tell(server, "/control/waiting").await == json!(true) {
                return;
            }
            assert!(Instant::now() < patience, "the backend never asked again");
            self.pump_for(Duration::from_millis(5)).await;
        }
    }
}
