//! Messages keep coming while requests hang, are cut short or are refused
//! on the way to the homeserver, and the session never shows itself
//! connected while none can come.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    session::{SyncStall, SyncStallDoing, SyncStallSync},
    timeline::SendParams,
};

use super::{
    CreateRoomParams, Focus, Ui, Verdict, data_dir, json, live, live_timeline, login, messages, p,
    start, tokio,
};
use crate::support::{Proxy, Seen};
use tokio::time::Instant;

/// The accounts only these tests and those of `request_counts` use.
pub(super) const STALL_ACCOUNTS: std::ops::Range<usize> = 51..53;
/// The tests share them: one at a time.
pub(super) static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// How long the page waits before it shows the banner, and before it takes
/// it away (SyncStatus.tsx).
const SHOW_AFTER: Duration = Duration::from_secs(5);
const HIDE_AFTER: Duration = Duration::from_secs(2);

/// Which of the sync's two connections a request belongs to.
fn connection<'a>(request: &'a Seen<'_>) -> Option<&'a str> {
    (request.method == "POST" && request.path.ends_with("/sync"))
        .then(|| request.body["conn_id"].as_str())
        .flatten()
}

/// What happened to the messages of one run, in time since the faults began.
struct Report {
    /// When each message was sent, and how long after it was shown.
    delays: Vec<(Duration, Option<Duration>)>,
    /// When the session's sync state changed, and to what.
    states: Vec<(Duration, String)>,
    ended: Duration,
    /// What the reader's device noted.
    stalls: Vec<SyncStall>,
}

impl Report {
    fn worst(&self) -> Duration {
        self.delays
            .iter()
            .map(|(sent, delay)| delay.unwrap_or(self.ended.saturating_sub(*sent)))
            .max()
            .unwrap_or_default()
    }

    /// When the page showed the banner.
    fn banner(&self) -> Vec<(Duration, Duration)> {
        let mut shown = Vec::new();
        let mut since: Option<Duration> = None;
        let mut edges: Vec<(Duration, bool)> = self
            .states
            .iter()
            .map(|(at, state)| (*at, state == "offline" || state == "error"))
            .collect();
        edges.dedup_by_key(|(_, down)| *down);
        for (index, (at, down)) in edges.iter().enumerate() {
            let until = edges.get(index + 1).map_or(self.ended, |(next, _)| *next);
            match (down, since) {
                (true, None) if until - *at > SHOW_AFTER => since = Some(*at + SHOW_AFTER),
                (false, Some(from)) if until - *at > HIDE_AFTER => {
                    shown.push((from, *at + HIDE_AFTER));
                    since = None;
                }
                _ => {}
            }
        }
        if let Some(from) = since {
            shown.push((from, self.ended));
        }
        shown
    }

    /// The longest a message sent was missing with no banner to say so.
    fn longest_silence(&self) -> Duration {
        let banner = self.banner();
        self.delays
            .iter()
            .map(|(sent, delay)| {
                let until = delay.map_or(self.ended, |delay| *sent + delay);
                let mut at = *sent;
                let mut longest = Duration::ZERO;
                for (from, to) in &banner {
                    if *to <= at || *from >= until {
                        continue;
                    }
                    longest = longest.max(from.saturating_sub(at));
                    at = *to;
                }
                longest.max(until.saturating_sub(at))
            })
            .max()
            .unwrap_or_default()
    }

    fn print(&self, name: &str) {
        let mut sorted: Vec<Duration> = self
            .delays
            .iter()
            .map(|(sent, delay)| delay.unwrap_or(self.ended.saturating_sub(*sent)))
            .collect();
        sorted.sort();
        let at = |share: f64| sorted[((sorted.len() - 1) as f64 * share) as usize];
        eprintln!(
            "STALL {name}: {} messages, p50 {:.1?}, p95 {:.1?}, worst {:.1?}, longest silence {:.1?}, never shown {}",
            sorted.len(),
            at(0.5),
            at(0.95),
            self.worst(),
            self.longest_silence(),
            self.delays.iter().filter(|(_, d)| d.is_none()).count(),
        );
        for (sent, delay) in &self.delays {
            if delay.is_none_or(|delay| delay > Duration::from_secs(3)) {
                eprintln!("STALL {name}:   sent at {sent:.1?}, shown after {delay:.1?}");
            }
        }
        eprintln!("STALL {name}:   states {:?}", self.states);
        eprintln!("STALL {name}:   banner {:?}", self.banner());
        eprintln!("STALL {name}:   noted {:?}", self.stalls);
    }
}

/// When a run's faults began: `None` before, when everything passes.
type Began = Arc<Mutex<Option<Instant>>>;

struct Run<'a> {
    name: &'a str,
    encrypted: bool,
    /// How long messages are sent for, and how often.
    lasts: Duration,
    every: Duration,
    /// How long is waited for the last ones.
    tail: Duration,
    /// The writer signs in again this long after the faults began, which
    /// makes the reader ask for the writer's keys.
    new_device_at: Option<Duration>,
    /// The page says that the network changed, this long after the faults
    /// began.
    network_changed_at: Option<Duration>,
    /// Someone uses the reader's app.
    in_use: bool,
}

impl<'a> Run<'a> {
    fn plain(name: &'a str, lasts: Duration) -> Self {
        Self {
            name,
            encrypted: false,
            lasts,
            every: Duration::from_secs(2),
            tail: Duration::from_secs(240),
            new_device_at: None,
            network_changed_at: None,
            in_use: false,
        }
    }
}

/// Signs the reader in through a proxy whose rule gets how long ago the
/// faults began, lets the writer write into a room the reader has open, and
/// reports when each message was shown.
async fn run(
    run: Run<'_>,
    rule: impl Fn(Duration, &Seen<'_>) -> Verdict + Send + Sync + 'static,
) -> Option<Report> {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return None;
    };
    assert!(
        accounts.len() >= STALL_ACCOUNTS.end,
        "these tests need accounts {STALL_ACCOUNTS:?}"
    );
    let _one = ONE.lock().await;
    let began: Began = Default::default();
    let log: Arc<Mutex<Vec<(Instant, String)>>> = Default::default();
    let proxy = Proxy::start(&homeserver, {
        let (began, log) = (began.clone(), log.clone());
        move |request| {
            let Some(at) = *began.lock().unwrap() else {
                return Verdict::Forward;
            };
            let what = connection(request).unwrap_or(request.path).to_owned();
            log.lock().unwrap().push((Instant::now(), what));
            rule(at.elapsed(), request)
        }
    })
    .await;

    let writer_dir = data_dir(&format!("stall-writer-{}", run.name));
    let writer_backend = start(&writer_dir).await;
    let mut writer_ui = Ui::connect(&writer_backend);
    let writer = login(&mut writer_ui, &homeserver, &accounts[STALL_ACCOUNTS.start]).await;
    let dir = data_dir(&format!("stall-{}", run.name));
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    // Another way to the homeserver than through the proxy, for measuring
    // with faults below the requests.
    let reader_url = std::env::var("DIRAC_STALL_READER_URL").unwrap_or_else(|_| proxy.url.clone());
    let reader = login(&mut ui, &reader_url, &accounts[STALL_ACCOUNTS.start + 1]).await;

    let room_id = writer_ui
        .request::<p::RoomCreate>(
            Some(&writer),
            CreateRoomParams {
                request: json!({
                    "invite": [reader],
                    "is_direct": true,
                    "preset": "trusted_private_chat",
                    "initial_state": if run.encrypted {
                        json!([{
                            "type": "m.room.encryption", "state_key": "",
                            // Each message under a key of its own, which the
                            // reader gets over the encryption connection.
                            "content": {
                                "algorithm": "m.megolm.v1.aes-sha2",
                                "rotation_period_msgs": 1,
                            },
                        }])
                    } else {
                        json!([])
                    },
                }),
            },
        )
        .await
        .room_id;
    let rooms = ui
        .subscribe::<p::Rooms>(Some(&reader), super::Empty {})
        .await;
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
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&reader), live_timeline(&room_id))
        .await;
    let session = ui
        .subscribe::<p::SessionStream>(Some(&reader), super::Empty {})
        .await;
    super::joined_in_list(&mut writer_ui, &writer, &room_id).await;
    let writer_timeline = writer_ui
        .subscribe::<p::Timeline>(Some(&writer), live_timeline(&room_id))
        .await;
    super::send_text(
        &mut writer_ui,
        &writer,
        writer_timeline,
        &room_id,
        json!({ "msgtype": "m.text", "body": "before" }),
        None,
    )
    .await;
    ui.wait(timeline, "the message before the faults", |r| {
        messages(&r.list)
            .iter()
            .any(|(_, body)| *body == "before")
            .then_some(())
    })
    .await;
    if run.in_use {
        ui.request::<p::PresenceInUse>(Some(&reader), super::Empty {})
            .await;
    }
    // Both connections wait in a long poll.
    ui.pump_for(Duration::from_secs(3)).await;

    let start_at = Instant::now();
    *began.lock().unwrap() = Some(start_at);
    let sent: Arc<Mutex<Vec<(String, Instant)>>> = Default::default();
    let sending = tokio::spawn({
        let (sent, room_id) = (sent.clone(), room_id.clone());
        let homeserver = homeserver.clone();
        let account = accounts[STALL_ACCOUNTS.start].clone();
        let (lasts, every, new_device_at) = (run.lasts, run.every, run.new_device_at);
        async move {
            let mut again = None;
            let mut index = 0;
            while start_at.elapsed() < lasts {
                if again.is_none() && new_device_at.is_some_and(|at| start_at.elapsed() >= at) {
                    again = Some(super::sdk_client(&homeserver, &account).await);
                }
                let body = format!("message {index}");
                index += 1;
                sent.lock().unwrap().push((body.clone(), Instant::now()));
                writer_ui
                    .request::<p::TimelineSend>(
                        Some(&writer),
                        SendParams {
                            room_id: room_id.clone(),
                            focus: Focus::Live,
                            show_hidden: false,
                            content: json!({ "msgtype": "m.text", "body": body }),
                            event_type: None,
                            reply_to: None,
                            txn_id: None,
                        },
                    )
                    .await;
                let next = Instant::now() + every;
                while Instant::now() < next {
                    writer_ui.pump(Duration::from_millis(100)).await;
                }
            }
            drop(writer_ui);
            writer_backend
        }
    });

    let mut shown: HashMap<String, Instant> = HashMap::new();
    let mut states: Vec<(Duration, String)> = Vec::new();
    let mut network_changed_at = run.network_changed_at;
    loop {
        if network_changed_at.is_some_and(|at| start_at.elapsed() >= at) {
            network_changed_at = None;
            ui.request::<p::SessionNetworkChanged>(Some(&reader), super::Empty {})
                .await;
        }
        ui.pump(Duration::from_millis(50)).await;
        let state = ui.replica(session).value["sync"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if states.last().is_none_or(|(_, last)| *last != state) {
            states.push((start_at.elapsed(), state));
        }
        for (_, body) in messages(&ui.replica(timeline).list) {
            if body.starts_with("message ") && !shown.contains_key(body) {
                shown.insert(body.to_owned(), Instant::now());
            }
        }
        let all = sending.is_finished() && sent.lock().unwrap().len() == shown.len();
        if all || start_at.elapsed() > run.lasts + run.tail {
            break;
        }
    }
    let stalls = ui
        .request::<p::SessionSyncStalls>(Some(&reader), super::Empty {})
        .await;
    let report = Report {
        delays: sent
            .lock()
            .unwrap()
            .iter()
            .map(|(body, at)| {
                (
                    *at - start_at,
                    shown
                        .get(body)
                        .map(|shown| shown.saturating_duration_since(*at)),
                )
            })
            .collect(),
        states,
        ended: start_at.elapsed(),
        stalls,
    };
    report.print(run.name);
    if std::env::var_os("DIRAC_STALL_LOG").is_some() {
        for (at, what) in log.lock().unwrap().iter() {
            eprintln!("STALL {}:   {:.1?} {what}", run.name, *at - start_at);
        }
    }
    let writer_backend = sending.await.expect("the writer");
    drop(ui);
    backend.shutdown().await;
    writer_backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::remove_dir_all(&writer_dir);
    Some(report)
}

/// The scenarios measured, by name (`DIRAC_STALL_SCENARIO`, each if unset).
/// Not a test of its own: `cargo test --test live stall::measure -- --ignored`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "measures for minutes"]
async fn measure() {
    let only = std::env::var("DIRAC_STALL_SCENARIO").ok();
    let wanted = |name: &str| {
        only.as_deref()
            .is_none_or(|only| only.split(',').any(|only| only == name))
    };
    let lasts = std::env::var("DIRAC_STALL_SECS")
        .ok()
        .and_then(|secs| secs.parse().ok())
        .map_or(Duration::from_secs(90), Duration::from_secs);
    let plain = |name| Run::plain(name, lasts);
    let secs = Duration::from_secs;
    let in_window = move |at: Duration| at >= secs(10) && at < secs(70);
    if wanted("steady") {
        run(plain("steady"), |_, _| Verdict::Forward).await;
    }
    if wanted("steady-encrypted") {
        run(
            Run {
                encrypted: true,
                ..plain("steady-encrypted")
            },
            |_, _| Verdict::Forward,
        )
        .await;
    }
    // One request of the room list is never answered.
    if wanted("hang-once") {
        let hung = std::sync::atomic::AtomicBool::new(false);
        run(plain("hang-once"), move |at, request| {
            if at >= secs(10)
                && connection(request) == Some("room-list")
                && !hung.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                return Verdict::Hang;
            }
            Verdict::Forward
        })
        .await;
    }
    // No sync is answered for a minute, everything else is.
    if wanted("hang-window") {
        run(plain("hang-window"), move |at, request| {
            if in_window(at) && connection(request).is_some() {
                return Verdict::Hang;
            }
            Verdict::Forward
        })
        .await;
    }
    // Key requests are refused, or never answered, for a minute.
    for (name, hang) in [("keys-429", false), ("keys-hang", true)] {
        if wanted(name) {
            run(
                Run {
                    encrypted: true,
                    new_device_at: Some(secs(12)),
                    ..plain(name)
                },
                move |at, request| {
                    if in_window(at) && request.path.contains("/keys/") {
                        return if hang {
                            Verdict::Hang
                        } else {
                            Verdict::Answer(
                                429,
                                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Too many" }),
                            )
                        };
                    }
                    Verdict::Forward
                },
            )
            .await;
        }
    }
    // A proxy that cuts a long poll before the homeserver ends it, and
    // messages rarer than that.
    for (name, after) in [("cut-20", 20), ("cut-10", 10)] {
        if wanted(name) {
            run(
                Run {
                    every: secs(7),
                    ..plain(name)
                },
                move |_, request| {
                    if connection(request).is_some() {
                        return Verdict::Within(secs(after), 504);
                    }
                    Verdict::Forward
                },
            )
            .await;
            run(
                Run {
                    every: secs(35),
                    ..plain(name)
                },
                move |_, request| {
                    if connection(request).is_some() {
                        return Verdict::Within(secs(after), 504);
                    }
                    Verdict::Forward
                },
            )
            .await;
        }
    }
    // A busy homeserver: every answer takes some seconds more.
    for (name, more) in [("slow-3", 3), ("slow-8", 8)] {
        if wanted(name) {
            run(plain(name), move |_, _| {
                Verdict::Later(Box::new(move |status, body| {
                    Box::pin(async move {
                        tokio::time::sleep(secs(more)).await;
                        (status, body)
                    })
                }))
            })
            .await;
        }
    }
    // Everything at once, over and over: every five minutes an answer lost,
    // ten seconds of errors, a minute without answers to key requests, half a
    // minute of slow answers, and a quarter of a minute without any.
    if wanted("soak") {
        let lost = std::sync::atomic::AtomicU64::new(0);
        run(
            Run {
                encrypted: true,
                every: secs(4),
                new_device_at: Some(secs(122)),
                ..plain("soak")
            },
            move |at, request| {
                let round = at.as_secs() / 300 + 1;
                let sync = connection(request).is_some();
                match at.as_secs() % 300 {
                    20..60
                        if connection(request) == Some("room-list")
                            && lost.swap(round, std::sync::atomic::Ordering::SeqCst) != round =>
                    {
                        Verdict::Hang
                    }
                    100..110 => Verdict::Answer(502, json!({})),
                    120..180 if request.path.contains("/keys/") => Verdict::Hang,
                    200..230 if sync => Verdict::Later(Box::new(|status, body| {
                        Box::pin(async move {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            (status, body)
                        })
                    })),
                    250..265 if sync => Verdict::Hang,
                    _ => Verdict::Forward,
                }
            },
        )
        .await;
    }
    // A proxy that refuses one request in five.
    if wanted("some-429") {
        let count = std::sync::atomic::AtomicUsize::new(0);
        run(plain("some-429"), move |_, _| {
            let count = count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if count.is_multiple_of(5) {
                return Verdict::Answer(
                    429,
                    json!({ "errcode": "M_UNKNOWN", "error": "Server is unavailable" }),
                );
            }
            Verdict::Forward
        })
        .await;
    }
}

const SECOND: Duration = Duration::from_secs(1);

/// The answer to one long poll is lost on the way, as when the connection
/// under it dies without a word. It is asked for again moments after it was
/// due, not a minute later.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_answer_delays_messages_no_longer_than_its_long_poll() {
    // The poll of 30 s and a margin of 10 s, and what the rig takes.
    lost_answer("lost-answer", false, SECOND * 50).await;
}

/// The same while someone uses the app: the polls are short then.
#[tokio::test(flavor = "multi_thread")]
async fn a_lost_answer_is_found_soon_while_the_app_is_in_use() {
    // The poll of 10 s and a margin of 5 s, and what the rig takes.
    lost_answer("lost-answer-in-use", true, SECOND * 22).await;
}

async fn lost_answer(name: &str, in_use: bool, most: Duration) {
    let lost = std::sync::atomic::AtomicBool::new(false);
    let Some(report) = run(
        Run {
            in_use,
            ..Run::plain(name, SECOND * 60)
        },
        move |at, request| {
            if at >= SECOND * 3
                && connection(request) == Some("room-list")
                && !lost.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                return Verdict::Hang;
            }
            Verdict::Forward
        },
    )
    .await
    else {
        return;
    };
    assert!(report.worst() < most, "late by {:?}", report.worst());
}

/// No sync is answered while someone uses the app: the page shows it within
/// half a minute.
#[tokio::test(flavor = "multi_thread")]
async fn silence_is_shown_soon_while_the_app_is_in_use() {
    const ENDS: Duration = Duration::from_secs(45);
    let Some(report) = run(
        Run {
            in_use: true,
            ..Run::plain("silence-in-use", SECOND * 55)
        },
        move |at, request| {
            if at < ENDS && connection(request).is_some() {
                return Verdict::Hang;
            }
            Verdict::Forward
        },
    )
    .await
    else {
        return;
    };
    let banner = report.banner();
    let [(from, to)] = banner[..] else {
        panic!("one banner: {banner:?}, states {:?}", report.states);
    };
    // The poll, its margin, and the moments before the page shows it.
    assert!(from < SECOND * 30, "shown only after {from:?}");
    assert!(to > ENDS, "taken away at {to:?}, while nothing came");
}

/// No sync is answered for a while, and everything else is: the session
/// shows itself disconnected once an answer is overdue, until one comes, and
/// the messages come soon after the sync is answered again.
#[tokio::test(flavor = "multi_thread")]
async fn a_sync_that_gets_no_answer_is_shown_disconnected() {
    const ENDS: Duration = Duration::from_secs(100);
    let Some(report) = run(Run::plain("silence", SECOND * 110), move |at, request| {
        if at < ENDS && connection(request).is_some() {
            return Verdict::Hang;
        }
        Verdict::Forward
    })
    .await
    else {
        return;
    };
    let banner = report.banner();
    let [(from, to)] = banner[..] else {
        panic!("one banner: {banner:?}, states {:?}", report.states);
    };
    // The poll, its margin, and the moments the page waits.
    assert!(from < SECOND * 55, "shown only after {from:?}");
    assert!(to > ENDS, "taken away at {to:?}, while nothing came");
    let late = report
        .delays
        .iter()
        .map(|(sent, delay)| *sent + delay.expect("every message is shown"))
        .filter(|shown| *shown > ENDS)
        .min()
        .expect("messages sent during the silence");
    // The longest wait for an answer once the homeserver is known to be
    // fast, and the pauses between the tries.
    assert!(late < ENDS + SECOND * 40, "back only at {late:?}");
    assert!(
        report
            .stalls
            .iter()
            .any(|stall| stall.doing == SyncStallDoing::Waiting
                && stall.sync == SyncStallSync::Rooms),
        "noted: {:?}",
        report.stalls
    );
}

/// The page says that the network changed: what the sync waits for on the
/// old connection is asked for again at once.
#[tokio::test(flavor = "multi_thread")]
async fn a_changed_network_is_taken_up_at_once() {
    let changed = SECOND * 8;
    let Some(report) = run(
        Run {
            network_changed_at: Some(changed),
            ..Run::plain("network", SECOND * 20)
        },
        move |at, request| {
            if at < changed && connection(request).is_some() {
                return Verdict::Hang;
            }
            Verdict::Forward
        },
    )
    .await
    else {
        return;
    };
    assert!(report.worst() < SECOND * 15, "late by {:?}", report.worst());
}

/// Requests for other users' keys get no answer: the room keys the same
/// connection brings are not kept waiting for them.
#[tokio::test(flavor = "multi_thread")]
async fn key_requests_without_an_answer_hold_up_no_room_key() {
    let Some(report) = run(
        Run {
            encrypted: true,
            new_device_at: Some(SECOND * 4),
            ..Run::plain("keys", SECOND * 40)
        },
        move |at, request| {
            if at >= SECOND * 2 && request.path.contains("/keys/") {
                return Verdict::Hang;
            }
            Verdict::Forward
        },
    )
    .await
    else {
        return;
    };
    assert!(report.worst() < SECOND * 12, "late by {:?}", report.worst());
}

/// Something between here and the homeserver ends every request after ten
/// seconds: nobody is told of a lost connection, as messages come in time.
#[tokio::test(flavor = "multi_thread")]
async fn long_polls_cut_short_are_no_lost_connection() {
    let Some(report) = run(
        Run {
            every: SECOND * 25,
            ..Run::plain("cut", SECOND * 80)
        },
        move |_, request| {
            if connection(request).is_some() {
                return Verdict::Within(SECOND * 10, 504);
            }
            Verdict::Forward
        },
    )
    .await
    else {
        return;
    };
    assert!(report.worst() < SECOND * 10, "late by {:?}", report.worst());
    assert!(
        report.states.iter().all(|(_, state)| state == "running"),
        "{:?}",
        report.states
    );
}
