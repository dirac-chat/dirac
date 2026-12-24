//! Several messages that come between two answers of the sync, in rooms that
//! are not open: each is counted and told as one that comes alone, and nothing
//! more is asked of the homeserver.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering::SeqCst},
    },
    time::{Duration, Instant},
};

use super::{
    Backend, Empty, Focus, SendParams, Ui, Value, data_dir, json, live, live_timeline,
    login_patiently, p, start, tokio,
};
use crate::support::{Hold, Proxy, Verdict};

/// A pair for each test. Both join a direct chat, and with one account the
/// list of direct chats written by one could lose what the other wrote.
const BURST_ACCOUNTS: std::ops::Range<usize> = 101..105;
/// How long a slow homeserver takes to hear of each sync.
const SLOW: Duration = Duration::from_secs(2);
/// The message of a burst that mentions the user.
const MENTION: usize = 3;

struct Room {
    name: &'static str,
    id: String,
    /// The friend's timeline of it.
    timeline: u32,
}

struct Lab {
    backends: [Backend; 2],
    ui: Ui,
    friend: Ui,
    me: String,
    them: String,
    list: u32,
    told: u32,
    /// Two people, a group, an encrypted group, and a muted room.
    rooms: Vec<Room>,
    proxy: Proxy,
    hold: Arc<Hold>,
    slow: Arc<AtomicBool>,
}

async fn lab(name: &str, pair: usize) -> Option<Lab> {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return None;
    };
    assert!(
        accounts.len() >= BURST_ACCOUNTS.end,
        "these tests need accounts {BURST_ACCOUNTS:?}"
    );
    let ours = &accounts[BURST_ACCOUNTS.start + 2 * pair..][..2];
    let (hold, slow) = (Hold::new("a sync"), Arc::new(AtomicBool::new(false)));
    let proxy = Proxy::start(&homeserver, {
        let (hold, slow) = (hold.clone(), slow.clone());
        move |request| {
            if !request.path.ends_with("/sync") || request.body["conn_id"] != "room-list" {
                return Verdict::Forward;
            }
            match slow.load(SeqCst) {
                true => Verdict::Hold(SLOW),
                false => hold.request(),
            }
        }
    })
    .await;
    let backend = start(&data_dir(&format!("{name}-me"))).await;
    let mut ui = Ui::connect(&backend);
    let me = login_patiently(&mut ui, &proxy.url, &ours[0]).await;
    let theirs = start(&data_dir(&format!("{name}-friend"))).await;
    let mut friend = Ui::connect(&theirs);
    let them = login_patiently(&mut friend, &homeserver, &ours[1]).await;
    // Of someone whose device is not signed yet, a notification does not say
    // what they wrote.
    let session = friend
        .subscribe::<p::SessionStream>(Some(&them), Empty {})
        .await;
    friend
        .wait(session, "the friend's device to be signed", |r| {
            (r.value["verified"] == true).then_some(())
        })
        .await;
    let list = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let told = ui
        .subscribe::<p::Notifications>(
            Some(&me),
            p::notifications::NotificationsParams { acknowledges: None },
        )
        .await;
    let _shown = ui.window_in_use(&me).await;

    let mut rooms = Vec::new();
    for name in ["Direct", "Group", "Sealed", "Muted"] {
        let people = [me.as_str(), them.as_str()];
        rooms.push(come(&mut ui, &mut friend, people, list, name).await);
    }
    // Muted as the app mutes: on the homeserver and in the device's rules.
    let muted = rooms[3].id.clone();
    let mute = p::notifications::MuteRoomParams {
        room_id: muted.clone(),
        muted: true,
    };
    ui.request::<p::NotificationsMuteRoom>(Some(&me), mute)
        .await;
    let mut rules = p::notifications::UnreadRules::default();
    rules.rooms.push(p::notifications::RoomUnreadRule {
        room_id: muted,
        level: None,
        special: None,
        suppress_at_room: false,
        muted: true,
    });
    ui.request::<p::NotificationsSetRules>(Some(&me), rules)
        .await;
    let mut lab = Lab {
        backends: [backend, theirs],
        ui,
        friend,
        me,
        them,
        list,
        told,
        rooms,
        proxy,
        hold,
        slow,
    };
    // One message each, so that the friend's keys are there, and read.
    for room in 0..lab.rooms.len() {
        lab.say(room, "before", false).await;
    }
    lab.ui.pump_for(Duration::from_secs(5)).await;
    for room in 0..lab.rooms.len() {
        let params = super::MarkRoomReadParams {
            room_id: lab.rooms[room].id.clone(),
            private: false,
            main_only: false,
            keep_marked_unread: false,
        };
        lab.ui
            .request::<p::RoomMarkRead>(Some(&lab.me), params)
            .await;
    }
    lab.ui.pump_for(Duration::from_secs(5)).await;
    Some(lab)
}

/// The friend invites the user to a new room, and they join.
async fn come(
    ui: &mut Ui,
    friend: &mut Ui,
    [me, them]: [&str; 2],
    list: u32,
    name: &'static str,
) -> Room {
    let mut request = json!({
        "name": format!("Harbor {name}"), "preset": "private_chat", "invite": [me],
        "is_direct": name == "Direct",
    });
    if name == "Sealed" {
        request["initial_state"] = json!([{
            "type": "m.room.encryption", "state_key": "",
            "content": { "algorithm": "m.megolm.v1.aes-sha2" },
        }]);
    }
    let create = super::CreateRoomParams { request };
    let id = friend
        .request::<p::RoomCreate>(Some(them), create)
        .await
        .room_id;
    // Nothing is done in a room before the sync has brought it.
    let theirs = friend.subscribe::<p::Rooms>(Some(them), Empty {}).await;
    friend
        .wait(theirs, "the room the friend made", |r| {
            r.keyed.get(&id).map(|_| ())
        })
        .await;
    friend.unsubscribe(theirs);
    ui.wait(list, "the invitation", |r| r.keyed.get(&id).map(|_| ()))
        .await;
    let join = super::JoinParams {
        id_or_alias: id.clone(),
        via: Vec::new(),
    };
    ui.request::<p::RoomJoin>(Some(me), join).await;
    ui.wait(list, "the room", |r| {
        let room = r.keyed.get(&id)?;
        (room["membership"] == "joined" && room["isDirect"] == (name == "Direct")).then_some(())
    })
    .await;
    let timeline = friend
        .subscribe::<p::Timeline>(Some(them), live_timeline(&id))
        .await;
    Room { name, id, timeline }
}

impl Lab {
    /// The friend writes in the room; back once the homeserver has it.
    async fn say(&mut self, room: usize, body: &str, mention: bool) {
        let Room { id, timeline, .. } = &self.rooms[room];
        let mut content = json!({ "msgtype": "m.text", "body": body });
        if mention {
            content["m.mentions"] = json!({ "user_ids": [self.me] });
        }
        let send = SendParams {
            room_id: id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            content,
            event_type: None,
            reply_to: None,
            txn_id: None,
        };
        self.friend
            .request::<p::TimelineSend>(Some(&self.them), send)
            .await;
        self.friend
            .wait(*timeline, "the message to be sent", |r| {
                super::messages(&r.list)
                    .iter()
                    .any(|(item, text)| *text == body && item["eventId"].is_string())
                    .then_some(())
            })
            .await;
    }

    /// The friend reacts to a message of theirs; back once the homeserver has
    /// it.
    async fn react(&mut self, room: usize, body: &str) {
        let Room { id, timeline, .. } = &self.rooms[room];
        let mine = super::messages(&self.friend.replica(*timeline).list);
        let (item, _) = mine.iter().find(|(_, text)| *text == body).unwrap();
        let react = p::timeline::ReactParams {
            room_id: id.clone(),
            focus: Focus::Live,
            show_hidden: false,
            item_id: item["id"].as_str().unwrap().to_owned(),
            key: "👍".to_owned(),
            shortcode: None,
            join: None,
        };
        self.friend
            .request::<p::TimelineReact>(Some(&self.them), react)
            .await;
        self.friend
            .wait(*timeline, "the reaction to be sent", |r| {
                super::messages(&r.list)
                    .iter()
                    .any(|(item, _)| item["reactions"][0]["senders"][0]["pending"] == false)
                    .then_some(())
            })
            .await;
    }

    fn unread(&self, room: usize) -> Value {
        self.ui.replica(self.list).keyed[&self.rooms[room].id]["unread"].clone()
    }

    /// What was told of the room, from the `from`th notification on.
    fn told(&self, room: usize, from: usize) -> Vec<String> {
        self.ui.replica(self.told).values[from..]
            .iter()
            .filter(|told| told["roomId"] == self.rooms[room].id.as_str())
            .map(|told| {
                told["content"]["body"]
                    .as_str()
                    .unwrap_or("sealed")
                    .to_owned()
            })
            .collect()
    }

    /// `sent` messages of a burst, one of them the mention, are counted and
    /// told by the room's rules within `patience`, and stay so.
    async fn counted_and_told(
        &mut self,
        room: usize,
        sent: usize,
        from: usize,
        patience: Duration,
    ) {
        let name = self.rooms[room].name;
        let bodies: Vec<_> = (1..=sent).map(|n| format!("{name} {n}")).collect();
        let (messages, mentions, told) = match name {
            "Direct" => (sent, sent, bodies),
            "Muted" => (sent, 0, Vec::new()),
            _ => (sent, 1, vec![bodies[MENTION - 1].clone()]),
        };
        let since = Instant::now();
        let mut right = None;
        while right.is_none_or(|at: Instant| at.elapsed() < Duration::from_secs(3)) {
            self.ui.pump(Duration::from_millis(50)).await;
            let unread = self.unread(room);
            let heard = self.told(room, from);
            let so = unread["messages"] == messages
                && unread["mentions"] == mentions
                && unread["dot"] == (name != "Muted")
                && heard == told;
            right = right.filter(|_| so).or(so.then(Instant::now));
            assert!(
                so || since.elapsed() < patience,
                "{name}: {messages} and {mentions} wanted, {unread}, told {heard:?}, {:#?}",
                &self.ui.replica(self.told).values[from..]
            );
        }
        let took = right.unwrap() - since;
        eprintln!("BURST {name}: {sent} counted and told after {took:?}");
    }

    /// The requests since `at` that are not part of keeping in touch.
    fn asked(&self, at: Instant) -> Vec<String> {
        let lines = self.proxy.lines("").into_iter();
        lines
            .filter(|(then, _)| *then >= at)
            .map(|(_, line)| line)
            .filter(|line| {
                ["/notifications", "/messages", "/members", "/context/"]
                    .iter()
                    .any(|part| line.contains(part))
            })
            .collect()
    }

    async fn close(self) {
        drop((self.ui, self.friend));
        for backend in self.backends {
            backend.shutdown().await;
        }
    }
}

/// The messages come while one answer of the sync is on its way.
#[tokio::test(flavor = "multi_thread")]
async fn messages_that_come_in_one_sync_are_all_counted_and_told() {
    let Some(mut lab) = lab("burst", 0).await else {
        return;
    };
    for room in 0..lab.rooms.len() {
        let name = lab.rooms[room].name;
        let from = lab.ui.replica(lab.told).values.len();
        let at = Instant::now();
        lab.hold.arm();
        lab.say(room, &format!("{name} 1"), false).await;
        lab.hold.caught().await;
        for n in 2..=8 {
            lab.say(room, &format!("{name} {n}"), n == MENTION).await;
        }
        // It comes last, and is no message.
        lab.react(room, &format!("{name} 8")).await;
        lab.hold.release();
        lab.counted_and_told(room, 8, from, Duration::from_secs(15))
            .await;
        assert_eq!(lab.asked(at), Vec::<String>::new(), "{name}");
    }

    // In a room that has just come, before any message was read there. A
    // message elsewhere has the sync that is held asked.
    let people = [lab.me.as_str(), lab.them.as_str()];
    let new = come(&mut lab.ui, &mut lab.friend, people, lab.list, "Direct").await;
    lab.rooms.push(new);
    let new = lab.rooms.len() - 1;
    let from = lab.ui.replica(lab.told).values.len();
    lab.hold.arm();
    lab.say(3, "elsewhere", false).await;
    lab.hold.caught().await;
    for n in 1..=2 {
        lab.say(new, &format!("Direct {n}"), false).await;
    }
    lab.hold.release();
    lab.counted_and_told(new, 2, from, Duration::from_secs(15))
        .await;
    lab.close().await;
}

/// The homeserver is slow, and the friend writes in every room in turn.
#[tokio::test(flavor = "multi_thread")]
async fn messages_that_come_with_a_slow_homeserver_are_all_counted_and_told() {
    let Some(mut lab) = lab("burst-slow", 1).await else {
        return;
    };
    lab.slow.store(true, SeqCst);
    let from = lab.ui.replica(lab.told).values.len();
    let at = Instant::now();
    for n in 1..=9 {
        for room in 0..lab.rooms.len() {
            let body = format!("{} {n}", lab.rooms[room].name);
            lab.say(room, &body, n == MENTION).await;
        }
    }
    for room in 0..lab.rooms.len() {
        lab.counted_and_told(room, 9, from, Duration::from_secs(30))
            .await;
    }
    assert_eq!(lab.asked(at), Vec::<String>::new());
    lab.close().await;
}
