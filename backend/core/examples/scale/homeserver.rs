//! A homeserver with one made-up account on it: it answers a password login
//! and simplified sliding sync, and makes every room, member and message up
//! from its number when it is asked for. What is to happen on it is told over
//! `/control/`.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::Notify,
};

const ME: &str = "@me:example.org";
/// When the first message of every room was sent: just after the account
/// signs in, as the search index takes in nothing older.
static START: LazyLock<u64> = LazyLock::new(|| {
    let now = SystemTime::now().duration_since(UNIX_EPOCH);
    now.expect("a clock").as_millis() as u64 + 5_000
});

/// The account, by its size alone.
#[derive(Clone, Copy)]
pub struct Account {
    pub rooms: usize,
    pub spaces: usize,
    pub members: usize,
    pub messages: usize,
}

fn number(name: &str, otherwise: usize) -> usize {
    std::env::var(name).map_or(otherwise, |value| value.parse().expect(name))
}

impl Account {
    pub fn from_env() -> Self {
        Self {
            rooms: number("SCALE_ROOMS", 2_000),
            spaces: number("SCALE_SPACES", 200),
            members: number("SCALE_MEMBERS", 50_000),
            messages: number("SCALE_MESSAGES", 300_000),
        }
    }

    pub fn room_id(&self, index: usize) -> String {
        if index >= self.rooms {
            format!("!space{:0>12}:example.org", index - self.rooms)
        } else {
            format!("!room{index:0>13}:example.org")
        }
    }

    fn index(&self, room_id: &str) -> Option<usize> {
        let name = room_id.split(':').next()?;
        if let Some(space) = name.strip_prefix("!space") {
            return Some(self.rooms + space.parse::<usize>().ok()?);
        }
        name.strip_prefix("!room")?.parse().ok()
    }

    fn members_of(&self, room: usize) -> usize {
        match room {
            0 => self.members,
            room if room >= self.rooms => 50,
            room if is_direct(room) => 2,
            room => 5 + room * 37 % 300,
        }
    }

    /// How many messages a room has at first: a third of all in rooms 0 and
    /// 1, the rest over the others.
    fn messages_of(&self, room: usize) -> usize {
        match room {
            0 | 1 => self.messages / 6,
            room if room >= self.rooms => 0,
            _ => self.messages * 2 / 3 / (self.rooms - 2),
        }
    }

    fn user(&self, room: usize, member: usize) -> String {
        if member == 0 {
            return ME.to_owned();
        }
        // Rooms share their people, as those of one community do.
        let user = if room == 0 {
            member
        } else {
            1 + (room * 13 + member) % 5_000
        };
        format!("@person{user}:example.org")
    }

    fn name_of(&self, user_id: &str) -> String {
        format!("Person {}", user_id[1..].split(':').next().unwrap_or(""))
    }

    fn member(&self, room: usize, member: usize) -> Value {
        let user = self.user(room, member);
        json!({
            "type": "m.room.member",
            "event_id": format!("$m{room}_{member}"),
            "sender": user,
            "state_key": user,
            "origin_server_ts": *START - 1_000_000 + member as u64,
            "content": {
                "membership": "join",
                "displayname": self.name_of(&user),
                "avatar_url": format!("mxc://example.org/avatar{member}"),
            },
        })
    }

    fn event(&self, room: usize, index: usize) -> Value {
        let members = self.members_of(room);
        let sender = self.user(room, 1 + (index * 7 + room) % (members - 1).min(40));
        json!({
            "type": "m.room.message",
            "event_id": format!("$r{room}_{index}"),
            "sender": sender,
            "origin_server_ts": *START + index as u64,
            "content": { "msgtype": "m.text", "body": words(room, index) },
        })
    }

    fn state(&self, room: usize) -> Vec<Value> {
        let space = room >= self.rooms;
        let state = |event_type: &str, state_key: &str, content: Value| {
            json!({
                "type": event_type,
                "event_id": format!("${}{room}_{state_key}", event_type.replace('.', "")),
                "sender": self.user(room, 1),
                "state_key": state_key,
                "origin_server_ts": *START - 2_000_000,
                "content": content,
            })
        };
        let mut all = vec![
            state(
                "m.room.create",
                "",
                if space {
                    json!({ "room_version": "10", "type": "m.space" })
                } else {
                    json!({ "room_version": "10" })
                },
            ),
            state(
                "m.room.power_levels",
                "",
                json!({ "users": { self.user(room, 1): 100 }, "users_default": 0 }),
            ),
            state("m.room.join_rules", "", json!({ "join_rule": "invite" })),
            state(
                "m.room.history_visibility",
                "",
                json!({ "history_visibility": "shared" }),
            ),
            self.member(room, 0),
        ];
        if !is_direct(room) || space {
            all.push(state(
                "m.room.name",
                "",
                json!({ "name": format!("{} {room}", if space { "Space" } else { "Room" }) }),
            ));
            all.push(state(
                "m.room.topic",
                "",
                json!({ "topic": format!("What room {room} is about, in a sentence or two.") }),
            ));
        } else {
            all.push(self.member(room, 1));
        }
        // Their messages are sent in the clear all the same: what decrypting
        // costs is not measured here. Only encrypted rooms are in the search
        // index.
        if !room.is_multiple_of(3) && !space {
            all.push(state(
                "m.room.encryption",
                "",
                json!({ "algorithm": "m.megolm.v1.aes-sha2" }),
            ));
        }
        if space {
            let space = room - self.rooms;
            for child in 0..10 + space % 20 {
                all.push(state(
                    "m.space.child",
                    &self.room_id((space * 10 + child) % self.rooms),
                    json!({ "via": ["example.org"], "order": format!("{child:0>4}") }),
                ));
            }
        }
        all
    }

    /// The room as a sync first says it, with its last `limit` messages of
    /// `have`.
    fn room(&self, room: usize, have: usize, limit: usize, initial: bool) -> Value {
        let from = have.saturating_sub(limit);
        let timeline: Vec<Value> = (from..have).map(|index| self.event(room, index)).collect();
        let mut required = self.state(room);
        let mut senders = HashSet::new();
        for event in &timeline {
            let sender = event["sender"].as_str().unwrap();
            if senders.insert(sender.to_owned()) {
                let mut member = self.member(room, 1);
                member["event_id"] = json!(format!("$l{room}_{sender}"));
                member["sender"] = json!(sender);
                member["state_key"] = json!(sender);
                member["content"]["displayname"] = json!(self.name_of(sender));
                required.push(member);
            }
        }
        json!({
            "initial": initial,
            "is_dm": is_direct(room),
            "required_state": required,
            "timeline": timeline,
            "prev_batch": format!("t{from}"),
            "limited": from > 0,
            "num_live": 0,
            "joined_count": self.members_of(room),
            "invited_count": 0,
            "notification_count": 0,
            "highlight_count": 0,
            "bump_stamp": 1 + have,
            "heroes": [{
                "user_id": self.user(room, 1),
                "displayname": self.name_of(&self.user(room, 1)),
            }],
        })
    }
}

fn is_direct(room: usize) -> bool {
    room > 10 && room % 5 == 4
}

/// The words of a message: one in a thousand has a rare word.
fn words(room: usize, index: usize) -> String {
    const WORDS: [&str; 32] = [
        "water", "letter", "morning", "garden", "window", "yellow", "train", "bread", "winter",
        "people", "river", "music", "paper", "summer", "kitchen", "number", "evening", "street",
        "doctor", "travel", "coffee", "mountain", "picture", "answer", "silver", "forest",
        "market", "island", "engine", "teacher", "bridge", "candle",
    ];
    let mut seed = (room as u64 * 1_000_003 + index as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15);
    let mut text = String::new();
    for _ in 0..6 + index % 14 {
        seed ^= seed >> 29;
        seed = seed.wrapping_mul(0xBF58_476D_1CE4_E5B9);
        text.push_str(WORDS[(seed >> 40) as usize % WORDS.len()]);
        text.push(' ');
    }
    if (room * 31 + index) % 1000 == 7 {
        text.push_str("lighthouse ");
    }
    text.push_str(&index.to_string());
    text
}

/// One answer of the room list's sync that waits to be fetched: the messages
/// it brings, by room.
type Batch = BTreeMap<usize, usize>;

#[derive(Default)]
struct State {
    /// How many messages each room has now.
    have: HashMap<usize, usize>,
    /// The rooms the room list's connection was told of.
    told: HashSet<usize>,
    /// The rooms subscribed to whose messages were sent.
    subscribed: HashSet<usize>,
    waiting: Vec<Batch>,
    /// How many requests the room list's connection sent: only the last is
    /// answered with news, an earlier one was given up.
    turn: u64,
    pos: u64,
    /// Whether the room list's connection asks for news now, and there is
    /// none.
    idle: bool,
    requests: BTreeMap<String, u64>,
}

struct Server {
    account: Account,
    state: Mutex<State>,
    news: Notify,
}

pub fn run(account: Account, port: u16) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime");
    runtime.block_on(async move {
        let listener = TcpListener::bind(("127.0.0.1", port))
            .await
            .expect("a port");
        LazyLock::force(&START);
        println!("http://{}", listener.local_addr().expect("its address"));
        let server = Arc::new(Server {
            account,
            state: Mutex::new(State {
                have: (0..account.rooms + account.spaces)
                    .map(|room| (room, 1.min(account.messages_of(room))))
                    .collect(),
                ..State::default()
            }),
            news: Notify::new(),
        });
        loop {
            let Ok((socket, _)) = listener.accept().await else {
                continue;
            };
            let server = server.clone();
            tokio::spawn(async move { server.serve(socket).await });
        }
    });
}

/// Tells the homeserver something, and returns what it says.
pub async fn tell(server: &str, target: &str) -> Value {
    let address = server.trim_start_matches("http://");
    let mut socket = TcpStream::connect(address).await.expect("the homeserver");
    let request = format!("GET {target} HTTP/1.1\r\nhost: {address}\r\nconnection: close\r\n\r\n");
    socket.write_all(request.as_bytes()).await.expect("asked");
    let mut answer = Vec::new();
    socket.read_to_end(&mut answer).await.expect("answered");
    let answer = String::from_utf8(answer).expect("text");
    let body = answer.split_once("\r\n\r\n").expect("a body").1;
    let body = serde_json::from_str(body).expect("JSON");
    if target == "/control/log" {
        println!("{}", json!({ "requests": body }));
    }
    body
}

impl Server {
    async fn serve(self: Arc<Self>, mut socket: TcpStream) {
        let mut data = Vec::new();
        let mut buffer = vec![0; 65536];
        loop {
            let head_end = loop {
                if let Some(at) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                    break at + 4;
                }
                match socket.read(&mut buffer).await {
                    Ok(0) | Err(_) => return,
                    Ok(read) => data.extend_from_slice(&buffer[..read]),
                }
            };
            let head = String::from_utf8_lossy(&data[..head_end]).into_owned();
            let length = head
                .lines()
                .filter_map(|line| line.split_once(':'))
                .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                .and_then(|(_, value)| value.trim().parse::<usize>().ok())
                .unwrap_or(0);
            while data.len() < head_end + length {
                match socket.read(&mut buffer).await {
                    Ok(0) | Err(_) => return,
                    Ok(read) => data.extend_from_slice(&buffer[..read]),
                }
            }
            let body =
                serde_json::from_slice(&data[head_end..head_end + length]).unwrap_or(Value::Null);
            data.drain(..head_end + length);
            let mut line = head.lines().next().unwrap_or("").split_whitespace();
            let method = line.next().unwrap_or("").to_owned();
            let target = line.next().unwrap_or("").to_owned();
            let (status, body) = self.answer(&method, &target, body).await;
            let body = body.to_string();
            let close = head.contains("connection: close");
            let response = format!(
                "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\
                 {}\r\n{body}",
                body.len(),
                if close { "connection: close\r\n" } else { "" },
            );
            if socket.write_all(response.as_bytes()).await.is_err() || close {
                return;
            }
        }
    }

    async fn answer(&self, method: &str, target: &str, body: Value) -> (u16, Value) {
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        let query: HashMap<&str, &str> = query
            .split('&')
            .filter_map(|pair| pair.split_once('='))
            .collect();
        let asked = |name: &str| -> usize { query.get(name).map_or(0, |n| n.parse().unwrap()) };
        if let Some(what) = path.strip_prefix("/control/") {
            return (200, self.control(what, asked));
        }
        *self
            .state
            .lock()
            .unwrap()
            .requests
            .entry(format!("{method} {}", shape(path)))
            .or_default() += 1;
        if path.ends_with("org.matrix.simplified_msc3575/sync") {
            let timeout = Duration::from_millis(asked("timeout") as u64);
            if body["conn_id"] == "room-list" && !query.contains_key("pos") {
                // A new connection, which knows nothing yet.
                let mut state = self.state.lock().unwrap();
                state.told.clear();
                state.subscribed.clear();
            }
            return (200, self.sync(body, timeout).await);
        }
        let unknown = (
            404,
            json!({ "errcode": "M_NOT_FOUND", "error": "not here" }),
        );
        let account = &self.account;
        if let Some(room) = path.strip_prefix("/_matrix/client/v3/rooms/") {
            let Some((room_id, what)) = room.split_once('/') else {
                return unknown;
            };
            let room_id = room_id.replace("%21", "!").replace("%3A", ":");
            let Some(room) = account.index(&room_id) else {
                return unknown;
            };
            return match what {
                "members" => {
                    let members: Vec<Value> = (0..account.members_of(room))
                        .map(|member| {
                            let mut event = account.member(room, member);
                            event["room_id"] = json!(room_id);
                            event
                        })
                        .collect();
                    (200, json!({ "chunk": members }))
                }
                "messages" => {
                    let have = self.state.lock().unwrap().have[&room];
                    let to = query
                        .get("from")
                        .and_then(|from| from.strip_prefix('t'))
                        .map_or(have, |from| from.parse().unwrap());
                    let from = to.saturating_sub(asked("limit").max(10));
                    let chunk: Vec<Value> =
                        (from..to).rev().map(|i| account.event(room, i)).collect();
                    let mut answer = json!({ "chunk": chunk, "start": format!("t{to}") });
                    if from > 0 {
                        answer["end"] = json!(format!("t{from}"));
                    }
                    (200, answer)
                }
                _ => unknown,
            };
        }
        match (method, path) {
            (_, "/_matrix/client/versions") => (
                200,
                json!({
                    "versions": ["v1.11"],
                    "unstable_features": { "org.matrix.simplified_msc3575": true },
                }),
            ),
            ("GET", "/_matrix/client/v3/login") => {
                (200, json!({ "flows": [{ "type": "m.login.password" }] }))
            }
            ("POST", "/_matrix/client/v3/login") => (
                200,
                json!({ "user_id": ME, "access_token": "token", "device_id": "DEVICE" }),
            ),
            (_, "/_matrix/client/v3/keys/upload") => (
                200,
                json!({ "one_time_key_counts": { "signed_curve25519": 50 } }),
            ),
            (_, "/_matrix/client/v3/joined_rooms") => {
                let all: Vec<String> = (0..account.rooms + account.spaces)
                    .map(|room| account.room_id(room))
                    .collect();
                (200, json!({ "joined_rooms": all }))
            }
            (_, "/_matrix/client/v3/keys/query") => {
                (200, json!({ "device_keys": {}, "failures": {} }))
            }
            ("PUT" | "POST", _) => (200, json!({})),
            _ => unknown,
        }
    }

    fn control(&self, what: &str, asked: impl Fn(&str) -> usize) -> Value {
        let mut state = self.state.lock().unwrap();
        let account = &self.account;
        let one = |room: usize, events: usize| Batch::from([(room, events)]);
        match what {
            // Every message the account is to have: fifty rooms an answer,
            // twenty messages each, and more in the two rooms that have many.
            "fill" => {
                let mut left: Vec<(usize, usize)> = (0..account.rooms)
                    .map(|room| (room, account.messages_of(room) - state.have[&room]))
                    .collect();
                while !left.is_empty() {
                    for rooms in left.chunks_mut(50) {
                        let batch = rooms
                            .iter_mut()
                            .map(|(room, left)| {
                                let now = (*left / 50).max(20).min(*left);
                                *left -= now;
                                (*room, now)
                            })
                            .collect();
                        state.waiting.push(batch);
                    }
                    left.retain(|(_, left)| *left > 0);
                }
            }
            "changes" => {
                let rooms = asked("rooms").min(account.rooms);
                let step = account.rooms / rooms;
                state
                    .waiting
                    .push((0..rooms).map(|room| (room * step, 1)).collect());
            }
            "burst" => {
                let (events, each) = (asked("events"), asked("each"));
                for _ in 0..events / each {
                    state.waiting.push(one(asked("room"), each));
                }
            }
            "scatter" => {
                for event in 0..asked("events") {
                    state.waiting.push(one(event % account.rooms, 1));
                }
            }
            "waiting" => return json!(state.idle && state.waiting.is_empty()),
            "log" => return json!(std::mem::take(&mut state.requests)),
            _ => return Value::Null,
        }
        state.idle = false;
        drop(state);
        self.news.notify_waiters();
        json!(true)
    }

    async fn sync(&self, body: Value, timeout: Duration) -> Value {
        if body["conn_id"] != "room-list" {
            // The encryption's sync: nothing ever happens there.
            tokio::time::sleep(timeout).await;
            return json!({
                "pos": "1",
                "lists": {},
                "rooms": {},
                "extensions": {
                    "to_device": { "next_batch": "1", "events": [] },
                    "e2ee": {
                        "device_one_time_keys_count": { "signed_curve25519": 50 },
                        "device_unused_fallback_key_types": ["signed_curve25519"],
                    },
                },
            });
        }
        let deadline = tokio::time::Instant::now() + timeout;
        let turn = {
            let mut state = self.state.lock().unwrap();
            state.turn += 1;
            state.turn
        };
        self.news.notify_waiters();
        loop {
            let news = self.news.notified();
            tokio::pin!(news);
            news.as_mut().enable();
            if self.state.lock().unwrap().turn != turn {
                return json!({ "pos": "0", "rooms": {} });
            }
            if let Some(answer) = self.room_list(&body, timeout.is_zero()) {
                return answer;
            }
            if tokio::time::timeout_at(deadline, news).await.is_err() {
                self.state.lock().unwrap().idle = false;
                return self
                    .room_list(&body, true)
                    .expect("an answer when nothing is waited for");
            }
        }
    }

    /// The next answer of the room list's connection, or nothing when there
    /// is no news and the request may wait.
    fn room_list(&self, body: &Value, at_once: bool) -> Option<Value> {
        let account = &self.account;
        let mut state = self.state.lock().unwrap();
        let all = account.rooms + account.spaces;
        let mut rooms = serde_json::Map::new();
        let first = state.told.is_empty();
        let list = &body["lists"]["all_rooms"];
        let limit = list["timeline_limit"].as_u64().unwrap_or(1) as usize;
        for range in list["ranges"].as_array().into_iter().flatten() {
            let until = range[1].as_u64().unwrap_or(0) as usize;
            for room in 0..all.min(until + 1) {
                if state.told.insert(room) {
                    let have = state.have[&room];
                    rooms.insert(account.room_id(room), account.room(room, have, limit, true));
                }
            }
        }
        for room_id in body["room_subscriptions"]
            .as_object()
            .into_iter()
            .flat_map(|rooms| rooms.keys())
        {
            let Some(room) = account.index(room_id) else {
                continue;
            };
            if state.subscribed.insert(room) {
                let have = state.have[&room];
                rooms.insert(room_id.clone(), account.room(room, have, 20, false));
            }
        }
        if rooms.is_empty() && !state.waiting.is_empty() {
            for (room, events) in state.waiting.remove(0) {
                let from = state.have[&room];
                state.have.insert(room, from + events);
                let timeline: Vec<Value> = (from..from + events)
                    .map(|index| account.event(room, index))
                    .collect();
                rooms.insert(
                    account.room_id(room),
                    json!({
                        "timeline": timeline,
                        "limited": false,
                        "num_live": events,
                        "joined_count": account.members_of(room),
                        "notification_count": 0,
                        "highlight_count": 0,
                        "bump_stamp": 1 + from + events,
                    }),
                );
            }
        }
        state.idle = rooms.is_empty() && state.waiting.is_empty();
        if rooms.is_empty() && !at_once {
            return None;
        }
        state.pos += 1;
        let direct: BTreeMap<String, Vec<String>> = (0..account.rooms)
            .filter(|room| first && is_direct(*room))
            .fold(BTreeMap::new(), |mut direct, room| {
                direct
                    .entry(account.user(room, 1))
                    .or_insert_with(Vec::new)
                    .push(account.room_id(room));
                direct
            });
        let account_data = if first {
            json!({ "global": [
                { "type": "m.direct", "content": direct },
                { "type": "m.push_rules", "content": { "global": {} } },
            ] })
        } else {
            json!({})
        };
        Some(json!({
            "pos": state.pos.to_string(),
            "lists": { "all_rooms": { "count": all } },
            "rooms": rooms,
            "extensions": { "account_data": account_data },
        }))
    }
}

/// A request's path without the names in it.
fn shape(path: &str) -> String {
    path.split('/')
        .map(|part| {
            if part.contains(['!', '$', '@', ':', '%']) {
                "_"
            } else {
                part
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}
