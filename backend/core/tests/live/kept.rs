//! What the homeserver did not take before Dirac was closed.

use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use super::{
    support::{Seen, tokio, wait_closed},
    *,
};
use dirac_protocol::rooms::{ArrangeParams, ArrangedList, ArrangedPlace, SetPinnedParams};
use matrix_sdk::reqwest::Method;

/// The writes of reads, unread marks and pins on their way to a homeserver.
#[derive(Default)]
pub(super) struct Writes {
    /// The homeserver is away for them.
    pub away: AtomicBool,
    /// The kinds of those it was not given, and of those it was.
    kinds: [Mutex<Vec<String>>; 2],
}

impl Writes {
    pub async fn to(homeserver: &str) -> (Proxy, Arc<Self>) {
        let writes = Arc::new(Self::default());
        let proxy = Proxy::start(homeserver, {
            let writes = writes.clone();
            move |seen: &Seen<'_>| {
                let read = seen.path.ends_with("/read_markers");
                let mark = seen.path.ends_with("/m.marked_unread");
                let pin = seen.method == "PUT" && seen.path.contains("/m.room.pinned_events");
                if !(read || mark || pin) {
                    return Verdict::Forward;
                }
                let refused = writes.away.load(SeqCst);
                let kind = [("read", read), ("mark", mark), ("pin", pin)];
                let kind = kind.into_iter().find(|(_, is)| *is).unwrap().0;
                writes.kinds[usize::from(!refused)]
                    .lock()
                    .unwrap()
                    .push(kind.to_owned());
                match refused {
                    true => Verdict::Answer(502, json!({})),
                    false => Verdict::Forward,
                }
            }
        })
        .await;
        (proxy, writes)
    }

    /// From now on nothing gets through.
    pub fn goes_away(&self) {
        self.away.store(true, SeqCst);
        self.kinds[1].lock().unwrap().clear();
    }

    /// Whether one of each kind was refused.
    pub fn all_refused(&self) -> bool {
        let refused = self.kinds[0].lock().unwrap();
        let all = ["read", "mark", "pin"];
        all.iter().all(|kind| refused.iter().any(|one| one == kind))
    }

    pub fn taken(&self) -> Vec<String> {
        let mut taken = self.kinds[1].lock().unwrap().clone();
        taken.sort();
        taken
    }
}

/// What a run of the app left.
pub(super) struct Unfinished {
    pub me: String,
    pub room_id: String,
    /// The room's two messages. The latest is read and pinned.
    pub first: String,
    pub latest: String,
    /// What the account's pushes are told by, where it gets any.
    pub tag: Option<String>,
}

/// A run of the app that ends with a room read, marked as not unread any
/// more, and its latest message pinned, while the homeserver refused all
/// three. `accounts`: the user's and a friend's. `token`: the app's, for
/// pushes.
pub(super) async fn run_refused(
    dir: &std::path::Path,
    (homeserver, proxy): (&str, &Proxy),
    writes: &Arc<Writes>,
    accounts: [&support::TestAccount; 2],
    token: Option<&str>,
) -> Unfinished {
    let (dir, homeserver, url) = (dir.to_owned(), homeserver.to_owned(), proxy.url.clone());
    let (writes, accounts) = (writes.clone(), accounts.map(Clone::clone));
    let token = token.map(str::to_owned);
    let run = async move || {
        let friend = OtherClient::login(&homeserver, &accounts[1]).await;
        let (backend, host) = start_with_host(&dir).await;
        let mut ui = Ui::connect(&backend);
        let me = login(&mut ui, &url, &accounts[0]).await;
        let mut tag = None;
        if let Some(token) = &token {
            let rules = push::every_message();
            ui.request::<p::NotificationsSetRules>(Some(&me), rules)
                .await;
            push::set_token(&mut ui, &me, token).await;
            tag = Some(push::kept_tag(&mut ui, &host, &me).await);
        }
        let made = json!({
            "name": "Kept", "preset": "public_chat",
            "power_level_content_override": { "events": { "m.room.pinned_events": 0 } },
        });
        let made = friend.ask(Method::POST, "/createRoom", made).await;
        let room_id = made["room_id"].as_str().unwrap().to_owned();
        let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
        let join = JoinParams {
            id_or_alias: room_id.clone(),
            via: Vec::new(),
        };
        ui.request::<p::RoomJoin>(Some(&me), join).await;
        let first = say(&friend, &room_id, "one").await;
        let latest = say(&friend, &room_id, "two").await;
        ui.wait(rooms, "two unread messages", |r| {
            (r.keyed.get(&room_id)?["unread"]["messages"] == 2).then_some(())
        })
        .await;
        let mark = SetAccountDataParams {
            room_id: Some(room_id.clone()),
            event_type: "m.marked_unread".to_owned(),
            content: json!({ "unread": true }),
        };
        ui.request::<p::AccountSetData>(Some(&me), mark).await;
        // Let the room's record be written.
        ui.pump_for(Duration::from_secs(3)).await;

        writes.goes_away();
        let read = MarkRoomReadParams {
            room_id: room_id.clone(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        };
        ui.start::<p::RoomMarkRead>(Some(&me), read);
        let pin = SetPinnedParams {
            room_id: room_id.clone(),
            event_id: latest.clone(),
            pinned: true,
        };
        ui.start::<p::RoomSetPinned>(Some(&me), pin);
        ui.until("all three to be refused", |_| {
            writes.all_refused().then_some(())
        })
        .await;
        drop(ui);
        backend.shutdown().await;
        Unfinished {
            me,
            room_id,
            first,
            latest,
            tag,
        }
    };
    support::one_run(run).await
}

/// Sends a message, and gives its event ID.
pub(super) async fn say(client: &OtherClient, room_id: &str, text: &str) -> String {
    let path = format!("/rooms/{}/send/m.room.message/{text}", urlencode(room_id));
    let content = json!({ "msgtype": "m.text", "body": text });
    let sent = client.ask(Method::PUT, &path, content).await;
    sent["event_id"].as_str().unwrap().to_owned()
}

/// How long a start is watched: until all of it has shown, and 5 s from then
/// on. A start opens the stores before anything shows, with some nine syncs of
/// the disk one after the other here (this host does not hold its folder
/// alone, as the apps' do, and also writes the lock between processes), and
/// what others changed comes with the first sync, which writes as well. On a
/// disk that takes 0.3 s for each, 5 s from the start were too few at times.
struct Watch {
    started: Instant,
    all_since: Option<Instant>,
}

impl Watch {
    fn new() -> Self {
        Self {
            started: Instant::now(),
            all_since: None,
        }
    }

    fn all_shown(&mut self) {
        self.all_since.get_or_insert_with(Instant::now);
    }

    fn goes_on(&self) -> bool {
        match self.all_since {
            Some(since) => since.elapsed() < Duration::from_secs(5),
            None => self.started.elapsed() < Duration::from_secs(30),
        }
    }
}

/// A room read, marked as not unread any more, and a message pinned, while
/// the homeserver refuses all three until the app is closed: the next start
/// shows them from its first moment on, with the homeserver still refusing,
/// and finishes each once, the pin on the list someone else changed since.
#[tokio::test(flavor = "multi_thread")]
async fn what_was_not_taken_before_the_close_is_finished_at_the_next_start() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let (proxy, writes) = Writes::to(&homeserver).await;
    let dir = data_dir("kept-acts");
    let both = [&accounts[0], &accounts[1]];
    let Unfinished {
        me,
        room_id,
        first,
        latest,
        ..
    } = run_refused(&dir, (&homeserver, &proxy), &writes, both, None).await;
    let friend = OtherClient::login(&homeserver, &accounts[1]).await;

    let path = format!("/rooms/{}", urlencode(&room_id));
    let pins = format!("{path}/state/m.room.pinned_events/");
    let theirs = json!({ "pinned": [first] });
    friend.ask(Method::PUT, &pins, theirs).await;

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let mut watch = Watch::new();
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let params = RoomParams {
        room_id: room_id.clone(),
    };
    let room = ui.subscribe::<p::RoomStream>(Some(&me), params).await;
    // The room is open: the pins of others come with it at once, and not only
    // when rooms are readied, for which the streams of other tests in this
    // process are waited for.
    ui.subscribe::<p::Timeline>(Some(&me), live_timeline(&room_id))
        .await;
    let mut looks = 0;
    let mut pinned = Value::Null;
    while watch.goes_on() {
        ui.pump(Duration::from_millis(20)).await;
        if let Some(shown) = ui.replica(rooms).keyed.get(&room_id) {
            let unread = &shown["unread"];
            assert_eq!(unread["messages"], 0, "unread again: {unread}");
            assert_eq!(unread["dot"], false, "unread again: {unread}");
            assert_eq!(unread["markedUnread"], false, "marked again: {unread}");
        }
        let details = &ui.replica(room).value;
        if details.is_object() {
            looks += 1;
            pinned = details["pinnedEventIds"].clone();
            let mine = pinned.as_array().unwrap().iter().any(|id| *id == latest);
            assert!(mine, "the pin is not there: {pinned}");
            if details["fullyReadPending"] != true {
                assert_eq!(details["fullyReadEventId"], latest);
            }
            if pinned == json!([first, latest]) {
                watch.all_shown();
            }
        }
    }
    assert!(looks > 0, "the room was not shown");
    assert_eq!(pinned, json!([first, latest]));
    assert_eq!(writes.taken(), Vec::<String>::new());

    writes.away.store(false, SeqCst);
    ui.until("all three to be taken", |_| {
        (writes.taken() == ["mark", "pin", "read"]).then_some(())
    })
    .await;
    ui.pump_for(Duration::from_secs(3)).await;
    assert_eq!(writes.taken(), ["mark", "pin", "read"], "once is enough");
    let there = friend.ask(Method::GET, &pins, json!({})).await;
    assert_eq!(there["pinned"], json!([first, latest]));
    let raw = OtherClient::login(&homeserver, &accounts[0]).await;
    let marker = format!("/user/{}{path}/account_data/m.fully_read", urlencode(&me));
    let marker = raw.ask(Method::GET, &marker, json!({})).await;
    assert_eq!(marker["event_id"], latest);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}

/// Spaces put in another order and a room pinned while the homeserver takes
/// neither: the next start shows both from its first moment on, and each is
/// made, in one write, to the list another device left meanwhile.
#[tokio::test(flavor = "multi_thread")]
async fn moves_not_taken_before_the_close_are_made_at_the_next_start() {
    const SPACES: &str = "in.cinny.spaces";
    const PINNED: &str = "chat.dirac.pinned_rooms";
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    let away = Arc::new(AtomicBool::new(false));
    // The writes the homeserver was not given, and those it was.
    let writes = Arc::new([Mutex::new(Vec::<&str>::new()), Mutex::default()]);
    let proxy = Proxy::start(&homeserver, {
        let (away, writes) = (away.clone(), writes.clone());
        move |seen: &Seen<'_>| {
            let kind = [SPACES, PINNED].into_iter().find(|kind| {
                seen.method == "PUT" && seen.path.ends_with(&format!("/account_data/{kind}"))
            });
            let Some(kind) = kind else {
                return Verdict::Forward;
            };
            let refused = away.load(SeqCst);
            writes[usize::from(!refused)].lock().unwrap().push(kind);
            match refused {
                true => Verdict::Answer(502, json!({})),
                false => Verdict::Forward,
            }
        }
    })
    .await;
    let count = |taken: bool, kind: &str| {
        let writes = writes[usize::from(taken)].lock().unwrap();
        writes.iter().filter(|one| **one == kind).count()
    };

    // The account's other device.
    let other = OtherClient::login(&homeserver, &accounts[0]).await;
    let mut ids = Vec::new();
    for content in [
        json!({ "name": "One", "creation_content": { "type": "m.space" } }),
        json!({ "name": "Two", "creation_content": { "type": "m.space" } }),
        json!({ "name": "Mine" }),
        json!({ "name": "Theirs" }),
    ] {
        let made = other.ask(Method::POST, "/createRoom", content).await;
        ids.push(made["room_id"].as_str().unwrap().to_owned());
    }
    let [one, two, mine, theirs] = &ids[..] else {
        unreachable!()
    };
    let dir = data_dir("kept-moves");
    let mut backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login(&mut ui, &proxy.url, &accounts[0]).await;
    let path = |kind: &str| format!("/user/{}/account_data/{kind}", urlencode(&me));
    let order = |ids: &[&String]| json!({ "sidebar": ids });
    let pins = |ids: &[&String]| json!({ "room_ids": ids });
    other
        .ask(Method::PUT, &path(SPACES), order(&[one, two]))
        .await;
    other.ask(Method::PUT, &path(PINNED), pins(&[])).await;
    let params = |kind: &str| AccountDataParams {
        event_type: kind.to_owned(),
        room_id: None,
        after_sync: None,
    };
    let spaces = ui
        .subscribe::<p::AccountData>(Some(&me), params(SPACES))
        .await;
    let pinned = ui
        .subscribe::<p::AccountData>(Some(&me), params(PINNED))
        .await;
    let rooms = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    ui.until("the lists and the rooms", |ui| {
        let known = ids
            .iter()
            .all(|id| ui.replica(rooms).keyed.contains_key(id));
        let lists = (&ui.replica(spaces).value, &ui.replica(pinned).value);
        (known && lists == (&order(&[one, two]), &pins(&[]))).then_some(())
    })
    .await;

    away.store(true, SeqCst);
    let arrange = |list, item: &String, to| ArrangeParams {
        list,
        item: item.clone(),
        to,
        loose: Vec::new(),
    };
    let first = ArrangedPlace::Before { other: one.clone() };
    let moved = arrange(ArrangedList::Spaces, two, first);
    ui.request::<p::AccountArrange>(Some(&me), moved).await;
    let pin = arrange(ArrangedList::PinnedRooms, mine, ArrangedPlace::On);
    ui.request::<p::AccountArrange>(Some(&me), pin).await;
    ui.until("both to show and to be refused", |ui| {
        let lists = (&ui.replica(spaces).value, &ui.replica(pinned).value);
        let shown = lists == (&order(&[two, one]), &pins(&[mine]));
        (shown && count(false, SPACES) > 0 && count(false, PINNED) > 0).then_some(())
    })
    .await;
    drop(ui);
    backend.shutdown().await;
    drop(backend);
    wait_closed(&dir).await;

    other.ask(Method::PUT, &path(PINNED), pins(&[theirs])).await;
    let mut there = order(&[one, two]);
    there["note"] = json!("kept");
    other.ask(Method::PUT, &path(SPACES), there.clone()).await;
    writes[1].lock().unwrap().clear();

    backend = start(&dir).await;
    ui = Ui::connect(&backend);
    let mut watch = Watch::new();
    let spaces = ui
        .subscribe::<p::AccountData>(Some(&me), params(SPACES))
        .await;
    let pinned = ui
        .subscribe::<p::AccountData>(Some(&me), params(PINNED))
        .await;
    let mut looks = 0;
    while watch.goes_on() {
        ui.pump(Duration::from_millis(20)).await;
        let shown = &ui.replica(spaces).value["sidebar"];
        if shown.is_array() {
            looks += 1;
            assert_eq!(*shown, json!([two, one]), "the old order is back");
        }
        let shown = &ui.replica(pinned).value["room_ids"];
        if let Some(shown) = shown.as_array() {
            assert!(shown.iter().any(|id| id == mine), "not pinned: {shown:?}");
        }
        if looks > 0 && ui.replica(pinned).value == pins(&[theirs, mine]) {
            watch.all_shown();
        }
    }
    assert!(looks > 0, "the spaces were not shown");
    assert_eq!(ui.replica(pinned).value, pins(&[theirs, mine]));
    assert_eq!((count(true, SPACES), count(true, PINNED)), (0, 0));

    away.store(false, SeqCst);
    ui.until("both to be taken", |_| {
        (count(true, SPACES) > 0 && count(true, PINNED) > 0).then_some(())
    })
    .await;
    ui.pump_for(Duration::from_secs(3)).await;
    assert_eq!((count(true, SPACES), count(true, PINNED)), (1, 1));
    there["sidebar"] = json!([two, one]);
    let now = other.ask(Method::GET, &path(SPACES), json!({})).await;
    assert_eq!(now, there);
    let now = other.ask(Method::GET, &path(PINNED), json!({})).await;
    assert_eq!(now, pins(&[theirs, mine]));
    assert_eq!(ui.replica(spaces).value, there);
    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
}
