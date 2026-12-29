//! A chat over a plane's Wi-Fi: far away, narrow, and gone for minutes.
//! `DIRAC_TEST_TLS_FRONT` (`localhost:port`, a server with TLS and HTTP/2 in
//! front of the test homeserver, whose authority `SSL_CERT_FILE` names) has
//! the device reach the homeserver over it, as it does outside the tests.
//! `DIRAC_TEST_FLIGHT` names what a flight goes through, to measure it
//! (`a_flight`): `rooms:30 start talk:12 silence:180 gone:60 flap:8`. With a
//! room more than the one they talk in, `file:5000` sends a file of so many
//! kilobytes, `file-silence:5000` with nothing getting through for 40 seconds
//! in the middle, and `file-lost:5000` with its connection lost there.
//! `stale:3` loses the connections three times before a message is written.
//! With `page:60`, everything leads to `DIRAC_TEST_TLS_PAGE` for a while, a
//! server whose certificate nobody trusts, as on a Wi-Fi with a sign-in page.

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use dirac_core::host::native::DirHost;
use matrix_sdk::{
    media::{MediaFormat, MediaRequestParameters},
    ruma::{OwnedMxcUri, events::room::MediaSource},
};

use super::offline::{FLIGHT_ACCOUNTS, ours, shared_room, text, write};
use super::{
    Backend, Empty, Focus, Ui, Value, attachment, data_dir, json, live, live_timeline, login,
    messages, p, some_bytes, start, start_with_host, tokio,
};
use crate::support::{
    Proxy, Verdict,
    link::{Link, Quality},
};
use tokio::time::Instant;

/// The network of a test, and the homeserver's address over it. The proxy at
/// its other end keeps the device from being told the homeserver's own
/// address, which leads around the network.
async fn network(homeserver: &str) -> (Link, String) {
    let front = std::env::var("DIRAC_TEST_TLS_FRONT").ok();
    let proxy = Proxy::start(homeserver, |_| Verdict::Forward).await;
    let plain = proxy.url.replace("http://", "");
    let link = Link::start(front.as_deref().unwrap_or(&plain), Quality::GOOD).await;
    let url = match front {
        Some(_) => format!("https://localhost:{}", link.port),
        None => format!("http://127.0.0.1:{}", link.port),
    };
    (link, url)
}

/// When each message was sent and when it was there.
#[derive(Default)]
struct Trips(BTreeMap<String, (Instant2, Option<Instant2>)>);
type Instant2 = std::time::Instant;

impl Trips {
    fn sent(&mut self, body: &str) {
        self.0.insert(body.to_owned(), (Instant2::now(), None));
    }
    fn there<'a>(&mut self, bodies: impl IntoIterator<Item = &'a str>) {
        for body in bodies {
            if let Some((_, there @ None)) = self.0.get_mut(body) {
                *there = Some(Instant2::now());
            }
        }
    }
    fn whole(&self) -> bool {
        self.0.values().all(|(_, there)| there.is_some())
    }
    fn sorted(&self) -> Vec<Duration> {
        let mut took: Vec<_> = self
            .0
            .values()
            .map(|(sent, there)| there.unwrap_or_else(Instant2::now) - *sent)
            .collect();
        took.sort();
        took
    }
    fn worst(&self) -> Duration {
        self.sorted().last().copied().unwrap_or_default()
    }
    fn said(&self) -> String {
        let took = self.sorted();
        let missing = self.0.values().filter(|(_, there)| there.is_none());
        format!(
            "{} (median {:.1?}, worst {:.1?}, missing {})",
            took.len(),
            took.get(took.len() / 2).copied().unwrap_or_default(),
            self.worst(),
            missing.count()
        )
    }
}

/// Takes in what comes for `time`: what is read of `coming`, and what of
/// `going` is out.
async fn watch(ui: &mut Ui, timeline: u32, time: Duration, coming: &mut Trips, going: &mut Trips) {
    let until = Instant::now() + time;
    while Instant::now() < until {
        ui.pump(Duration::from_millis(50)).await;
        let shown = messages(&ui.replica(timeline).list);
        coming.there(shown.iter().map(|(_, body)| *body));
        let sent = shown.iter().filter(|(item, _)| item["eventId"].is_string());
        going.there(sent.map(|(_, body)| *body));
    }
}

/// Two people in an encrypted room, one of them on board.
struct Flight {
    link: Link,
    there: Ui,
    friend_backend: Backend,
    friend: String,
    friends: u32,
    ui: Ui,
    backend: Backend,
    host: Arc<DirHost>,
    me: String,
    room_id: String,
    mine: u32,
    others: Vec<String>,
    /// What was written on board, in order.
    written: Vec<String>,
    dirs: [std::path::PathBuf; 2],
}

/// What happens in the middle of a file on its way.
#[derive(Clone, Copy, Debug)]
enum Trouble {
    None,
    /// Nothing gets through for this long.
    Silence(Duration),
    /// The connections carry nothing anymore, with no word of it.
    Lost,
}

/// How long it took: until everything written on the ground was read on
/// board, and until everything written on board was out.
struct Took {
    coming: Duration,
    going: Duration,
}

impl Flight {
    /// Before the start, with `rooms` more rooms than the one they talk in.
    async fn ready(name: &str, rooms: usize) -> Option<Self> {
        let Some((homeserver, accounts)) = live() else {
            eprintln!("skipped: no test homeserver configured");
            return None;
        };
        let (mine, _, friends) = ours(&accounts, FLIGHT_ACCOUNTS);
        let (link, url) = network(&homeserver).await;
        let dirs = [data_dir(&format!("{name}-friend")), data_dir(name)];
        let friend_backend = start(&dirs[0]).await;
        let mut there = Ui::connect(&friend_backend);
        let friend = login(&mut there, &homeserver, friends).await;
        let (backend, host) = start_with_host(&dirs[1]).await;
        let mut ui = Ui::connect(&backend);
        let me = login(&mut ui, &url, mine).await;
        let room_id = shared_room(&mut there, &friend, &mut ui, &me, "On board", true).await;
        let mut others = Vec::new();
        for n in 0..rooms {
            let name = format!("Other {n}");
            others.push(shared_room(&mut there, &friend, &mut ui, &me, &name, false).await);
        }
        let friends = there
            .subscribe::<p::Timeline>(Some(&friend), live_timeline(&room_id))
            .await;
        let mut flight = Self {
            link,
            there,
            friend_backend,
            friend,
            friends,
            ui,
            backend,
            host,
            me,
            room_id,
            mine: 0,
            others,
            written: Vec::new(),
            dirs,
        };
        flight.look_at_it().await;
        flight.friend_writes("before the flight").await;
        let mine = flight.mine;
        flight
            .ui
            .wait(mine, "the message before the flight", |r| {
                messages(&r.list)
                    .iter()
                    .any(|(_, body)| *body == "before the flight")
                    .then_some(())
            })
            .await;
        flight.ui.pump_for(Duration::from_secs(3)).await;
        let (_, up, _) = flight.link.carried();
        assert!(up > 0, "the device went around the network");
        flight.link.be(Quality::PLANE);
        Some(flight)
    }

    /// Someone opens the room and looks at it.
    async fn look_at_it(&mut self) {
        self.ui.window_in_use(&self.me).await;
        self.ui
            .subscribe::<p::InViewStream>(Some(&self.me), Empty {})
            .await;
        self.mine = self
            .ui
            .subscribe::<p::Timeline>(Some(&self.me), live_timeline(&self.room_id))
            .await;
    }

    async fn friend_writes(&mut self, body: &str) {
        self.there
            .request::<p::TimelineSend>(Some(&self.friend), text(&self.room_id, body))
            .await;
    }

    async fn write(&mut self, body: &str) {
        self.written.push(body.to_owned());
        self.ui
            .request::<p::TimelineSend>(Some(&self.me), text(&self.room_id, body))
            .await;
    }

    async fn watch(&mut self, time: Duration, coming: &mut Trips, going: &mut Trips) {
        watch(&mut self.ui, self.mine, time, coming, going).await;
    }

    async fn until_whole(&mut self, coming: &mut Trips, going: &mut Trips, most: Duration) {
        let began = Instant::now();
        while !(coming.whole() && going.whole()) && began.elapsed() < most {
            self.watch(Duration::from_millis(250), coming, going).await;
        }
    }

    /// The app is closed, everyone writes, and it starts on board.
    async fn start(&mut self) {
        // Nothing holds the stores of the app that was closed.
        let idle = Ui::connect(&self.friend_backend);
        drop(std::mem::replace(&mut self.ui, idle));
        self.backend.shutdown().await;
        self.backend = self.friend_backend.clone();
        for room in self.others.clone() {
            write(&mut self.there, &self.friend, &room, "away", 3).await;
        }
        let (mut coming, mut going) = (Trips::default(), Trips::default());
        for n in 0..5 {
            self.friend_writes(&format!("away {n}")).await;
        }
        self.there.pump_for(Duration::from_secs(2)).await;
        let before = self.link.carried();
        let began = Instant::now();
        (0..5).for_each(|n| coming.sent(&format!("away {n}")));
        (self.backend, self.host) = start_with_host(&self.dirs[1]).await;
        self.ui = Ui::connect(&self.backend);
        let list = self.ui.subscribe::<p::Accounts>(None, Empty {}).await;
        self.ui
            .wait(list, "the account", |r| {
                r.keyed
                    .values()
                    .any(|s| s["phase"] == "ready")
                    .then_some(())
            })
            .await;
        let rooms = self
            .ui
            .subscribe::<p::Rooms>(Some(&self.me), Empty {})
            .await;
        eprintln!(
            "NET start: {} rooms after {:.1?}",
            self.ui.replica(rooms).keyed.len(),
            began.elapsed()
        );
        self.look_at_it().await;
        going.sent("hello from above");
        self.write("hello from above").await;
        let mut listed = None;
        while began.elapsed() < Duration::from_secs(240) {
            self.watch(Duration::from_millis(250), &mut coming, &mut going)
                .await;
            let current = self.others.iter().all(|room| {
                let room = self.ui.replica(rooms).keyed.get(room);
                room.is_some_and(|r| r["unread"]["messages"].as_u64() >= Some(1))
            });
            if listed.is_none() && current {
                listed = Some(began.elapsed());
            }
            if listed.is_some() && coming.whole() && going.whole() {
                break;
            }
        }
        eprintln!("NET start: every room current after {listed:.1?}");
        self.report("start", &coming, &going, before);
        self.watch(Duration::from_secs(20), &mut coming, &mut going)
            .await;
    }

    fn report(&self, what: &str, coming: &Trips, going: &Trips, before: (u64, u64, u64)) -> Took {
        let now = self.link.carried();
        eprintln!(
            "NET {what}: in {}, out {}, down {} up {} connections {}",
            coming.said(),
            going.said(),
            now.0 - before.0,
            now.1 - before.1,
            now.2 - before.2
        );
        Took {
            coming: coming.worst(),
            going: going.worst(),
        }
    }

    /// Both write `count` messages, one every few seconds.
    async fn talk(&mut self, count: usize) -> Took {
        let (mut coming, mut going) = (Trips::default(), Trips::default());
        let before = self.link.carried();
        let round = self.written.len();
        for n in 0..count {
            let (ground, air) = (format!("ground {round}.{n}"), format!("air {round}.{n}"));
            coming.sent(&ground);
            self.friend_writes(&ground).await;
            going.sent(&air);
            self.write(&air).await;
            self.watch(Duration::from_secs(4), &mut coming, &mut going)
                .await;
        }
        self.until_whole(&mut coming, &mut going, Duration::from_secs(120))
            .await;
        self.report("talk", &coming, &going, before)
    }

    /// They talk while `count` pictures of 150 kB load, six at a time.
    async fn pictures(&mut self, count: usize) {
        let elsewhere = {
            let (homeserver, accounts) = live().expect("a homeserver");
            super::OtherClient::login(&homeserver, ours(&accounts, FLIGHT_ACCOUNTS).2).await
        };
        let mut pictures = Vec::new();
        for n in 0..count {
            let answer = elsewhere
                .http
                .post(format!("{}/_matrix/media/v3/upload", elsewhere.homeserver))
                .bearer_auth(&elsewhere.token)
                .header("Content-Type", "image/png")
                .body(some_bytes(150_000, n as u8))
                .send()
                .await
                .expect("an upload");
            let url = super::json_of(answer).await["content_uri"]
                .as_str()
                .expect("an address")
                .to_owned();
            pictures.push(MediaRequestParameters {
                source: MediaSource::Plain(OwnedMxcUri::from(url)),
                format: MediaFormat::File,
            });
        }
        let began = Instant::now();
        let (backend, me) = (self.backend.clone(), self.me.clone());
        let turns = Arc::new(tokio::sync::Semaphore::new(6));
        let loading: Vec<_> = pictures
            .into_iter()
            .map(|picture| {
                let (backend, me, turns) = (backend.clone(), me.clone(), turns.clone());
                tokio::spawn(async move {
                    let _turn = turns.acquire().await;
                    let loaded = backend.media_content(&me, &picture).await;
                    (began.elapsed(), loaded.map(|body| body.len()))
                })
            })
            .collect();
        self.talk(10).await;
        let mut said = Vec::new();
        for picture in loading {
            let (at, loaded) = picture.await.expect("a picture");
            said.push(format!("{at:.0?} {}", loaded.is_ok()));
        }
        eprintln!("NET pictures: {said:?}");
    }

    /// Sends a file of so many `kilobytes` with a message after it, while both
    /// write on, on board in another room. Gives how long the message after
    /// the file waited, and how much went up for each byte of the file.
    async fn file(&mut self, kilobytes: u64, trouble: Trouble) -> (Duration, f64) {
        let size = kilobytes * 1000;
        let round = self.written.len();
        let (name, after) = (format!("file {round}.png"), format!("after file {round}"));
        let elsewhere = self.others.first().expect("another room").clone();
        let there = self
            .ui
            .subscribe::<p::Timeline>(Some(&self.me), live_timeline(&elsewhere))
            .await;
        let (mut coming, mut going, mut other) =
            (Trips::default(), Trips::default(), Trips::default());
        let mut middle = Some(trouble);
        let before = self.link.carried();
        self.host.put_file(&name, some_bytes(size as usize, 5));
        self.written.push(name.clone());
        self.ui
            .request::<p::TimelineSendAttachment>(
                Some(&self.me),
                attachment(&self.room_id, Focus::Live, &name, &name, json!({})),
            )
            .await;
        going.sent(&name);
        self.write(&after).await;
        going.sent(&after);
        let began = Instant::now();
        let most = Duration::from_secs(300) + Duration::from_millis(4 * size / 8);
        let mut said = 0;
        while !(coming.whole() && going.whole() && other.whole()) && began.elapsed() < most {
            if began.elapsed().as_secs() / 20 >= said && !going.whole() {
                let (ground, air) = (
                    format!("ground {round}.{said}"),
                    format!("air {round}.{said}"),
                );
                said += 1;
                coming.sent(&ground);
                self.friend_writes(&ground).await;
                other.sent(&air);
                self.ui
                    .request::<p::TimelineSend>(Some(&self.me), text(&elsewhere, &air))
                    .await;
                let states = messages(&self.ui.replica(self.mine).list)
                    .iter()
                    .filter(|(item, _)| item["eventId"].is_null())
                    .map(|(item, body)| format!("{body}: {}", item["sendState"]))
                    .collect::<Vec<_>>();
                let up = self.link.carried().1 - before.1;
                eprintln!("NET file {:.0?}: up {up}, {states:?}", began.elapsed());
            }
            self.watch(Duration::from_millis(250), &mut coming, &mut going)
                .await;
            let sent = messages(&self.ui.replica(there).list);
            other.there(
                sent.iter()
                    .filter(|(item, _)| item["eventId"].is_string())
                    .map(|(_, body)| *body),
            );
            if self.link.carried().1 - before.1 > size / 3
                && let Some(trouble) = middle.take()
            {
                match trouble {
                    Trouble::None => {}
                    Trouble::Silence(time) => {
                        self.link.open(false);
                        self.watch(time, &mut coming, &mut going).await;
                        self.link.open(true);
                    }
                    Trouble::Lost => self.link.lose(),
                }
                eprintln!("NET file {:.0?}: {trouble:?} is over", began.elapsed());
            }
        }
        self.ui.unsubscribe(there);
        let took = |body: &str| going.0[body].1.expect("sent") - going.0[body].0;
        assert!(going.whole(), "not sent: {}", going.said());
        eprintln!(
            "NET file: out after {:.1?}, what was behind it after {:.1?}",
            took(&name),
            took(&after)
        );
        eprintln!("NET file: in the other room: out {}", other.said());
        self.report(
            &format!("file {kilobytes} kB, {trouble:?}"),
            &coming,
            &going,
            before,
        );
        let up = self.link.carried().1 - before.1;
        assert!(other.whole() && coming.whole());
        (took(&after), up as f64 / size as f64)
    }

    /// Nothing gets through for a while, in which both write; with `cut` the
    /// connections end as well. How long after it everything is there.
    async fn away(&mut self, time: Duration, cut: bool) -> Took {
        let what = format!(
            "{} {}s",
            if cut { "gone" } else { "silence" },
            time.as_secs()
        );
        let (mut coming, mut going) = (Trips::default(), Trips::default());
        let round = self.written.len();
        self.link.open(false);
        if cut {
            self.link.cut();
        }
        for n in 0..4 {
            self.friend_writes(&format!("ground {round}.{n}")).await;
            self.write(&format!("air {round}.{n}")).await;
            self.watch(time / 4, &mut coming, &mut going).await;
        }
        let shown = &self.ui.replica(self.mine).list;
        let states: Vec<_> = messages(shown)
            .iter()
            .filter(|(item, _)| item["eventId"].is_null())
            .map(|(item, _)| {
                let state = &item["sendState"];
                format!("{} {}", state["t"], state["reason"]["t"])
            })
            .collect();
        eprintln!("NET {what}: shown as {states:?}");
        for (item, body) in messages(shown) {
            assert_ne!(item["sendState"]["t"], "failed", "{body}: {item}");
        }
        assert!(
            messages(shown)
                .iter()
                .any(|(_, body)| *body == "before the flight"),
            "what was on screen went"
        );
        let before = self.link.carried();
        (0..4).for_each(|n| {
            coming.sent(&format!("ground {round}.{n}"));
            going.sent(&format!("air {round}.{n}"));
        });
        self.link.open(true);
        self.until_whole(&mut coming, &mut going, Duration::from_secs(200))
            .await;
        let took = self.report(&what, &coming, &going, before);
        self.watch(Duration::from_secs(5), &mut coming, &mut going)
            .await;
        took
    }

    /// The Wi-Fi leads everything to its sign-in page, then lets it through.
    async fn page(&mut self, time: Duration) {
        let page = std::env::var("DIRAC_TEST_TLS_PAGE").expect("DIRAC_TEST_TLS_PAGE");
        let there = std::env::var("DIRAC_TEST_TLS_FRONT").expect("DIRAC_TEST_TLS_FRONT");
        let accounts = self.ui.subscribe::<p::Accounts>(None, Empty {}).await;
        let session = self
            .ui
            .subscribe::<p::SessionStream>(Some(&self.me), Empty {})
            .await;
        let (mut coming, mut going) = (Trips::default(), Trips::default());
        self.link.lead(&page);
        self.friend_writes("ground page").await;
        self.write("air page").await;
        self.watch(time, &mut coming, &mut going).await;
        let session = &self.ui.replica(session).value;
        assert_eq!(session["sync"], "offline", "{session}");
        assert_eq!(session["unreachable"]["code"], "certificate", "{session}");
        let account = &self.ui.replica(accounts).keyed[&self.me];
        assert!(account["attention"].is_null(), "{account}");
        assert_eq!(account["phase"], "ready");
        let before = self.link.carried();
        coming.sent("ground page");
        going.sent("air page");
        self.link.lead(&there);
        self.until_whole(&mut coming, &mut going, Duration::from_secs(200))
            .await;
        self.report("page", &coming, &going, before);
    }

    /// The connections carry nothing anymore, with no word of it, as after a
    /// change of the network, and a message is written on board, `times` over.
    async fn stale(&mut self, times: usize) -> Vec<Duration> {
        self.link.be(Quality::GOOD);
        let mut took = Vec::new();
        for n in 0..times {
            let (mut none, mut going) = (Trips::default(), Trips::default());
            self.watch(Duration::from_secs(6), &mut none, &mut going)
                .await;
            let before = self.link.carried();
            self.link.lose();
            let air = format!("air stale {n}");
            going.sent(&air);
            self.write(&air).await;
            self.until_whole(&mut none, &mut going, Duration::from_secs(90))
                .await;
            took.push(self.report("stale", &none, &going, before).going);
        }
        took
    }

    /// The network is there for 20 seconds, then gone for 20, and so on.
    async fn flap(&mut self, times: usize) {
        let (mut coming, mut going) = (Trips::default(), Trips::default());
        let before = self.link.carried();
        for n in 0..times {
            self.link.open(n % 2 == 0);
            if n % 4 == 1 {
                self.link.cut();
            }
            let (ground, air) = (format!("ground flap {n}"), format!("air flap {n}"));
            coming.sent(&ground);
            self.friend_writes(&ground).await;
            going.sent(&air);
            self.write(&air).await;
            self.watch(Duration::from_secs(20), &mut coming, &mut going)
                .await;
        }
        self.link.open(true);
        let back = Instant::now();
        self.until_whole(&mut coming, &mut going, Duration::from_secs(200))
            .await;
        eprintln!(
            "NET flap: whole {:.1?} after the last return",
            back.elapsed()
        );
        self.report("flap", &coming, &going, before);
    }

    /// Everything written on board reached the friend once, in order.
    async fn land(mut self) {
        let (me, friends, count) = (self.me.clone(), self.friends, self.written.len());
        let read = |list: &[Value]| -> Vec<String> {
            messages(list)
                .iter()
                .filter(|(item, _)| item["sender"] == me.as_str())
                .map(|(_, body)| (*body).to_owned())
                .collect()
        };
        self.there
            .wait(friends, "everything written on board", |r| {
                (read(&r.list).len() >= count).then_some(())
            })
            .await;
        self.there.pump_for(Duration::from_secs(2)).await;
        assert_eq!(read(&self.there.replica(friends).list), self.written);
        self.link.be(Quality::GOOD);
        drop(self.ui);
        self.backend.shutdown().await;
        drop(self.there);
        self.friend_backend.shutdown().await;
        for dir in &self.dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
    }
}

/// What a flight goes through, measured.
#[tokio::test(flavor = "multi_thread")]
async fn a_flight() {
    let Ok(plan) = std::env::var("DIRAC_TEST_FLIGHT") else {
        eprintln!("skipped: DIRAC_TEST_FLIGHT is not set");
        return;
    };
    let steps: Vec<(&str, u64)> = plan
        .split_whitespace()
        .map(|step| step.split_once(':').unwrap_or((step, "0")))
        .map(|(step, much)| (step, much.parse().expect("a number")))
        .collect();
    let rooms = steps.iter().find(|(step, _)| *step == "rooms");
    let rooms = rooms.map_or(0, |(_, rooms)| *rooms as usize);
    let Some(mut flight) = Flight::ready("flight", rooms).await else {
        return;
    };
    for (step, much) in steps {
        match step {
            "rooms" => {}
            "start" => flight.start().await,
            "talk" => _ = flight.talk(much as usize).await,
            "silence" => _ = flight.away(Duration::from_secs(much), false).await,
            "gone" => _ = flight.away(Duration::from_secs(much), true).await,
            "file" => _ = flight.file(much, Trouble::None).await,
            "file-silence" => {
                let gone = Trouble::Silence(Duration::from_secs(40));
                _ = flight.file(much, gone).await;
            }
            "file-lost" => _ = flight.file(much, Trouble::Lost).await,
            "pictures" => flight.pictures(much as usize).await,
            "page" => flight.page(Duration::from_secs(much)).await,
            "flap" => flight.flap(much as usize).await,
            "stale" => _ = flight.stale(much as usize).await,
            other => panic!("no such step: {other}"),
        }
    }
    flight.land().await;
}

/// Over a network that is far away and narrow, each message is there within
/// seconds, both ways. When nothing gets through for a while, what is on
/// screen stays and what is written waits; and with the network back, all of
/// it is there soon, once and in order, with no word to Dirac that the
/// network is back.
#[tokio::test(flavor = "multi_thread")]
async fn a_chat_goes_on_over_a_network_that_comes_and_goes() {
    let Some(mut flight) = Flight::ready("comes-and-goes", 0).await else {
        return;
    };
    let took = flight.talk(4).await;
    assert!(took.coming < Duration::from_secs(20), "{:?}", took.coming);
    assert!(took.going < Duration::from_secs(20), "{:?}", took.going);
    // At most 28 s in 24 measured returns, and 36 s in one where the homeserver
    // had forgotten the sync's position and sent all of it again.
    let took = flight.away(Duration::from_secs(60), true).await;
    assert!(took.coming < Duration::from_secs(35), "{:?}", took.coming);
    assert!(took.going < Duration::from_secs(50), "{:?}", took.going);
    flight.land().await;
}

/// A file goes on where it was after a while in which nothing got through,
/// and is sent once. What was written after it in its room waits for it; what
/// is written elsewhere goes meanwhile, and what others write comes in.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_goes_on_after_a_gap_in_a_bad_network() {
    let Some(mut flight) = Flight::ready("file-over-a-gap", 1).await else {
        return;
    };
    let gone = Trouble::Silence(Duration::from_secs(35));
    let (_, up) = flight.file(300, gone).await;
    assert!(up < 1.6, "the file went up {up:.1} times");
    flight.land().await;
}

/// A message written over connections that died unnoticed goes over a new one
/// within seconds, also the first one in a room, whose key goes first; not
/// only once the old ones are found out.
#[tokio::test(flavor = "multi_thread")]
async fn a_message_does_not_wait_for_a_connection_that_died() {
    let Some(mut flight) = Flight::ready("died", 0).await else {
        return;
    };
    for took in flight.stale(3).await {
        assert!(took < Duration::from_secs(9), "out after {took:?}");
    }
    flight.land().await;
}
