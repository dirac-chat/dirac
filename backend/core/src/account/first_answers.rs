//! Every stream answers at once with what the device has, whatever the
//! homeserver holds: one that says nothing leaves its place on the screen
//! empty, and the page says after a while that it has not loaded.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use dirac_protocol::{Subscribe, envelope::Down};
use serde_json::{Value, json};

use super::{auth::tests::signed_in, fake::Received};
use crate::{AccountBackend, conn::Connection};

const HALL: &str = "!hall:example.org";
const ME: &str = "@me:example.org";
const FRIEND: &str = "@friend:example.org";
/// How long a homeserver may hold a request.
const HELD: Duration = Duration::from_secs(120);
/// How soon a stream answers: far less than anybody waits, and enough for a
/// busy machine.
const SOON: Duration = Duration::from_secs(5);
/// How long a failing test goes on listening, to say whether a silent stream
/// is slow or never answers.
const LATER: Duration = Duration::from_secs(20);

fn event(kind: &str, id: &str, content: Value) -> Value {
    json!({
        "type": kind, "event_id": id, "sender": FRIEND, "origin_server_ts": 1_000_000,
        "content": content,
    })
}

fn state(kind: &str, key: &str, content: Value) -> Value {
    let mut state = event(kind, &format!("${kind}{key}"), content);
    state["state_key"] = json!(key);
    state["sender"] = json!(if key == ME { ME } else { FRIEND });
    state
}

fn hall() -> Value {
    let words = |id: &str| {
        event(
            "m.room.message",
            id,
            json!({ "msgtype": "m.text", "body": "words" }),
        )
    };
    let mut reply = words("$reply");
    reply["content"]["m.relates_to"] = json!({ "rel_type": "m.thread", "event_id": "$root" });
    json!({
        "initial": true, "membership": "join", "joined_count": 5000, "invited_count": 0,
        "limited": true, "prev_batch": "before",
        "required_state": [
            state("m.room.create", "", json!({ "room_version": "10", "creator": FRIEND })),
            state("m.room.encryption", "", json!({ "algorithm": "m.megolm.v1.aes-sha2" })),
            state("m.room.name", "", json!({ "name": "Hall" })),
            state("m.room.pinned_events", "", json!({ "pinned": ["$older"] })),
            state("m.room.member", ME, json!({ "membership": "join" })),
            state("m.room.member", FRIEND, json!({ "membership": "join" })),
        ],
        "timeline": [words("$root"), reply, words("$last")],
    })
}

/// A homeserver with one large room, that holds what it is asked.
#[derive(Default)]
struct Server {
    /// Whether it holds every request but the syncs.
    holds: AtomicBool,
    /// And the syncs.
    holds_syncs: AtomicBool,
    /// What it holds now.
    held: Mutex<Vec<String>>,
}

impl Server {
    fn hold(&self, what: &AtomicBool, received: &Received) {
        if !what.load(SeqCst) {
            return;
        }
        let request = format!("{} {}", received.method, received.path);
        self.held.lock().unwrap().push(request.clone());
        let until = Instant::now() + HELD;
        while what.load(SeqCst) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(20));
        }
        let mut held = self.held.lock().unwrap();
        if let Some(at) = held.iter().position(|held| *held == request) {
            held.remove(at);
        }
    }

    fn answer(&self, received: &Received) -> Option<(u16, Value)> {
        if !received.path.ends_with("simplified_msc3575/sync") {
            self.hold(&self.holds, received);
            return None;
        }
        self.hold(&self.holds_syncs, received);
        let first = !received.target.contains("pos=");
        if !first {
            std::thread::sleep(Duration::from_millis(100));
        }
        let mut answer = json!({ "pos": "1", "lists": {}, "rooms": {} });
        if received.body["conn_id"] == "room-list" {
            answer["lists"] = json!({ "all_rooms": { "count": 1 } });
            if first {
                answer["rooms"] = json!({ HALL: hall() });
            }
        }
        Some((200, answer))
    }

    fn lets_go(&self) {
        self.holds.store(false, SeqCst);
        self.holds_syncs.store(false, SeqCst);
    }
}

/// What answers only once the homeserver did. The page never waits for the
/// first ones (`answersLate` in `replica.ts`). A timeline at an event this
/// device does not have asks for it, and has nothing to show before.
const LATE: [&str; 4] = [
    "presence of a room",
    "userVerification",
    "accountData after a sync",
    "timeline event",
];

/// Every stream a page opens, but a call's, with what it asks for: a name of
/// its own here, and the protocol's.
fn streams() -> Vec<(&'static str, &'static str, Value)> {
    let room = json!({ "roomId": HALL });
    let timeline = |focus: Value| json!({ "roomId": HALL, "focus": focus });
    let state = |kind: &str| json!({ "roomId": HALL, "type": kind });
    vec![
        ("session", "session", json!({})),
        ("inView", "inView", json!({})),
        ("keyBackup", "keyBackup", json!({})),
        ("rooms", "rooms", json!({})),
        ("spaces", "spaces", json!({})),
        ("room", "room", room.clone()),
        (
            "timeline live",
            "timeline",
            timeline(json!({ "t": "live" })),
        ),
        (
            "timeline event",
            "timeline",
            timeline(json!({ "t": "event", "eventId": "$older" })),
        ),
        (
            "timeline event held",
            "timeline",
            timeline(json!({ "t": "event", "eventId": "$last" })),
        ),
        (
            "timeline thread",
            "timeline",
            timeline(json!({ "t": "thread", "rootId": "$root" })),
        ),
        (
            "timeline pinned",
            "timeline",
            timeline(json!({ "t": "pinned" })),
        ),
        ("threads", "threads", room.clone()),
        ("members", "members", room.clone()),
        ("mentionRecency", "mentionRecency", room.clone()),
        ("roomState synced", "roomState", state("m.room.name")),
        (
            "roomState other",
            "roomState",
            state("im.ponies.room_emotes"),
        ),
        ("typing", "typing", room.clone()),
        ("eventChanges", "eventChanges", room.clone()),
        ("typingRooms", "typingRooms", json!({})),
        ("devices", "devices", json!({})),
        ("auth.qr", "auth.qr", json!({})),
        ("devices.link", "devices.link", json!({})),
        ("verification", "verification", json!({})),
        (
            "userVerification",
            "userVerification",
            json!({ "userId": FRIEND }),
        ),
        ("replacedPeople", "replacedPeople", room.clone()),
        ("heldHistory", "heldHistory", room.clone()),
        ("userRooms", "userRooms", json!({ "userId": FRIEND })),
        (
            "readers",
            "readers",
            json!({ "roomId": HALL, "eventId": "$last" }),
        ),
        (
            "readers in a thread",
            "readers",
            json!({ "roomId": HALL, "eventId": "$reply" }),
        ),
        (
            "readers of an old one",
            "readers",
            json!({ "roomId": HALL, "eventId": "$older" }),
        ),
        ("searchIndex", "searchIndex", json!({})),
        ("notifications", "notifications", json!({})),
        ("blockedMentions", "blockedMentions", json!({})),
        ("readElsewhere", "readElsewhere", json!({})),
        ("push", "push", json!({})),
        ("settings", "settings", json!({})),
        (
            "accountData",
            "accountData",
            json!({ "type": "org.example.any" }),
        ),
        (
            "accountData of a room",
            "accountData",
            json!({ "type": "org.example.any", "roomId": HALL }),
        ),
        (
            "accountData arranged",
            "accountData",
            json!({ "type": "in.cinny.spaces" }),
        ),
        (
            "accountData after a sync",
            "accountData",
            json!({ "type": "org.example.any", "afterSync": true }),
        ),
        ("accountDataEvents", "accountDataEvents", json!({})),
        ("presence", "presence", json!({ "users": [FRIEND] })),
        ("presence of a room", "presence", json!({ "roomId": HALL })),
        ("ownPresence", "ownPresence", json!({})),
        ("incomingCalls", "incomingCalls", json!({})),
        ("recentEmoji", "recentEmoji", json!({})),
    ]
}

type Answers = BTreeMap<u32, (Duration, Result<(), String>)>;

/// Opens every stream at once, and fails if one that may not says nothing
/// `SOON`: with what did answer, whether the silent ones do later, and what
/// the homeserver holds.
async fn all_answer(when: &str, account: &AccountBackend, server: &Server) {
    let started = Instant::now();
    let answers = Arc::new(Mutex::new(Answers::new()));
    let heard = answers.clone();
    let conn = Connection::new(Arc::new(move |down| {
        let (sub, answer) = match down {
            Down::Snap { sub, .. } => (sub, Ok(())),
            Down::End { sub, error } => (sub, Err(format!("ended: {}", error.message))),
            _ => return,
        };
        let answer = (started.elapsed(), answer);
        heard.lock().unwrap().entry(sub).or_insert(answer);
    }));
    let streams = streams();
    for (id, (_, name, params)) in (0..).zip(&streams) {
        let subscribe = Subscribe::parse(name, params.clone()).expect("a stream of the protocol");
        account.subscribe(&conn, id, subscribe, None);
    }
    let until = async |limit: Duration, enough: &dyn Fn(&Answers) -> bool| {
        while !enough(&answers.lock().unwrap()) && started.elapsed() < limit {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        answers.lock().unwrap().clone()
    };
    let soon = until(SOON, &|answers| answers.len() == streams.len()).await;
    let missing = |answers: &Answers| -> Vec<(u32, &str)> {
        (0..)
            .zip(&streams)
            .map(|(id, (what, ..))| (id, *what))
            .filter(|(id, what)| {
                !LATE.contains(what) && answers.get(id).is_none_or(|(_, answer)| answer.is_err())
            })
            .collect()
    };
    let silent = missing(&soon);
    if silent.is_empty() {
        conn.close();
        return;
    }
    let held = server.held.lock().unwrap().clone();
    let later = until(SOON + LATER, &|answers| missing(answers).is_empty()).await;
    conn.close();
    let silent: Vec<_> = silent
        .iter()
        .map(|(id, what)| match later.get(id) {
            Some((after, Ok(()))) => format!("{what}: after {after:.1?}"),
            Some((after, Err(error))) => format!("{what}: {error}, after {after:.1?}"),
            None => format!("{what}: not within {:?}", SOON + LATER),
        })
        .collect();
    let answered: Vec<_> = (0..)
        .zip(&streams)
        .filter_map(|(id, (what, ..))| Some(format!("{what}: {:.1?}", soon.get(&id)?.0)))
        .collect();
    panic!(
        "{when}: no answer within {SOON:?} from {silent:#?}\nanswered: {answered:#?}\nthe \
         homeserver held {held:#?}"
    );
}

#[test]
fn no_stream_is_left_out() {
    let opened = streams();
    let left_out: Vec<_> = Subscribe::NAMES
        .iter()
        .filter(|name| !opened.iter().any(|(_, opened, _)| opened == *name))
        .collect();
    // The app's own, and a call's, which joins one.
    assert_eq!(left_out, [&"accounts", &"call"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_stream_answers_while_the_homeserver_holds_what_it_is_asked() {
    let server = Arc::new(Server::default());
    let answers = server.clone();
    let (account, active, dir, _) = signed_in(move |received| answers.answer(received)).await;
    let until = Instant::now() + Duration::from_secs(20);
    let hall = matrix_sdk::ruma::RoomId::parse(HALL).unwrap();
    while active.client.get_room(&hall).is_none() {
        assert!(Instant::now() < until, "the room did not come");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    server.holds.store(true, SeqCst);
    for when in ["held, first", "held, again", "held, third"] {
        all_answer(when, &account, &server).await;
    }
    server.holds_syncs.store(true, SeqCst);
    tokio::time::sleep(Duration::from_millis(300)).await;
    all_answer("syncs held too", &account, &server).await;
    drop(active);

    // Started again while it holds everything.
    let host = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
    account.shutdown().await;
    drop(account);
    let claims = Arc::new(super::auth::tests::Recorded::default());
    let account = AccountBackend::new_with(host, "slot", claims, false);
    all_answer("started again", &account, &server).await;
    all_answer("started again, again", &account, &server).await;
    server.lets_go();
    account.shutdown().await;
}
