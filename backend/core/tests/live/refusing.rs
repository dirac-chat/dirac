//! A homeserver that refuses everything for some seconds, as the proxy in
//! front of a far, busy one does (503), and one that is slow: how much Dirac
//! asks meanwhile, how soon it is back, and when what was written is out.
//! What was measured is printed (`BURST`, `SLOW`).

use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use super::offline::{FLIGHT_ACCOUNTS, ours, shared_room, text};
use super::{
    CreateRoomParams, Empty, Ui, Value, Verdict, data_dir, json, live, live_timeline, login,
    messages, p, tokio,
};
use crate::support::{Proxy, start};

/// For how long the homeserver refuses.
const REFUSES: Duration = Duration::from_secs(10);

/// What the homeserver does with requests now.
#[derive(Clone, Copy, Debug)]
enum Does {
    Answer,
    /// Refuses all of them, asking to wait that many seconds if it says.
    Refuse(Option<u64>),
    /// Holds each this long before it is taken.
    Hold(Duration),
}

/// When `body` was shown as `shown` says.
async fn when(ui: &mut Ui, timeline: u32, body: &str, shown: fn(&Value) -> bool) -> Instant {
    ui.wait(timeline, body, |r| {
        messages(&r.list)
            .iter()
            .any(|(item, text)| *text == body && shown(item))
            .then(Instant::now)
    })
    .await
}

/// While a homeserver refuses everything, one request at a time finds out
/// whether it still does, and no sooner than it asked for; what everything
/// else would ask waits for that. It is back soon after the homeserver is,
/// with what was written meanwhile there once.
#[tokio::test(flavor = "multi_thread")]
async fn a_homeserver_that_refuses_is_asked_little_and_is_back_soon() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (mine, _, friends) = ours(&accounts, FLIGHT_ACCOUNTS);
    let does = Arc::new(Mutex::new(Does::Answer));
    let proxy = {
        let does = does.clone();
        Proxy::start(&homeserver, move |_| match *does.lock().unwrap() {
            Does::Answer => Verdict::Forward,
            Does::Refuse(None) => Verdict::Page(503, Vec::new(), "no available server"),
            Does::Refuse(Some(wait)) => {
                let asked = vec![("Retry-After", wait.to_string())];
                Verdict::Page(503, asked, "no available server")
            }
            Does::Hold(time) => Verdict::Hold(time),
        })
        .await
    };
    let dirs = [data_dir("refusing-friend"), data_dir("refusing")];
    let friend_backend = start(&dirs[0]).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, friends).await;
    let backend = start(&dirs[1]).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine).await;
    let room_id = shared_room(&mut there, &friend, &mut ui, &me, "Refused", true).await;
    ui.window_in_use(&me).await;
    ui.subscribe::<p::InViewStream>(Some(&me), Empty {}).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let theirs = there
        .subscribe::<p::Timeline>(Some(&friend), live_timeline(&room_id))
        .await;
    let is_out: fn(&Value) -> bool = |item| item["eventId"].is_string();
    let mut written = Vec::new();
    for (name, asked) in [
        ("plain", None),
        ("plain again", None),
        ("asks for 3 s", Some(3)),
    ] {
        let (coming, going) = (format!("{name}, coming"), format!("{name}, going"));
        // Known to work before.
        let calm = format!("{name}, before");
        ui.request::<p::TimelineSend>(Some(&me), text(&room_id, &calm))
            .await;
        when(&mut ui, timeline, &calm, is_out).await;
        ui.pump_for(Duration::from_secs(4)).await;

        let refused = Instant::now();
        *does.lock().unwrap() = Does::Refuse(asked);
        // The long poll that waits is answered, and the next is refused.
        there
            .request::<p::TimelineSend>(Some(&friend), text(&room_id, &format!("{name}, first")))
            .await;
        ui.pump_for(Duration::from_secs(2)).await;
        ui.request::<p::TimelineSend>(Some(&me), text(&room_id, &going))
            .await;
        ui.pump_for(Duration::from_secs(2)).await;
        there
            .request::<p::TimelineSend>(Some(&friend), text(&room_id, &coming))
            .await;
        ui.pump_for(REFUSES.saturating_sub(refused.elapsed())).await;
        *does.lock().unwrap() = Does::Answer;
        let back = Instant::now();
        let asked_meanwhile: Vec<_> = proxy
            .lines("")
            .into_iter()
            .filter(|(at, _)| *at > refused && *at < back)
            .collect();
        let out = when(&mut ui, timeline, &going, is_out).await - back;
        let shown = when(&mut ui, timeline, &coming, is_out).await - back;
        let first = proxy
            .times("")
            .into_iter()
            .find(|at| *at >= back)
            .expect("a request after it")
            - back;
        eprintln!(
            "BURST {name}: {} requests in {REFUSES:.0?}, asked again after {first:.1?}, \
             what came is shown after {shown:.1?}, what was written is out after {out:.1?}",
            asked_meanwhile.len(),
        );
        for (at, line) in &asked_meanwhile {
            let path = line.split('?').next().unwrap_or_default();
            eprintln!("BURST   {:.1?} {path}", *at - refused);
        }
        // Within two seconds and a little, or once what it asked for, with the
        // random time added to it, is over.
        let within = asked.map_or(2_500, |seconds| seconds * 1_000 + 1_200);
        let within = Duration::from_millis(within);
        written.push((name, asked_meanwhile.len(), (first, within), shown.max(out)));
        when(&mut there, theirs, &going, |_| true).await;
        there.pump_for(Duration::from_secs(1)).await;
        let times = messages(&there.replica(theirs).list)
            .iter()
            .filter(|(_, body)| *body == going)
            .count();
        assert_eq!(times, 1, "{going} is there {times} times");
        ui.pump_for(Duration::from_secs(6)).await;
    }

    for held in [5, 8] {
        let held = Duration::from_secs(held);
        *does.lock().unwrap() = Does::Hold(held);
        // The syncs under way were not held.
        ui.pump_for(Duration::from_secs(1)).await;
        let from = Instant::now();
        let body = format!("held {held:?}");
        ui.request::<p::TimelineSend>(Some(&me), text(&room_id, &body))
            .await;
        let out = when(&mut ui, timeline, &body, is_out).await - from;
        *does.lock().unwrap() = Does::Answer;
        let for_it: Vec<_> = proxy
            .lines("")
            .into_iter()
            .filter(|(at, line)| *at > from && !line.contains("/sync"))
            .map(|(at, line)| format!("{:.1?} {}", at - from, line.split('?').next().unwrap_or("")))
            .collect();
        eprintln!(
            "SLOW {held:?}: out after {out:.1?}, {} requests: {for_it:#?}",
            for_it.len()
        );
        when(&mut there, theirs, &body, |_| true).await;
        there.pump_for(Duration::from_secs(1)).await;
        let shown = messages(&there.replica(theirs).list);
        assert_eq!(shown.iter().filter(|(_, text)| *text == body).count(), 1);
        ui.pump_for(Duration::from_secs(9)).await;
    }

    for (name, requests, (first, within), whole) in written {
        assert!(
            requests <= 9,
            "{name}: {requests} requests while it refused"
        );
        assert!(first < within, "{name}: asked after {first:?}");
        assert!(
            whole < Duration::from_secs(6),
            "{name}: whole after {whole:?}"
        );
    }
    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// A homeserver that answers the question whether a room is encrypted with an
/// error is asked again after the pauses for that, not each time a sync is
/// answered, which says nothing of it. The message goes once it does say.
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_question_about_encryption_is_not_asked_with_each_sync() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (mine, _, friends) = ours(&accounts, FLIGHT_ACCOUNTS);
    const QUESTION: &str = "/state/m.room.encryption";
    let refuses = Arc::new(AtomicBool::new(false));
    let proxy = {
        let refuses = refuses.clone();
        Proxy::start(&homeserver, move |seen| {
            if refuses.load(Ordering::SeqCst) && seen.path.contains(QUESTION) {
                return Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "down" }));
            }
            Verdict::Forward
        })
        .await
    };
    let dirs = [data_dir("not-said-friend"), data_dir("not-said")];
    let friend_backend = start(&dirs[0]).await;
    let mut there = Ui::connect(&friend_backend);
    let friend = login(&mut there, &homeserver, friends).await;
    let backend = start(&dirs[1]).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine).await;
    let room_id = shared_room(&mut there, &friend, &mut ui, &me, "Not said", false).await;
    ui.window_in_use(&me).await;
    ui.subscribe::<p::InViewStream>(Some(&me), Empty {}).await;
    let timeline = ui
        .subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let theirs = there
        .subscribe::<p::Timeline>(Some(&friend), live_timeline(&room_id))
        .await;
    refuses.store(true, Ordering::SeqCst);
    let from = Instant::now();
    ui.request::<p::TimelineSend>(Some(&me), text(&room_id, "asked about"))
        .await;
    // Syncs are answered all the while.
    for n in 0..12 {
        there
            .request::<p::TimelineSend>(Some(&friend), text(&room_id, &format!("meanwhile {n}")))
            .await;
        ui.pump_for(Duration::from_secs(2)).await;
    }
    let asked: Vec<_> = proxy
        .times(QUESTION)
        .into_iter()
        .filter(|at| *at >= from)
        .map(|at| at - from)
        .collect();
    refuses.store(false, Ordering::SeqCst);
    let back = Instant::now();
    let out = when(&mut ui, timeline, "asked about", |item| {
        item["eventId"].is_string()
    })
    .await
        - back;
    eprintln!(
        "QUESTION asked {} times in {:.0?}, at {asked:.1?}, out {out:.1?} after it was answered",
        asked.len(),
        back - from,
    );
    when(&mut there, theirs, "asked about", |_| true).await;
    there.pump_for(Duration::from_secs(1)).await;
    let shown = messages(&there.replica(theirs).list);
    let times = shown.iter().filter(|(_, text)| *text == "asked about");
    assert_eq!(times.count(), 1);
    assert!((1..=5).contains(&asked.len()), "asked at {asked:?}");
    drop(ui);
    backend.shutdown().await;
    drop(there);
    friend_backend.shutdown().await;
    for dir in &dirs {
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// A homeserver that refuses only the syncs, while it serves everything else,
/// is overloaded: it is asked no more by them for the rest showing that it is
/// there, and it is noticed soon that it serves them again.
/// `DIRAC_TEST_REFUSED_FOR`: for how many seconds it refuses.
#[tokio::test(flavor = "multi_thread")]
async fn a_homeserver_that_refuses_only_the_syncs_is_asked_no_more_for_the_rest() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (mine, _, _) = ours(&accounts, FLIGHT_ACCOUNTS);
    let refuses = Arc::new(AtomicBool::new(false));
    let proxy = {
        let refuses = refuses.clone();
        Proxy::start(&homeserver, move |seen| {
            if refuses.load(Ordering::SeqCst) && seen.path.ends_with("/sync") {
                return Verdict::Page(503, Vec::new(), "no available server");
            }
            Verdict::Forward
        })
        .await
    };
    let dir = data_dir("only-syncs");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine).await;
    ui.window_in_use(&me).await;
    ui.subscribe::<p::InViewStream>(Some(&me), Empty {}).await;
    ui.pump_for(Duration::from_secs(5)).await;
    refuses.store(true, Ordering::SeqCst);
    // The long poll under way ends.
    let request = json!({ "name": "Only the syncs", "preset": "private_chat" });
    ui.request::<p::RoomCreate>(Some(&me), CreateRoomParams { request })
        .await;
    let from = Instant::now();
    let lasts = std::env::var("DIRAC_TEST_REFUSED_FOR").ok();
    let lasts = lasts.map_or(60, |seconds| seconds.parse().expect("seconds"));
    ui.pump_for(Duration::from_secs(lasts)).await;
    let since = |at: &Instant| at.saturating_duration_since(from);
    let of = |part: &str| -> Vec<Duration> {
        let times = proxy.times(part);
        times.iter().filter(|at| **at >= from).map(since).collect()
    };
    let (syncs, versions) = (of("/sync"), of("/client/versions"));
    let within = |seconds: u64| {
        let all = syncs.iter().chain(&versions);
        all.filter(|at| **at < Duration::from_secs(seconds)).count()
    };
    for seconds in [60, 300, 600] {
        if seconds <= lasts {
            eprintln!("SYNCS refused: {} requests in {seconds} s", within(seconds));
        }
    }
    eprintln!("SYNCS refused at {syncs:.0?}, versions asked at {versions:.0?}");
    // Had it served them again at any moment, the next sync would have shown it.
    let noticed = |from: f64, to: f64| {
        let times = syncs.iter().map(Duration::as_secs_f64);
        let times: Vec<_> = times.filter(|at| (from..to).contains(at)).collect();
        let gaps: Vec<_> = times.windows(2).map(|two| two[1] - two[0]).collect();
        let worst = gaps.iter().copied().fold(0.0, f64::max);
        let mean = gaps.iter().map(|gap| gap * gap / 2.0).sum::<f64>() / gaps.iter().sum::<f64>();
        eprintln!("SYNCS noticed, {from} to {to} s: after {mean:.1} s, at worst {worst:.1} s");
        worst
    };
    let worst = noticed(0.0, 120.0);
    if lasts > 120 {
        noticed(120.0, 600.0);
    }
    refuses.store(false, Ordering::SeqCst);
    let back = Instant::now();
    let next = ui
        .until("a sync that is served", |_| {
            proxy.times("/sync").into_iter().find(|at| *at >= back)
        })
        .await;
    eprintln!("SYNCS back: the next after {:.1?}", next - back);
    // 11 or 12, and nine seconds, before anything asked for the versions.
    assert!(within(60) <= 12, "{} requests in a minute", within(60));
    assert!(worst < 10.0, "noticed after {worst} s");
    // Once, and once more where a sync under way was still answered.
    assert!(versions.len() <= 2, "versions asked at {versions:?}");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// A question that settles nothing, as the page of the proxy turned from a
/// refusal into something else, is asked less and less.
#[tokio::test(flavor = "multi_thread")]
async fn a_question_that_settles_nothing_is_asked_less_and_less() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (mine, _, _) = ours(&accounts, FLIGHT_ACCOUNTS);
    let page: Arc<Mutex<Option<u16>>> = Arc::default();
    let proxy = {
        let page = page.clone();
        Proxy::start(&homeserver, move |_| match *page.lock().unwrap() {
            Some(status) => Verdict::Page(status, Vec::new(), "maintenance"),
            None => Verdict::Forward,
        })
        .await
    };
    let dir = data_dir("settles-nothing");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, mine).await;
    ui.window_in_use(&me).await;
    ui.subscribe::<p::InViewStream>(Some(&me), Empty {}).await;
    ui.pump_for(Duration::from_secs(5)).await;
    // The long poll under way ends, and the next sync is refused.
    let request = json!({ "name": "Settles nothing", "preset": "private_chat" });
    ui.request::<p::RoomCreate>(Some(&me), CreateRoomParams { request })
        .await;
    *page.lock().unwrap() = Some(503);
    ui.pump_for(Duration::from_secs(4)).await;
    *page.lock().unwrap() = Some(500);
    let turned = Instant::now();
    // The first request to get that answer still waited for the refusals before
    // it, for longer or shorter, and so did what was let go with it. What
    // follows is counted: nothing is asked again sooner than half a second.
    let from = ui
        .until("a request that settles nothing", |_| {
            proxy.times("").into_iter().find(|at| *at >= turned)
        })
        .await;
    let let_go = from + Duration::from_millis(100);
    ui.pump_for(Duration::from_secs(40).saturating_sub(from.elapsed()))
        .await;
    let asked = proxy.times("/client/versions");
    let together = asked.iter().filter(|at| (from..=let_go).contains(*at));
    assert!(together.count() <= 2);
    let asked: Vec<_> = asked
        .into_iter()
        .filter(|at| *at > let_go)
        .map(|at| at - from)
        .collect();
    eprintln!(
        "SETTLES nothing: versions asked {} times in 40 s, at {asked:.0?}",
        asked.len()
    );
    // Those of the syncs' own checks, every five seconds, and few before them.
    assert!(asked.len() <= 13, "at {asked:?}");
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
