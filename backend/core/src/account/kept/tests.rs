//! What the user did while the homeserver was away, over a restart.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use dirac_protocol::rooms::{MarkRoomReadParams, SetAccountDataParams, SetPinnedParams};
use matrix_sdk::config::SyncSettings;
use serde_json::{Value, json};

use super::{
    super::{
        auth::tests::{restarted_in, signed_in},
        fake::{Log, Received},
    },
    *,
};
use crate::{AccountBackend, push::BriefSync};

const ROOM: &str = "!hall:example.org";
const ME: &str = "@me:example.org";
const PATIENCE: Duration = Duration::from_secs(20);

/// A homeserver with one room, that can be away for what the user does.
#[derive(Default)]
struct Server {
    /// What does not go through now: the end of a request's path.
    away: Mutex<Vec<&'static str>>,
    /// The writes that did, with their bodies.
    taken: Mutex<Vec<(String, Value)>>,
    /// The writes it answered 502.
    failed: AtomicUsize,
    /// What the rooms' syncs bring next.
    news: Mutex<Option<Value>>,
    pins: Mutex<Vec<String>>,
    /// Nobody may pin.
    no_pins: AtomicBool,
    /// Nor mark as read.
    no_reads: AtomicBool,
    /// No sync gets through.
    out_of_reach: AtomicBool,
    /// The room as the first sync brings it.
    hall: Mutex<Value>,
}

const WRITES: [&str; 4] = [
    "/read_markers",
    "/m.marked_unread",
    "/m.room.pinned_events",
    "/receipt/",
];

impl Server {
    fn answer(&self, received: &Received) -> Option<(u16, Value)> {
        let path = received.path.replace("%21", "!").replace("%3A", ":");
        if path.ends_with("simplified_msc3575/sync") {
            if self.out_of_reach.load(Ordering::SeqCst) {
                return Some((502, json!({})));
            }
            if received.body["conn_id"] != "room-list" {
                std::thread::sleep(Duration::from_millis(100));
                return Some((200, json!({ "pos": "1", "lists": {}, "rooms": {} })));
            }
            static POS: AtomicUsize = AtomicUsize::new(1);
            let news = self.news.lock().unwrap().take();
            if news.is_none() {
                std::thread::sleep(Duration::from_millis(50));
            }
            let mut answer = news.unwrap_or_else(|| json!({ "rooms": {} }));
            answer["pos"] = json!(POS.fetch_add(1, Ordering::SeqCst).to_string());
            answer["lists"] = json!({ "all_rooms": { "count": 1 } });
            return Some((200, answer));
        }
        if received.method == "GET" && path == "/_matrix/client/v3/sync" {
            let hall = self.hall.lock().unwrap().clone();
            let answer = json!({ "next_batch": "s1", "rooms": { "join": { ROOM: hall } } });
            return Some((200, answer));
        }
        if !WRITES.iter().any(|write| path.contains(write)) {
            return None;
        }
        let away = self.away.lock().unwrap().iter().any(|a| path.contains(a));
        if away {
            self.failed.fetch_add(1, Ordering::SeqCst);
            return Some((502, json!({})));
        }
        if path.contains("/read_markers") && self.no_reads.load(Ordering::SeqCst) {
            return Some((403, json!({ "errcode": "M_FORBIDDEN", "error": "no" })));
        }
        if path.contains("pinned_events") {
            if received.method == "GET" {
                return Some((200, json!({ "pinned": *self.pins.lock().unwrap() })));
            }
            if self.no_pins.load(Ordering::SeqCst) {
                return Some((403, json!({ "errcode": "M_FORBIDDEN", "error": "no" })));
            }
            let pinned = serde_json::from_value(received.body["pinned"].clone()).unwrap();
            *self.pins.lock().unwrap() = pinned;
        }
        let mut taken = self.taken.lock().unwrap();
        taken.push((path, received.body.clone()));
        Some((
            200,
            json!({ "event_id": format!("$written{}", taken.len()) }),
        ))
    }

    fn taken(&self, end: &str) -> Vec<(String, Value)> {
        let taken = self.taken.lock().unwrap();
        let of = taken.iter().filter(|(path, _)| path.contains(end));
        of.cloned().collect()
    }

    fn is_back(&self) {
        self.away.lock().unwrap().clear();
    }

    async fn failed(&self) {
        eventually("a write failed", || self.failed.load(Ordering::SeqCst) > 0).await;
    }
}

async fn eventually(what: &str, is: impl Fn() -> bool) {
    let until = Instant::now() + PATIENCE;
    while !is() {
        assert!(Instant::now() < until, "not in time: {what}");
        sleep(Duration::from_millis(10)).await;
    }
}

fn message(id: &str) -> Value {
    json!({
        "type": "m.room.message", "event_id": id, "sender": "@other:example.org",
        "origin_server_ts": 1_000, "content": { "msgtype": "m.text", "body": "words" },
    })
}

/// The hall as the first sync brings it: read up to `$one`, then `$two`. With
/// the account's own member event, without which a room keeps no record of
/// what is unread in it.
fn hall(marked: bool) -> Value {
    let mut data = vec![json!({ "type": "m.fully_read", "content": { "event_id": "$one" } })];
    if marked {
        data.push(json!({ "type": "m.marked_unread", "content": { "unread": true } }));
    }
    json!({
        "state": { "events": [{
            "type": "m.room.member", "state_key": ME, "event_id": "$joined", "sender": ME,
            "origin_server_ts": 500, "content": { "membership": "join" },
        }] },
        "timeline": {
            "events": [message("$one"), message("$two")],
            "limited": true, "prev_batch": "before",
        },
        "ephemeral": { "events": [{
            "type": "m.receipt",
            "content": { "$one": { "m.read": { ME: { "ts": 2_000 } } } },
        }] },
        "account_data": { "events": data },
        "unread_notifications": { "notification_count": 1, "highlight_count": 0 },
    })
}

struct Lab {
    server: Arc<Server>,
    account: AccountBackend,
    active: Arc<Active>,
    dir: std::path::PathBuf,
    log: Log,
    /// What the user started.
    acts: Mutex<Vec<tokio::task::JoinHandle<()>>>,
}

impl Lab {
    /// Signed in, with the hall counted and its record written.
    async fn new(marked: bool) -> Self {
        let server = Arc::new(Server::default());
        *server.hall.lock().unwrap() = hall(marked);
        let answers = server.clone();
        let (account, active, dir, log) = signed_in(move |received| answers.answer(received)).await;
        active
            .client
            .sync_once(SyncSettings::default())
            .await
            .unwrap();
        let lab = Self {
            server,
            account,
            active,
            dir,
            log,
            acts: Mutex::default(),
        };
        eventually("the unread message", || lab.unread() == Some(1)).await;
        let store = lab.active.client.state_store();
        let record = format!("chat.dirac.unread.{ROOM}").into_bytes();
        let until = Instant::now() + PATIENCE;
        while store.get_custom_value(&record).await.unwrap().is_none() {
            assert!(Instant::now() < until, "not in time: the record");
            sleep(Duration::from_millis(10)).await;
        }
        lab
    }

    fn away(&self, for_what: &[&'static str]) {
        *self.server.away.lock().unwrap() = for_what.to_vec();
    }

    fn room(&self) -> Room {
        let id = RoomId::parse(ROOM).unwrap();
        self.active.client.get_room(&id).unwrap()
    }

    fn unread(&self) -> Option<u32> {
        let counting = self.active.book.published(&RoomId::parse(ROOM).unwrap())?;
        (!counting.pending).then_some(counting.counts.messages)
    }

    /// Whether the room shows marked unread.
    fn marked(&self) -> bool {
        let published = self.active.book.published(self.room().room_id());
        published
            .and_then(|counting| counting.marked_unread)
            .unwrap_or_else(|| self.room().is_marked_unread())
    }

    /// The same as a list of rooms has it, also before the room is counted or
    /// its record is in.
    async fn listed_marked(&self) -> bool {
        let (book, rules) = (&self.active.book, self.active.rules());
        let counting = book.shown(&self.room(), &rules).await;
        ledger::as_unread(&rules, &self.room(), &counting).marked_unread
    }

    /// Does something that waits for the homeserver, until it failed once.
    async fn starts<F>(&self, act: impl FnOnce(Arc<Active>) -> F)
    where
        F: Future<Output = ()> + Send + 'static,
    {
        let act = tokio::spawn(act(self.active.clone()));
        self.acts.lock().unwrap().push(act);
        self.server.failed().await;
    }

    async fn reads(&self) {
        self.starts(|active| async move {
            let _ = active.mark_room_read(whole_room()).await;
        })
        .await;
    }

    async fn restart(self) -> Self {
        self.restart_with(None).await
    }

    /// Started again, with what the first sync brings then.
    async fn restart_with(self, news: Option<Value>) -> Self {
        self.restart_in(false, news).await
    }

    async fn restart_in(self, background: bool, news: Option<Value>) -> Self {
        let Self {
            server,
            account,
            active,
            dir,
            log,
            acts,
        } = self;
        account.shutdown().await;
        // They end with their account, or two would write what is kept.
        for act in acts.into_inner().unwrap() {
            let ended = timeout(act, Duration::from_secs(5)).await;
            ended
                .expect("an act goes on after its account stopped")
                .unwrap();
        }
        drop(active);
        *server.news.lock().unwrap() = news;
        let (account, active) = restarted_in(account, &dir, background).await;
        Self {
            server,
            account,
            active,
            dir,
            log,
            acts: Mutex::default(),
        }
    }

    /// The brief sync after a push of `event`, which goes on until the
    /// homeserver brings that.
    fn brief_sync(&self, event: &str) -> tokio::task::JoinHandle<BriefSync> {
        let room = self.room().room_id().to_owned();
        self.active.briefly.named(room, event.try_into().unwrap());
        let active = self.active.clone();
        let deadline = Instant::now() + PATIENCE;
        tokio::spawn(async move { active.sync_briefly(deadline).await })
    }

    /// The homeserver has a new message for the brief sync: once that runs,
    /// or the last request of the sync before it, cut short, would have it.
    async fn comes(&self, event: &str) {
        eventually("the brief sync runs", || self.active.briefly.runs()).await;
        let news = json!({ "rooms": { ROOM: {
            "timeline": [message(event)], "limited": false, "num_live": 1,
        } } });
        *self.server.news.lock().unwrap() = Some(news);
    }

    async fn record(&self) -> Option<Vec<u8>> {
        let store = self.active.client.state_store();
        store.get_custom_value(KEY).await.unwrap()
    }

    /// Everything kept was finished, or given up.
    async fn nothing_left(&self) {
        let kept = &self.active.kept;
        eventually("nothing is kept", || {
            let state = kept.state.lock().unwrap();
            state.acts.is_empty() && !state.changed && state.written.is_none()
        })
        .await;
        assert_eq!(self.record().await, None);
    }

    /// Keeps a read of the hall as if it did not get through.
    async fn keep(&self, scope: Scope, event: &str, private: bool) {
        let act = self.active.kept.put(Act::Read(KeptRead {
            room: RoomId::parse(ROOM).unwrap(),
            scope,
            event: event.try_into().unwrap(),
            private,
            effect: Effect::default(),
            behind: Vec::new(),
        }));
        drop(act.expect("it is kept"));
    }

    async fn ends(self) {
        self.account.shutdown().await;
        let _ = std::fs::remove_dir_all(self.dir);
    }
}

fn whole_room() -> MarkRoomReadParams {
    MarkRoomReadParams {
        room_id: ROOM.to_owned(),
        private: false,
        main_only: false,
        keep_marked_unread: false,
    }
}

fn pin(event: &str, pinned: bool) -> SetPinnedParams {
    SetPinnedParams {
        room_id: ROOM.to_owned(),
        event_id: event.to_owned(),
        pinned,
    }
}

/// A read, and the unread mark it cleared, that the homeserver did not take
/// before the app was closed: the next start shows the room read from its
/// first moment, while the homeserver is still away, and gets both through.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_not_taken_shows_and_is_finished_at_the_next_start() {
    let lab = Lab::new(true).await;
    assert!(lab.marked());
    lab.away(&["/read_markers", "/m.marked_unread"]);
    lab.reads().await;
    eventually("read here", || lab.unread() == Some(0)).await;

    let lab = lab.restart().await;
    let mut shown = lab.active.book.changes();
    let mut seen = 0;
    let until = Instant::now() + Duration::from_secs(2);
    while Instant::now() < until {
        if let Some(unread) = lab.unread() {
            assert_eq!(unread, 0, "the room shows unread again");
            assert!(!lab.marked(), "the mark shows again");
            seen += 1;
        }
        let _ = timeout(shown.recv(), Duration::from_millis(20)).await;
    }
    assert!(seen > 0, "the room was not shown");
    let marker = ledger::fully_read(&lab.room()).await;
    let marker = lab.active.kept.marker(lab.room().room_id(), marker);
    assert_eq!(marker.unwrap(), "$two");
    assert!(lab.server.taken("").is_empty());

    lab.server.is_back();
    lab.nothing_left().await;
    let reads = lab.server.taken("/read_markers");
    assert_eq!(reads.len(), 1);
    assert_eq!(
        reads[0].1,
        json!({ "m.fully_read": "$two", "m.read": "$two" })
    );
    assert_eq!(lab.server.taken("/m.marked_unread").len(), 1);
    assert_eq!(lab.unread(), Some(0));

    // Once is enough.
    let lab = lab.restart().await;
    sleep(Duration::from_millis(500)).await;
    assert_eq!(lab.server.taken("").len(), 2);
    lab.ends().await;
}

/// What the homeserver takes in time is never written to the disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_act_taken_in_time_is_not_written() {
    let lab = Lab::new(true).await;
    lab.active.mark_room_read(whole_room()).await.unwrap();
    lab.active.set_pinned(pin("$two", true)).await.unwrap();
    assert_eq!(lab.server.taken("").len(), 3);
    {
        let state = lab.active.kept.state.lock().unwrap();
        assert!(state.acts.is_empty() && state.written.is_none() && !state.changed);
    }
    assert_eq!(lab.record().await, None);
    lab.ends().await;
}

/// A room marked unread by hand after a read that did not get through is
/// unread at the next start, and the older read is not sent.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mark_set_by_hand_wins_over_an_older_kept_read() {
    let lab = Lab::new(false).await;
    lab.away(&["/read_markers"]);
    lab.reads().await;
    eventually("the read is written", || {
        lab.active.kept.state.lock().unwrap().written.is_some()
    })
    .await;
    let mark = SetAccountDataParams {
        room_id: Some(ROOM.to_owned()),
        event_type: "m.marked_unread".to_owned(),
        content: json!({ "unread": true }),
    };
    lab.active.set_account_data(mark).await.unwrap();

    let data = json!([{ "type": "m.marked_unread", "content": { "unread": true } }]);
    let news = json!({
        "rooms": {},
        "extensions": { "account_data": { "global": [], "rooms": { ROOM: data } } },
    });
    let lab = lab.restart_with(Some(news)).await;
    lab.server.is_back();
    eventually("the mark", || lab.marked()).await;
    lab.active.whole_list().await;
    lab.nothing_left().await;
    assert!(lab.server.taken("/read_markers").is_empty());
    assert!(lab.marked());
    lab.ends().await;
}

/// A room marked unread, and read before a sync brought that mark back, while
/// the homeserver does not take the read until the app is closed: the next
/// start shows the room read, also as the mark comes, and has it cleared. Not
/// where another device cleared it meanwhile.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mark_that_had_not_come_back_is_cleared_at_the_next_start() {
    let marked = |unread: bool| {
        let data = json!([{ "type": "m.marked_unread", "content": { "unread": unread } }]);
        json!({
            "rooms": {},
            "extensions": { "account_data": { "global": [], "rooms": { ROOM: data } } },
        })
    };
    // What the first sync brings of it, and how often it is to be cleared.
    for (news, clears) in [(Some(true), 1), (None, 1), (Some(false), 0)] {
        let lab = Lab::new(false).await;
        let mark = SetAccountDataParams {
            room_id: Some(ROOM.to_owned()),
            event_type: "m.marked_unread".to_owned(),
            content: json!({ "unread": true }),
        };
        lab.active.set_account_data(mark).await.unwrap();
        assert!(lab.marked());
        assert!(!lab.room().is_marked_unread(), "it did not come back");
        lab.away(&["/read_markers", "/m.marked_unread"]);
        lab.reads().await;
        eventually("read here", || !lab.marked()).await;

        let lab = lab.restart_with(news.map(marked)).await;
        let stays_read = async |lab: &Lab| {
            let mut shown = lab.active.book.changes();
            let until = Instant::now() + Duration::from_secs(1);
            while Instant::now() < until {
                assert!(
                    !lab.listed_marked().await,
                    "the mark shows again ({news:?})"
                );
                let _ = timeout(shown.recv(), Duration::from_millis(20)).await;
            }
        };
        stays_read(&lab).await;
        lab.server.is_back();
        lab.nothing_left().await;
        // The one that set it is the first.
        let written = lab.server.taken("/m.marked_unread");
        assert_eq!(written.len(), 1 + clears, "{news:?}");
        if clears > 0 {
            assert_eq!(written[1].1, json!({ "unread": false }));
        }
        // The mark comes only now: it is older than the read.
        if news.is_none() {
            *lab.server.news.lock().unwrap() = Some(marked(true));
            stays_read(&lab).await;
        }
        lab.ends().await;
    }
}

/// The user marks the room unread again while the clearing of the mark before
/// still waits after a start: the new mark shows from then on, also as it
/// comes back, and is not cleared.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_mark_set_while_a_kept_clearing_waits_shows() {
    let set = || SetAccountDataParams {
        room_id: Some(ROOM.to_owned()),
        event_type: "m.marked_unread".to_owned(),
        content: json!({ "unread": true }),
    };
    // Whether the room's info had the mark before.
    for known in [true, false] {
        let lab = Lab::new(known).await;
        if !known {
            lab.active.set_account_data(set()).await.unwrap();
        }
        assert_eq!(lab.room().is_marked_unread(), known);
        lab.away(&["/read_markers", "/m.marked_unread"]);
        lab.reads().await;
        eventually("read here", || !lab.marked()).await;

        // The clearing waits for the first sync, which does not come yet.
        lab.server.out_of_reach.store(true, Ordering::SeqCst);
        let lab = lab.restart().await;
        assert!(!lab.listed_marked().await);
        lab.server.is_back();
        lab.active.set_account_data(set()).await.unwrap();
        let stays_marked = async |lab: &Lab, when: &str| {
            let mut shown = lab.active.book.changes();
            let until = Instant::now() + Duration::from_secs(1);
            while Instant::now() < until {
                let marked = lab.listed_marked().await;
                assert!(marked, "the mark is gone {when} ({known})");
                let _ = timeout(shown.recv(), Duration::from_millis(20)).await;
            }
        };
        stays_marked(&lab, "before its sync").await;

        let data = json!([{ "type": "m.marked_unread", "content": { "unread": true } }]);
        *lab.server.news.lock().unwrap() = Some(json!({
            "rooms": {},
            "extensions": { "account_data": { "global": [], "rooms": { ROOM: data } } },
        }));
        lab.server.out_of_reach.store(false, Ordering::SeqCst);
        lab.nothing_left().await;
        stays_marked(&lab, "after its sync").await;
        let written = lab.server.taken("/m.marked_unread");
        assert!(
            written.iter().all(|(_, body)| body["unread"] == true),
            "{written:?}"
        );
        lab.ends().await;
    }
}

/// Another device read further while the app was closed: the kept read is
/// not written over that.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_read_does_not_move_another_devices_read_back() {
    let lab = Lab::new(false).await;
    lab.away(&["/read_markers"]);
    lab.reads().await;
    let news = json!({
        "rooms": { ROOM: {
            "timeline": [message("$three")], "limited": false, "num_live": 1,
        } },
        "extensions": {
            "account_data": { "global": [], "rooms": { ROOM: [
                { "type": "m.fully_read", "content": { "event_id": "$three" } },
            ] } },
            "receipts": { "rooms": { ROOM: {
                "type": "m.receipt",
                "content": { "$three": { "m.read": { ME: { "ts": 9_000 } } } },
            } } },
        },
    });
    let lab = lab.restart_with(Some(news)).await;
    lab.server.is_back();
    lab.nothing_left().await;
    assert_eq!(lab.server.taken(""), []);
    let marker = ledger::fully_read(&lab.room()).await;
    assert_eq!(marker.as_deref().unwrap(), "$three");
    let shown = lab.active.kept.marker(lab.room().room_id(), marker);
    assert_eq!(shown.unwrap(), "$three");
    lab.ends().await;
}

/// A kept read whose message the homeserver cannot place is given up, as
/// it may be the older one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_read_that_cannot_be_placed_is_given_up() {
    let lab = Lab::new(false).await;
    lab.keep(Scope::Main, "$gone", false).await;
    let lab = lab.restart().await;
    lab.nothing_left().await;
    assert_eq!(lab.server.taken(""), []);
    eventually("unread as before", || lab.unread() == Some(1)).await;
    lab.ends().await;
}

/// A private read stays private, and a thread's a thread's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_read_keeps_its_kind() {
    let lab = Lab::new(false).await;
    let root: OwnedEventId = "$one".try_into().unwrap();
    lab.keep(Scope::Thread(root), "$two", true).await;
    lab.keep(Scope::All, "$two", true).await;
    let lab = lab.restart().await;
    lab.nothing_left().await;
    let thread = lab.server.taken("/receipt/m.read.private/");
    assert_eq!(thread.len(), 1);
    assert_eq!(thread[0].1["thread_id"], "$one");
    let room = lab.server.taken("/read_markers");
    assert_eq!(room.len(), 1);
    assert_eq!(
        room[0].1,
        json!({ "m.fully_read": "$two", "m.read.private": "$two" })
    );
    assert_eq!(lab.server.taken("").len(), 2);
    lab.ends().await;
}

/// The latest read of a room takes the place of the one before it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_room_keeps_one_read_of_each_kind() {
    let lab = Lab::new(false).await;
    for event in ["$one", "$two"] {
        lab.keep(Scope::All, event, false).await;
    }
    lab.active.save_kept(true).await;
    let record = Record::decode(&lab.record().await.unwrap()).unwrap();
    assert_eq!(record.reads.len(), 1);
    assert_eq!(record.reads[0].event, "$two");
    lab.ends().await;
}

/// A pin that did not get through is there at the next start, and is made
/// to the list the room has by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pin_not_taken_is_made_to_the_list_as_it_is_then() {
    let lab = Lab::new(false).await;
    lab.away(&["/m.room.pinned_events"]);
    lab.starts(|active| async move {
        let _ = active.set_pinned(pin("$two", true)).await;
    })
    .await;

    let lab = lab.restart().await;
    let shown = |list: &[&str]| {
        let list = list.iter().map(|id| id.to_string()).collect();
        lab.active.pins.shown(lab.room().room_id(), list)
    };
    assert_eq!(shown(&[]), ["$two"]);
    // Someone else pinned another meanwhile.
    *lab.server.pins.lock().unwrap() = vec!["$theirs".to_owned()];
    lab.server.is_back();
    lab.nothing_left().await;
    assert_eq!(*lab.server.pins.lock().unwrap(), ["$theirs", "$two"]);
    assert_eq!(lab.server.taken("/m.room.pinned_events").len(), 1);
    // It shows until sync brings it, and as sync says from then on.
    assert_eq!(shown(&["$theirs"]), ["$theirs", "$two"]);
    lab.ends().await;
}

/// A kept pin the room does not allow is dropped, and the user is told.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_pin_refused_for_good_is_dropped_and_told() {
    let lab = Lab::new(false).await;
    lab.away(&["/m.room.pinned_events"]);
    lab.starts(|active| async move {
        let _ = active.set_pinned(pin("$two", true)).await;
    })
    .await;
    lab.server.no_pins.store(true, Ordering::SeqCst);
    let lab = lab.restart().await;
    lab.server.is_back();
    lab.nothing_left().await;
    let dropped = lab.active.dropped.get();
    assert_eq!(dropped.len(), 1);
    assert_eq!(dropped[0].what, DroppedSendKind::Pin);
    assert_eq!(dropped[0].event_id.as_deref(), Some("$two"));
    assert!(!dropped[0].gave_up);
    let shown = lab.active.pins.shown(lab.room().room_id(), Vec::new());
    assert!(shown.is_empty(), "it still shows");
    lab.ends().await;
}

/// A record that cannot be read, or of another form, is none, and goes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_unreadable_record_never_stops_a_start() {
    let mut lab = Lab::new(false).await;
    for record in [
        b"not a record".to_vec(),
        json!({ "revision": REVISION + 1, "reads": [] })
            .to_string()
            .into_bytes(),
    ] {
        let store = lab.active.client.state_store();
        store.set_custom_value_no_read(KEY, record).await.unwrap();
        lab = lab.restart().await;
        lab.nothing_left().await;
    }
    // Nothing else was asked of the homeserver for it.
    let log = lab.log.lock().unwrap().join("\n");
    assert!(!log.contains("/read_markers"));
    lab.ends().await;
}

/// A push starts the app, with a read, the mark it cleared and a pin of the
/// run before still to be sent. The brief sync after it sends none of them:
/// it may end at any moment, and nobody is there. It leaves them kept, and
/// the app that opens sends each once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_brief_sync_leaves_what_is_kept_to_the_open_app() {
    use matrix_sdk_ui::room_list_service::State as ListState;
    let writes = ["/read_markers", "/m.marked_unread", "/m.room.pinned_events"];
    let lab = Lab::new(true).await;
    lab.away(&writes);
    lab.reads().await;
    lab.starts(|active| async move {
        let _ = active.set_pinned(pin("$two", true)).await;
    })
    .await;
    eventually("the pin is kept", || {
        let state = lab.active.kept.state.lock().unwrap();
        state.acts.keys().any(|key| matches!(key, Key::Pin(..)))
    })
    .await;

    let lab = lab.restart_in(true, None).await;
    lab.server.is_back();
    let kept = lab.record().await.expect("the three are kept");
    let record = Record::decode(&kept).unwrap();
    assert_eq!(
        [record.reads.len(), record.clears.len(), record.pins.len()],
        [1; 3]
    );
    let syncing = lab.brief_sync("$three");
    // It brings the whole list, which is what the open app waits for.
    let list = lab.active.sync.room_list_service();
    eventually("the list runs", || {
        matches!(list.state().get(), ListState::Running)
    })
    .await;
    timeout(list.wait_until_all_rooms_fully_loaded(), PATIENCE)
        .await
        .expect("the whole list");
    sleep(Duration::from_millis(500)).await;
    assert_eq!(lab.server.taken(""), [], "sent from the background");
    lab.comes("$three").await;
    assert_eq!(syncing.await.unwrap(), BriefSync::Completed);
    assert_eq!(lab.record().await, Some(kept), "it is kept as it was");
    let shown = lab.active.pins.shown(lab.room().room_id(), Vec::new());
    assert_eq!(shown, ["$two"]);

    lab.account.set_background(false);
    lab.nothing_left().await;
    for write in writes {
        assert_eq!(lab.server.taken(write).len(), 1, "{write}");
    }
    assert_eq!(
        lab.server.taken("/read_markers")[0].1,
        json!({ "m.fully_read": "$two", "m.read": "$two" })
    );
    assert_eq!(*lab.server.pins.lock().unwrap(), ["$two"]);
    eventually("the new message alone is unread", || {
        lab.unread() == Some(1)
    })
    .await;
    // The pin comes back as an event of the user's own after that message,
    // which nobody has seen.
    let pins = json!({
        "type": "m.room.pinned_events", "state_key": "", "event_id": "$pins", "sender": ME,
        "origin_server_ts": 3_000, "content": { "pinned": ["$two"] },
    });
    let news = json!({ "rooms": { ROOM: {
        "timeline": [pins], "limited": false, "num_live": 1,
    } } });
    *lab.server.news.lock().unwrap() = Some(news);
    let (cache, _handles) = crate::util::room_event_cache(&lab.room()).await.unwrap();
    let id: OwnedEventId = "$pins".try_into().unwrap();
    while cache.find_event(&id).await.unwrap().is_none() {
        sleep(Duration::from_millis(10)).await;
    }
    let until = Instant::now() + Duration::from_millis(500);
    while Instant::now() < until {
        assert_ne!(lab.unread(), Some(0), "the pin read the new message");
        sleep(Duration::from_millis(10)).await;
    }
    drop((cache, _handles));
    let lab = lab.restart().await;
    sleep(Duration::from_millis(500)).await;
    assert_eq!(lab.server.taken("").len(), 3, "once is enough");
    lab.ends().await;
}

/// What is under way as the app leaves is saved at once, also with a brief
/// sync right behind, which changes nothing of it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_is_under_way_is_saved_as_the_app_leaves_for_a_brief_sync() {
    let lab = Lab::new(false).await;
    lab.keep(Scope::All, "$two", false).await;
    // Long before its time.
    for entry in lab.active.kept.state.lock().unwrap().acts.values_mut() {
        entry.due = Some(Instant::now() + Duration::from_secs(3600));
    }
    lab.account.set_background(true);
    let syncing = lab.brief_sync("$three");
    eventually("it is saved", || {
        lab.active.kept.state.lock().unwrap().written.is_some()
    })
    .await;
    assert!(!syncing.is_finished(), "saved before the brief sync ended");
    let kept = lab.record().await.expect("it is kept");
    assert_eq!(Record::decode(&kept).unwrap().reads[0].event, "$two");
    lab.comes("$three").await;
    assert_eq!(syncing.await.unwrap(), BriefSync::Completed);
    assert_eq!(lab.record().await, Some(kept));
    assert_eq!(lab.server.taken(""), []);

    let lab = lab.restart().await;
    lab.nothing_left().await;
    assert_eq!(lab.server.taken("/read_markers").len(), 1);
    lab.ends().await;
}

/// A message that came with a brief sync while a read was kept is unread from
/// the next start's first moment on, also while no sync gets through then.
/// What the read cleared is unread again only once the homeserver refuses it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn what_came_after_a_kept_read_is_unread_at_the_next_start() {
    for refused in [false, true] {
        let lab = Lab::new(false).await;
        lab.away(&["/read_markers"]);
        lab.reads().await;
        let lab = lab.restart_in(true, None).await;
        let syncing = lab.brief_sync("$three");
        lab.comes("$three").await;
        assert_eq!(syncing.await.unwrap(), BriefSync::Completed);
        // A room whose record was read before the sync's answer came shows it
        // there too. Another one is counted once the app is open.
        eventually("the new message", || {
            let published = lab.active.book.published(lab.room().room_id());
            published.is_none_or(|counting| counting.counts.messages == 1)
        })
        .await;

        lab.server.out_of_reach.store(true, Ordering::SeqCst);
        let lab = lab.restart().await;
        let shown = || {
            let published = lab.active.book.published(lab.room().room_id())?;
            let ids = published.entries.iter().map(|entry| entry.id.to_string());
            Some((published.counts.messages, ids.collect::<Vec<_>>()))
        };
        eventually("the room", || shown().is_some()).await;
        let until = Instant::now() + Duration::from_secs(1);
        while Instant::now() < until {
            assert_eq!(shown(), Some((1, vec!["$three".to_owned()])));
            sleep(Duration::from_millis(10)).await;
        }

        lab.server.no_reads.store(refused, Ordering::SeqCst);
        lab.server.is_back();
        lab.server.out_of_reach.store(false, Ordering::SeqCst);
        lab.nothing_left().await;
        let unread = match refused {
            true => vec!["$two".to_owned(), "$three".to_owned()],
            false => vec!["$three".to_owned()],
        };
        eventually("what is unread in the end", || {
            let mut now = shown().map(|(_, ids)| ids).unwrap_or_default();
            now.sort_by_key(|id| id != "$two");
            now == unread
        })
        .await;
        let taken = lab.server.taken("/read_markers").len();
        assert_eq!(taken, usize::from(!refused));
        lab.ends().await;
    }
}

/// A read that is tried again and again goes through during a brief sync:
/// it is sent once, and the next start has nothing left of it to send.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_read_taken_during_a_brief_sync_is_not_kept() {
    let lab = Lab::new(false).await;
    lab.away(&["/read_markers"]);
    lab.reads().await;
    lab.account.set_background(true);
    let syncing = lab.brief_sync("$three");
    eventually("the read is saved", || {
        lab.active.kept.state.lock().unwrap().written.is_some()
    })
    .await;
    lab.server.is_back();
    lab.nothing_left().await;
    assert!(!syncing.is_finished(), "taken before the brief sync ended");
    lab.comes("$three").await;
    assert_eq!(syncing.await.unwrap(), BriefSync::Completed);

    let lab = lab.restart().await;
    sleep(Duration::from_millis(500)).await;
    assert_eq!(lab.server.taken("/read_markers").len(), 1);
    lab.ends().await;
}
