//! Whether a message can be read when one of the requests before it fails:
//! the room's members, their devices, the one-time keys of a device, the
//! room key itself. The user writes in an encrypted room, which gets it ready
//! ahead of the message as the app's composer does, while one of these, or the
//! sync that tells of the other person's new device, is
//! refused, cut off, answered late or loses its answer on the way: once, until
//! the message is sent, or for a while longer. The other person signed in on a
//! device just before, so that each step is needed, and must read the message.
//!
//! `KEY_AHEAD_ROUNDS` (1) goes through every case so many times,
//! `KEY_AHEAD_PAIRS` (3) says how many pairs of people do so at once, and
//! `KEY_AHEAD_LONG=1` adds the failures that go on after the message was sent.
//! `KEY_AHEAD_NEWS=1` goes only through those of the sync.
//!
//! A homeserver may fail the encryption sync of its own accord while the other
//! person signs in (Continuwuity answers 500 for some seconds). The user's app
//! then hears of the new device only as the message goes, and the request that
//! was to fail is made too late to. The message must be read all the same, and
//! the case is tried again, up to `TRIES` times: it has shown nothing about
//! its own failure. A case whose request never failed, without that reason or
//! in every try, went wrong.
//!
//! Not covered: a homeserver that answers without the other person's own
//! server. The message then goes after three tries, and a device not known by
//! then cannot read it. Nor a device that signs in while the sync goes on
//! failing, less than a minute after its user was asked about: the next
//! message after that minute can be read there.

use std::{
    collections::{BTreeSet, VecDeque},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use super::{
    CreateRoomParams, Empty, JoinParams, OtherClient, RoomParams, SendParams, Ui, Verdict,
    data_dir, device_id_of, json, live, live_timeline, login_patiently, messages, p, start, tokio,
};
use crate::support::{Proxy, Seen, TestAccount};
use dirac_core::protocol::timeline::Focus;

/// How long the user writes before the message is sent.
const WRITING: Duration = Duration::from_secs(3);
/// How long the longest failures go on after the message was sent.
const FAILS_ON: Duration = Duration::from_secs(12);
/// How long the message and its key may take in all.
const PATIENCE: Duration = Duration::from_secs(120);
/// How often a case is tried whose failure the homeserver's own kept away.
const TRIES: usize = 3;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Step {
    None,
    /// The sync's word that the person has a new device: lost while they sign
    /// in, or until the message is sent.
    News,
    Members,
    Devices,
    OneTimeKeys,
    RoomKey,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum How {
    /// The homeserver is not up to it.
    Fails,
    /// Too many requests, without a time to come back at.
    Limited,
    /// The connection ends without an answer, before the homeserver sees it.
    CutOff,
    /// The homeserver does it, and its answer is lost on the way.
    AnswerLost,
    /// It is answered eight seconds late.
    Late,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Until {
    Once,
    Sent,
    AfterSent,
}

#[derive(Clone, Copy, Debug)]
struct Case(Step, How, Until);

/// The cases left, each with the number of times it was tried.
type Left = Mutex<VecDeque<(Case, usize)>>;

fn cases() -> VecDeque<Case> {
    use How::*;
    use Step::*;
    let mut cases = VecDeque::from([Case(None, Fails, Until::Once)]);
    for until in [Until::Once, Until::Sent] {
        for how in [Fails, CutOff, AnswerLost] {
            cases.push_back(Case(News, how, until));
        }
    }
    if number("KEY_AHEAD_NEWS", 0) > 0 {
        return cases;
    }
    let mut untils = vec![Until::Once, Until::Sent];
    if number("KEY_AHEAD_LONG", 0) > 0 {
        untils.push(Until::AfterSent);
    }
    for until in untils {
        for step in [Members, Devices, OneTimeKeys, RoomKey] {
            for how in [Fails, Limited, CutOff, AnswerLost, Late] {
                cases.push_back(Case(step, how, until));
            }
        }
    }
    cases
}

/// What fails now, and what the homeserver was asked.
#[derive(Default)]
struct Link {
    fails: Option<(Step, How, Until)>,
    ends: Option<Instant>,
    /// How many requests failed.
    failed: usize,
    /// The devices the homeserver took a room key for.
    keyed: Arc<Mutex<BTreeSet<(String, String)>>>,
    /// The encrypted messages that went out.
    sent: usize,
    news: Arc<Mutex<News>>,
}

/// The answers of the encryption sync that tell of the reader's devices.
#[derive(Default)]
struct News {
    fails: Option<How>,
    lost: usize,
    told: usize,
    /// How many of the sync's requests were answered.
    answered: usize,
    /// How many the homeserver itself failed.
    refused: usize,
}

fn step_of(seen: &Seen<'_>, bob: &str) -> Option<Step> {
    let of_bob = |field: &str| seen.body[field].get(bob).is_some();
    match seen.method {
        "GET" if seen.path.ends_with("/members") => Some(Step::Members),
        "POST" if seen.path.ends_with("/keys/query") && of_bob("device_keys") => {
            Some(Step::Devices)
        }
        "POST" if seen.path.ends_with("/keys/claim") && of_bob("one_time_keys") => {
            Some(Step::OneTimeKeys)
        }
        "PUT" if seen.path.contains("/sendToDevice/m.room.encrypted/") && of_bob("messages") => {
            Some(Step::RoomKey)
        }
        _ => None,
    }
}

impl Link {
    /// How the request fails, if it does.
    fn take(&mut self, step: Step) -> Option<How> {
        let (which, how, until) = self.fails?;
        if which != step {
            return None;
        }
        if self.ends.is_some_and(|ends| Instant::now() >= ends) {
            self.fails = None;
            return None;
        }
        if until == Until::Once {
            self.fails = None;
        }
        self.failed += 1;
        Some(how)
    }

    /// A request of the encryption sync, which fails before the homeserver
    /// sees it, or loses its answer where that tells of `bob`.
    fn sync(&mut self, bob: &str) -> Verdict {
        let news = self.news.clone();
        let fails = self.news.lock().unwrap().fails;
        match fails {
            Some(How::Fails) => {
                news.lock().unwrap().lost += 1;
                return Verdict::Answer(500, json!({ "errcode": "M_UNKNOWN", "error": "busy" }));
            }
            Some(How::CutOff) => {
                news.lock().unwrap().lost += 1;
                return Verdict::Drop;
            }
            _ => {}
        }
        let bob = bob.to_owned();
        Verdict::Edit(Box::new(move |status, body| {
            let mut news = news.lock().unwrap();
            news.refused += usize::from(status >= 500);
            let changed = &body["extensions"]["e2ee"]["device_lists"]["changed"];
            let tells = changed
                .as_array()
                .is_some_and(|all| all.contains(&json!(bob)));
            if !tells || news.fails.is_none() {
                news.told += usize::from(tells);
                news.answered += usize::from(status == 200);
                return (status, body);
            }
            news.lost += 1;
            (
                502,
                json!({ "errcode": "M_UNKNOWN", "error": "Bad gateway" }),
            )
        }))
    }

    fn verdict(&mut self, seen: &Seen<'_>, bob: &str) -> Verdict {
        if seen.method == "PUT" && seen.path.contains("/send/m.room.encrypted/") {
            self.sent += 1;
        }
        if seen.path.ends_with("/sync") && seen.body["conn_id"] == "encryption" {
            return self.sync(bob);
        }
        let Some(step) = step_of(seen, bob) else {
            return Verdict::Forward;
        };
        let how = self.take(step);
        let devices: Vec<(String, String)> = seen.body["messages"][bob]
            .as_object()
            .filter(|_| step == Step::RoomKey)
            .into_iter()
            .flatten()
            .map(|(device, _)| (bob.to_owned(), device.clone()))
            .collect();
        let keyed = self.keyed.clone();
        let took = move |status: u16| {
            if status == 200 {
                keyed.lock().unwrap().extend(devices);
            }
        };
        match how {
            None => Verdict::Edit(Box::new(move |status, body| {
                took(status);
                (status, body)
            })),
            Some(How::Fails) => Verdict::Answer(
                500,
                json!({ "errcode": "M_UNKNOWN", "error": "Internal server error" }),
            ),
            Some(How::Limited) => Verdict::Answer(
                429,
                json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Too many requests" }),
            ),
            Some(How::CutOff) => Verdict::Drop,
            Some(How::AnswerLost) => Verdict::Edit(Box::new(move |status, _| {
                took(status);
                (
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "Bad gateway" }),
                )
            })),
            Some(How::Late) => Verdict::Later(Box::new(move |status, body| {
                Box::pin(async move {
                    tokio::time::sleep(Duration::from_secs(8)).await;
                    took(status);
                    (status, body)
                })
            })),
        }
    }
}

/// One person writing, one reading, through every case left.
async fn pair(
    n: usize,
    homeserver: &str,
    writer: &TestAccount,
    reader: &TestAccount,
    bob: String,
    cases: &Left,
) -> Vec<String> {
    // What was not read, and what says nothing as nothing failed.
    let mut unread = Vec::new();
    let link = Arc::new(Mutex::new(Link::default()));
    let proxy = Proxy::start(homeserver, {
        let (link, bob) = (link.clone(), bob.clone());
        move |seen: &Seen<'_>| link.lock().unwrap().verdict(seen, &bob)
    })
    .await;
    let dir = data_dir(&format!("key-ahead-{n}"));
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let alice = login_patiently(&mut ui, &proxy.url, writer).await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&alice), Empty {}).await;
    let _shown = ui.window_in_use(&alice).await;
    let mut round = 0;
    loop {
        let Some((case, tried)) = cases.lock().unwrap().pop_front() else {
            break;
        };
        let Case(step, how, until) = case;
        round += 1;
        let sent_before = {
            let mut link = link.lock().unwrap();
            link.fails = (step == Step::Devices).then_some((step, how, until));
            link.ends = None;
            link.failed = 0;
            *link.news.lock().unwrap() = News {
                fails: (step == Step::News).then_some(how),
                ..News::default()
            };
            link.sent
        };
        // Bob's device is new: Alice has to learn of it, and has no session
        // with it. She asks for it as soon as she hears of it, before she
        // opens the room, so that fails from here on.
        let bob_dir = data_dir(&format!("key-ahead-{n}-{round}"));
        let bob_backend = start(&bob_dir).await;
        let mut bob_ui = Ui::connect(&bob_backend);
        login_patiently(&mut bob_ui, homeserver, reader).await;
        let device = device_id_of(&mut bob_ui, &bob).await;
        let session = bob_ui
            .subscribe::<p::SessionStream>(Some(&bob), Empty {})
            .await;
        bob_ui
            .wait(session, "Bob's first sync", |r| {
                (r.value["roomListLoaded"] == true).then_some(())
            })
            .await;
        let room_id = ui
            .request::<p::RoomCreate>(
                Some(&alice),
                CreateRoomParams {
                    request: json!({
                        "name": format!("Night shift {n}-{round}"),
                        "preset": "private_chat",
                        "invite": [bob.clone()],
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
        bob_ui
            .request::<p::RoomJoin>(
                Some(&bob),
                JoinParams {
                    id_or_alias: room_id.clone(),
                    via: vec![],
                },
            )
            .await;
        ui.wait(rooms, "the encrypted room", |r| {
            (r.keyed.get(&room_id)?["encrypted"] == true).then_some(())
        })
        .await;
        // Bob is there and in the room: what tells of him gets through again,
        // now or once the message is out.
        if until == Until::Once {
            link.lock().unwrap().news.lock().unwrap().fails = None;
        }
        if !matches!(step, Step::None | Step::News | Step::Devices) {
            link.lock().unwrap().fails = Some((step, how, until));
        }

        // Alice opens the room and writes: the composer asks for the room to
        // be got ready, and again at the next key while it was not.
        let timeline = ui
            .subscribe::<p::Timeline>(Some(&alice), live_timeline(&room_id))
            .await;
        let params = || RoomParams {
            room_id: room_id.clone(),
        };
        let writes_until = Instant::now() + WRITING;
        let (mut asked, mut ready, mut answers) = (None, false, Vec::new());
        while Instant::now() < writes_until {
            if !ready && asked.is_none() {
                asked = Some(ui.start::<p::RoomPrepareToEncrypt>(Some(&alice), params()));
            }
            ui.pump_for(Duration::from_millis(150)).await;
            if let Some(id) = asked
                && ui.answered(id)
            {
                let answer = ui.answer::<p::RoomPrepareToEncrypt>(id).await;
                ready = matches!(answer, Ok(true));
                answers.push(answer.map_err(|error| error.message));
                asked = None;
            }
        }
        let to_bob = (bob.clone(), device.clone());
        let keyed = link.lock().unwrap().keyed.clone();
        let ahead = keyed.lock().unwrap().contains(&to_bob);
        // Up to here a sync the homeserver fails keeps Bob's device from her.
        let refused = link.lock().unwrap().news.lock().unwrap().refused;

        // The message, and what went before it.
        let words = format!("the code is {n}-{round}");
        let sent_at = Instant::now();
        if until != Until::Once {
            let on = if until == Until::Sent {
                Duration::ZERO
            } else {
                FAILS_ON
            };
            link.lock().unwrap().ends = Some(sent_at + on);
        }
        ui.request::<p::TimelineSend>(
            Some(&alice),
            SendParams {
                room_id: room_id.clone(),
                focus: Focus::Live,
                show_hidden: false,
                content: json!({ "msgtype": "m.text", "body": words }),
                event_type: None,
                reply_to: None,
                txn_id: None,
            },
        )
        .await;
        let (mut out, mut with_key) = (None, false);
        while sent_at.elapsed() < PATIENCE {
            if link.lock().unwrap().sent > sent_before {
                out = Some(sent_at.elapsed());
                with_key = keyed.lock().unwrap().contains(&to_bob);
                break;
            }
            ui.pump_for(Duration::from_millis(20)).await;
        }
        link.lock().unwrap().news.lock().unwrap().fails = None;
        let bob_timeline = bob_ui
            .subscribe::<p::Timeline>(Some(&bob), live_timeline(&room_id))
            .await;
        let mut read = None;
        let reading = Instant::now();
        while reading.elapsed() < Duration::from_secs(45) {
            if messages(&bob_ui.replica(bob_timeline).list)
                .iter()
                .any(|(_, body)| *body == words)
            {
                read = Some(sent_at.elapsed());
                break;
            }
            bob_ui.pump_for(Duration::from_millis(50)).await;
        }
        let (failed, told) = {
            let link = link.lock().unwrap();
            let news = link.news.lock().unwrap();
            (link.failed + news.lost, news.told)
        };
        let line = format!(
            "KEY {n}-{round} {step:?} {how:?} {until:?}: failed {failed}, news {told}, refused {refused}, \
             ready ahead {ready}, key ahead {ahead}, out {out:?} with the key {with_key}, read {read:?}; {answers:?}"
        );
        eprintln!("{line}");
        if read.is_none() {
            eprintln!(
                "KEY {n}-{round} Bob sees: {:?}\nKEY {n}-{round} Alice sees: {:?}",
                bob_ui.replica(bob_timeline).list.last(),
                ui.replica(timeline).list.last()
            );
            unread.push(line);
        } else if step != Step::None && failed == 0 {
            if refused > 0 && tried + 1 < TRIES {
                eprintln!("KEY {n}-{round} is tried again: the homeserver failed the sync itself");
                cases.lock().unwrap().push_back((case, tried + 1));
            } else {
                unread.push(format!("nothing failed: {line}"));
            }
        }
        link.lock().unwrap().fails = None;
        ui.unsubscribe(timeline);
        let _: Result<_, _> = bob_ui
            .try_request::<p::AuthLogout>(Some(&bob), Empty {})
            .await;
        drop(bob_ui);
        bob_backend.shutdown().await;
        // The next case is a failure of its own: the sync works again before
        // Bob signs in on another device.
        if step == Step::News {
            let answered = || link.lock().unwrap().news.lock().unwrap().answered;
            let (before, since) = (answered(), Instant::now());
            while answered() == before {
                assert!(since.elapsed() < PATIENCE, "the sync does not come back");
                ui.pump_for(Duration::from_millis(50)).await;
            }
        }
        let _ = std::fs::remove_dir_all(&bob_dir);
    }
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    unread
}

fn number(name: &str, otherwise: usize) -> usize {
    std::env::var(name)
        .ok()
        .and_then(|n| n.parse().ok())
        .unwrap_or(otherwise)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_can_be_read_whatever_failed_before_it() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let pairs = number("KEY_AHEAD_PAIRS", 3);
    assert!(accounts.len() >= pairs * 2, "two accounts for each pair");
    let left: VecDeque<(Case, usize)> = (0..number("KEY_AHEAD_ROUNDS", 1))
        .flat_map(|_| cases())
        .map(|case| (case, 0))
        .collect();
    let all = left.len();
    let left = Mutex::new(left);
    // Asked for before the pairs begin: signing out of the other client blocks
    // the thread they share.
    let mut readers = Vec::new();
    for n in 0..pairs {
        let other = OtherClient::login(&homeserver, &accounts[2 * n + 1]).await;
        readers.push(other.user_id.clone());
    }
    let unread: Vec<String> =
        futures_util::future::join_all(readers.into_iter().enumerate().map(|(n, bob)| {
            pair(
                n,
                &homeserver,
                &accounts[2 * n],
                &accounts[2 * n + 1],
                bob,
                &left,
            )
        }))
        .await
        .into_iter()
        .flatten()
        .collect();
    eprintln!("KEY {} of {all} cases went wrong", unread.len());
    assert!(unread.is_empty(), "{}", unread.join("\n"));
}
