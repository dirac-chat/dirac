//! An account with stored messages in more rooms than stay loaded, started
//! again: whatever happens then in a room that is not loaded is counted.

use std::time::{Duration, Instant};

use super::{
    Empty, OtherClient, Ui, Value, data_dir, json, json_of, live, login_patiently, p, start, tokio,
};

/// More rooms than the SDK keeps loaded in the apps (32).
const ROOMS: usize = 45;
/// How long the rooms may take to be counted after a start, and to show what
/// happened in all of them.
const PATIENCE: Duration = Duration::from_secs(90);

/// What happens in a room after the start.
#[derive(Clone, Copy, Debug, PartialEq)]
enum News {
    Message,
    Edit,
    Deletion,
    ReadElsewhere,
    ThreadReply,
}

const NEWS: [News; 5] = [
    News::Message,
    News::Edit,
    News::Deletion,
    News::ReadElsewhere,
    News::ThreadReply,
];

struct Room {
    id: String,
    /// Its only message.
    first: String,
    news: News,
}

async fn call(who: &OtherClient, method: &str, path: &str, body: Value) -> Value {
    json_of(
        who.http
            .request(
                method.parse().expect("a method"),
                format!("{}/_matrix/client/v3{path}", who.homeserver),
            )
            .bearer_auth(&who.token)
            .header("Content-Type", "application/json")
            .body(body.to_string())
            .send()
            .await
            .expect("an answer"),
    )
    .await
}

async fn send(who: &OtherClient, room_id: &str, txn: &str, content: Value) -> String {
    let path = format!("/rooms/{}/send/m.room.message/{txn}", encoded(room_id));
    call(who, "PUT", &path, content).await["event_id"]
        .as_str()
        .expect("an event ID")
        .to_owned()
}

async fn read(who: &OtherClient, room_id: &str, event_id: &str) {
    let (room_id, event_id) = (encoded(room_id), encoded(event_id));
    let path = format!("/rooms/{room_id}/receipt/m.read/{event_id}");
    call(who, "POST", &path, json!({})).await;
}

fn encoded(id: &str) -> String {
    id.replace('!', "%21")
        .replace(':', "%3A")
        .replace('$', "%24")
}

/// The unread state each room shows, once `done` holds for all of them.
async fn once(
    ui: &mut Ui,
    list: u32,
    rooms: &[Room],
    what: &str,
    done: impl Fn(&Room, &Value) -> bool,
) -> Vec<Value> {
    let from = Instant::now();
    loop {
        let shown: Vec<Value> = rooms
            .iter()
            .map(|room| {
                let shown = ui.replica(list).keyed.get(&room.id);
                shown.map_or(Value::Null, |room| room["unread"].clone())
            })
            .collect();
        let missing: Vec<String> = rooms
            .iter()
            .zip(&shown)
            .enumerate()
            .filter(|(_, (room, unread))| !done(room, unread))
            .map(|(n, (room, unread))| format!("{n} {:?}: {unread}", room.news))
            .collect();
        if missing.is_empty() {
            eprintln!("MANY ROOMS {what} after {:?}", from.elapsed());
            return shown;
        }
        assert!(
            from.elapsed() < PATIENCE,
            "{what}: {} rooms do not show it:\n{}",
            missing.len(),
            missing.join("\n")
        );
        ui.pump(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_happens_in_a_room_that_is_not_loaded_is_counted() {
    let Some((homeserver, accounts)) = live() else {
        eprintln!("skipped: no test homeserver configured");
        return;
    };
    assert!(accounts.len() >= 11, "this test needs eleven accounts");
    let friend = OtherClient::login(&homeserver, &accounts[8]).await;
    let elsewhere = OtherClient::login(&homeserver, &accounts[10]).await;
    let run = std::process::id();

    let mut rooms = Vec::new();
    for n in 0..ROOMS {
        let request = json!({ "name": format!("Harbor pilot {n}"), "preset": "public_chat" });
        let created = call(&friend, "POST", "/createRoom", request).await;
        let id = created["room_id"].as_str().expect("a room").to_owned();
        elsewhere.join(&id).await;
        let content = json!({ "msgtype": "m.text", "body": "High water at noon" });
        let first = send(&friend, &id, &format!("many-{run}-{n}-first"), content).await;
        let news = NEWS[n % NEWS.len()];
        rooms.push(Room { id, first, news });
    }

    let dir = data_dir("many-rooms");
    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let me = login_patiently(&mut ui, &homeserver, &accounts[10]).await;
    let list = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let counted = |_: &Room, unread: &Value| unread["messages"] == 1 && settled(unread);
    once(&mut ui, list, &rooms, "one unread in each", counted).await;
    drop(ui);
    backend.shutdown().await;

    let backend = start(&dir).await;
    let mut ui = Ui::connect(&backend);
    let list = ui.subscribe::<p::Rooms>(Some(&me), Empty {}).await;
    let before = once(&mut ui, list, &rooms, "the same after a start", counted).await;

    for (n, room) in rooms.iter().enumerate() {
        let txn = format!("many-{run}-{n}-news");
        match room.news {
            News::Message => {
                let content = json!({ "msgtype": "m.text", "body": "The pilot is aboard" });
                send(&friend, &room.id, &txn, content).await;
            }
            News::Edit => {
                let new = json!({ "msgtype": "m.text", "body": "High water at one" });
                let content = json!({
                    "msgtype": "m.text", "body": "* High water at one", "m.new_content": new,
                    "m.relates_to": { "rel_type": "m.replace", "event_id": room.first },
                });
                send(&friend, &room.id, &txn, content).await;
            }
            News::Deletion => {
                let (room_id, first) = (encoded(&room.id), encoded(&room.first));
                let path = format!("/rooms/{room_id}/redact/{first}/{txn}");
                call(&friend, "PUT", &path, json!({})).await;
            }
            News::ReadElsewhere => read(&elsewhere, &room.id, &room.first).await,
            News::ThreadReply => {
                let content = json!({
                    "msgtype": "m.text", "body": "Which berth?",
                    "m.relates_to": { "rel_type": "m.thread", "event_id": room.first },
                });
                send(&friend, &room.id, &txn, content).await;
            }
        }
    }
    let listed: std::collections::HashMap<&str, &Value> = rooms
        .iter()
        .zip(&before)
        .map(|(room, unread)| (room.id.as_str(), &unread["listed"]))
        .collect();
    let shows = |room: &Room, unread: &Value| {
        let (messages, relisted) = (&unread["messages"], unread["listed"] != *listed[&*room.id]);
        settled(unread)
            && match room.news {
                News::Message | News::ThreadReply => *messages == 2,
                News::Edit => *messages == 1 && relisted,
                // Continuwuity goes on counting a deleted message, and what it
                // counts shows where the room's older messages are not held.
                News::Deletion => {
                    relisted && (*messages == 0 || *messages == unread["server"]["notifications"])
                }
                News::ReadElsewhere => *messages == 0,
            }
    };
    once(&mut ui, list, &rooms, "what happened in each", shows).await;
    // And it stays so: nothing counted later takes it back.
    ui.pump_for(Duration::from_secs(3)).await;
    once(&mut ui, list, &rooms, "the same a while later", shows).await;

    drop(ui);
    backend.shutdown().await;
    let _ = std::fs::remove_dir_all(&dir);
    // The accounts are shared: the next test finds none of these rooms.
    for room in &rooms {
        let path = format!("/rooms/{}/leave", encoded(&room.id));
        call(&elsewhere, "POST", &path, json!({})).await;
        call(&friend, "POST", &path, json!({})).await;
    }
}

fn settled(unread: &Value) -> bool {
    unread["provisional"] != true
}
