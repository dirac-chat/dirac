//! Catching up an account whose oldest alerts the device's push queue
//! collapsed into one (`Backend::catch_up_within`): what is still unread in
//! those rooms is announced by this device's rules, each message as a push
//! of its own would be. Nothing the user would have been shown is lost, and
//! what was read meanwhile is not shown.

use std::sync::Arc;

use dirac_protocol::{BackendError, ErrorCode, RawRequestParams};
use matrix_sdk::ruma::{OwnedEventId, OwnedRoomId, time::Instant};

use super::{Active, walks::Walk};
use crate::push::{
    BRIEF_SYNC_BUDGET, BriefSync, CATCH_UP_PER_ROOM, CatchUpRooms, Push, PushOutcome,
};

/// Events a catch-up reads of a room per request, and requests at most.
const MESSAGE_PAGE: u32 = 50;
const MESSAGE_PAGES: usize = 4;

/// Messages a room's notification shows at most (`KEEP_MESSAGES` in
/// `DiracNotifications.kt`): further ones could only push these out of it.
const SHOWN_PER_ROOM: usize = 6;

/// Rooms a catch-up of every room looks at at most.
const EVERY_ROOM_LIMIT: usize = 50;

/// Notifications a catch-up of every room reads of the homeserver's record
/// per request, and requests at most.
const RECORD_PAGE: usize = 100;
const RECORD_PAGES: usize = 10;

/// A room something may be owed in.
#[derive(Debug, PartialEq)]
struct Owing {
    room_id: OwnedRoomId,
    /// The messages it is, newest first, where the homeserver's record says
    /// which; otherwise the room's newest ones are asked for.
    events: Option<Vec<OwnedEventId>>,
}

impl Active {
    /// Announces what is still unread in `rooms`, by `deadline`: `Notified`
    /// when something was shown, `Nothing` when nothing was owed, `Failed`
    /// (to be handed over again) when the homeserver could not be asked or
    /// a message not judged in time. A retry is quick for what was already
    /// shown or found read.
    pub(crate) async fn catch_up(
        self: &Arc<Self>,
        tag: &str,
        rooms: &CatchUpRooms,
        deadline: Instant,
    ) -> PushOutcome {
        let mut failed = None;
        let rooms: Vec<Owing> = match rooms {
            CatchUpRooms::Named(named) => named
                .iter()
                .filter(|(_, count)| *count > 0)
                .filter_map(|(room, _)| OwnedRoomId::try_from(room.as_str()).ok())
                .map(|room_id| Owing {
                    room_id,
                    events: None,
                })
                .collect(),
            CatchUpRooms::Every => {
                // What is found all the same is told, and the rest is owed.
                failed = self.count_anew(deadline).await.err();
                match self.rooms_with_unread().await {
                    Ok(rooms) => rooms,
                    Err(error) => return PushOutcome::Failed(error),
                }
            }
        };
        let mut shown = false;
        // A room that cannot be read keeps back no other, unless nothing
        // answers.
        for room in rooms {
            match self.catch_up_room(tag, room, deadline).await {
                Ok(told) => shown |= told,
                Err(error) => {
                    let silent = matches!(error.code, ErrorCode::Network | ErrorCode::Timeout);
                    failed = Some(error);
                    if silent {
                        break;
                    }
                }
            }
        }
        match failed {
            Some(error) => PushOutcome::Failed(error),
            None if shown => PushOutcome::Notified,
            None => PushOutcome::Nothing,
        }
    }

    /// Announces what is still unread in the room, newest first, until its
    /// notification shows no more: a notifier puts each in its place, and
    /// sounds for the first alone. Whether anything was.
    async fn catch_up_room(
        self: &Arc<Self>,
        tag: &str,
        Owing { room_id, events }: Owing,
        deadline: Instant,
    ) -> Result<bool, BackendError> {
        let events = match events {
            Some(events) => events,
            None => self.catch_up_alerts(&room_id).await?,
        };
        let mut shown = false;
        let mut there = 0;
        self.pushes.load_posted().await;
        for event_id in events {
            if there == SHOWN_PER_ROOM {
                break;
            }
            // Told by an earlier run of the process: asked for again, a long
            // catch-up that Android stops each time would never end.
            let told_here = self.told.lock().unwrap().was_told(&event_id);
            if !told_here && self.pushes.lists(&event_id) {
                there += 1;
                continue;
            }
            // Older than anything the sync will bring: not waited for.
            self.told.lock().unwrap().silent.insert(event_id.clone());
            let push = Push {
                tag: tag.to_owned(),
                room_id: Some(room_id.to_string()),
                event_id: Some(event_id.to_string()),
                unread: None,
                high_priority: false,
            };
            match self.handle_push(&push, deadline).await {
                PushOutcome::Failed(error) => return Err(error),
                PushOutcome::Notified => {
                    shown = true;
                    there += 1;
                }
                // Told before this: by its own push, or an earlier try.
                _ if self.pushes.lists(&event_id) => there += 1,
                _ => {}
            }
        }
        Ok(shown)
    }

    /// The room's alerts to judge, newest first: its newest messages from
    /// others, more than its conversation shows. How many alerts collapsed
    /// does not narrow it: which messages notify is for this device's rules to
    /// say (a mentions-only room can have newer messages that do not), and
    /// whether each is unread is for the push path, as for a push of its own.
    async fn catch_up_alerts(
        &self,
        room_id: &OwnedRoomId,
    ) -> Result<Vec<OwnedEventId>, BackendError> {
        let count = CATCH_UP_PER_ROOM as usize;
        let own = self.user_id.as_str();
        // Page back until `count` messages from others are found: what comes
        // between them (reactions, deletions, state, the account's own
        // messages) does not count, so it cannot hide one.
        let mut found: Vec<OwnedEventId> = Vec::new();
        let mut from: Option<String> = None;
        let mut walk = Walk::of_history(&self.user_id, room_id).await;
        for _ in 0..MESSAGE_PAGES {
            let mut query = vec![
                ("dir".to_owned(), "b".to_owned()),
                ("limit".to_owned(), MESSAGE_PAGE.to_string()),
            ];
            if let Some(from) = &from {
                query.push(("from".to_owned(), from.clone()));
            }
            let response = match self
                .raw_request(RawRequestParams {
                    method: "GET".to_owned(),
                    path: format!(
                        "/_matrix/client/v3/rooms/{}/messages",
                        encoded(room_id.as_str())
                    ),
                    query: Some(query),
                    body: None,
                })
                .await
            {
                Ok(response) => response,
                // Not a room of the account (any more): nothing of it is owed.
                Err(error)
                    if error
                        .matrix
                        .as_ref()
                        .is_some_and(|m| matches!(m.status, 403 | 404)) =>
                {
                    break;
                }
                Err(error) => return Err(error),
            };
            walk.answered();
            let chunk = response["chunk"].as_array().cloned().unwrap_or_default();
            found.extend(
                chunk
                    .iter()
                    .filter(|event| {
                        event.get("state_key").is_none()
                            && event["sender"].as_str().is_some_and(|sender| sender != own)
                            && !matches!(
                                event["type"].as_str(),
                                Some("m.reaction" | "m.room.redaction") | None
                            )
                    })
                    .filter_map(|event| OwnedEventId::try_from(event["event_id"].as_str()?).ok()),
            );
            // An empty page with a further token is not the end of the room.
            let next = response["end"].as_str().map(ToOwned::to_owned);
            if found.len() >= count || next.is_none() || next == from {
                break;
            }
            from = next;
        }
        walk.finish();
        found.truncate(count);
        Ok(found)
    }

    /// The rooms with something unread, those of the latest first: what the
    /// homeserver's record of notifications lists unread, which is what it
    /// pushed, and then those this device counts unread. Continuwuity keeps
    /// no such record, and Synapse most of it for a day.
    async fn rooms_with_unread(&self) -> Result<Vec<Owing>, BackendError> {
        let mut rooms: Vec<Owing> = Vec::new();
        let mut from: Option<String> = None;
        for _ in 0..RECORD_PAGES {
            let mut query = vec![("limit".to_owned(), RECORD_PAGE.to_string())];
            if let Some(from) = &from {
                query.push(("from".to_owned(), from.clone()));
            }
            let response = match self
                .raw_request(RawRequestParams {
                    method: "GET".to_owned(),
                    path: "/_matrix/client/v3/notifications".to_owned(),
                    query: Some(query),
                    body: None,
                })
                .await
            {
                Ok(response) => response,
                // Some homeservers keep no such record.
                Err(error)
                    if error.matrix.as_ref().is_some_and(|m| {
                        m.errcode == "M_UNRECOGNIZED"
                            || (m.status == 404 && m.errcode == "M_NOT_FOUND")
                    }) =>
                {
                    break;
                }
                Err(error) => return Err(error),
            };
            let page = response["notifications"].as_array();
            for item in page.into_iter().flatten() {
                if item["read"].as_bool() != Some(true) {
                    self.owe(&mut rooms, item);
                }
            }
            // A busy room can fill page after page: the others are behind it.
            // Synapse names a next page also after the last one.
            let next = response["next_token"].as_str().map(ToOwned::to_owned);
            let last = next.is_none() || next == from || page.is_none_or(Vec::is_empty);
            if last || rooms.len() >= EVERY_ROOM_LIMIT {
                break;
            }
            from = next;
        }
        for room in self.client.joined_rooms() {
            if room.num_unread_notifications() > 0
                && !rooms.iter().any(|r| r.room_id == room.room_id())
            {
                rooms.push(Owing {
                    room_id: room.room_id().to_owned(),
                    events: None,
                });
            }
        }
        rooms.truncate(EVERY_ROOM_LIMIT);
        Ok(rooms)
    }

    /// Has the account sync for a moment, so that its rooms' counts are of
    /// now and not of when the app was last open. The host asks for no other
    /// after the catch-up then ([`BriefSync::Recent`]).
    async fn count_anew(self: &Arc<Self>, deadline: Instant) -> Result<(), BackendError> {
        match self
            .sync_briefly(deadline.min(Instant::now() + BRIEF_SYNC_BUDGET))
            .await
        {
            // Without a position only the app's next opening counts anew.
            BriefSync::Completed
            | BriefSync::Recent
            | BriefSync::InFront
            | BriefSync::NoPosition
            | BriefSync::UnknownAccount => Ok(()),
            BriefSync::Cut | BriefSync::Failed | BriefSync::OutOfTime => Err(BackendError::new(
                ErrorCode::Network,
                "the account did not sync to say what is unread",
            )),
        }
    }

    /// Adds an unread notification of the homeserver's record to `rooms`.
    fn owe(&self, rooms: &mut Vec<Owing>, item: &serde_json::Value) {
        let room_id = item["room_id"].as_str().map(OwnedRoomId::try_from);
        let event_id = item["event"]["event_id"]
            .as_str()
            .map(OwnedEventId::try_from);
        let (Some(Ok(room_id)), Some(Ok(event_id))) = (room_id, event_id) else {
            return;
        };
        if let Some(room) = rooms.iter_mut().find(|r| r.room_id == room_id) {
            if let Some(events) = &mut room.events
                && events.len() < CATCH_UP_PER_ROOM as usize
            {
                events.push(event_id);
            }
        } else if rooms.len() < EVERY_ROOM_LIMIT {
            // The record keeps what was unread in a room when it was left.
            // One left as far as this device knows is asked for its messages,
            // which says whether the account is in it.
            let left = self.client.get_room(&room_id).is_some_and(|room| {
                use matrix_sdk::RoomState;
                matches!(room.state(), RoomState::Left | RoomState::Banned)
            });
            rooms.push(Owing {
                room_id,
                events: (!left).then(|| vec![event_id]),
            });
        }
    }
}

/// A room ID as one segment of a path.
fn encoded(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~!:".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use serde_json::json;

    use super::*;

    /// Pushes the platform dropped, without saying whose: the host learns of
    /// every account that keeps a pusher, without a request, and catches each
    /// up by itself; one whose homeserver fails is all that is asked again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn each_account_with_a_pusher_is_named_and_caught_up_by_itself() {
        use std::sync::{
            Mutex,
            atomic::{AtomicBool, Ordering},
        };

        let down = Arc::new(AtomicBool::new(true));
        let dir = |name: &str| {
            let name = format!("dirac-dropped-{name}-{}", crate::util::random_id());
            std::env::temp_dir().join(name)
        };
        let process = dir("process");
        let host = Arc::new(crate::host::native::DirHost::new(&process, "Dirac test"));
        let backend = crate::Backend::start(host).await.unwrap();
        let mut dirs = vec![process];
        let asked: Arc<Mutex<Vec<&str>>> = Default::default();
        // The first one's homeserver fails; the third never had a pusher.
        for slot in ["first", "second", "third"] {
            let (failing, note) = (down.clone(), asked.clone());
            let (account, active, dir, _log) =
                crate::account::auth::tests::signed_in(move |received| {
                    if !received.path.ends_with("/v3/notifications") {
                        return None;
                    }
                    note.lock().unwrap().push(slot);
                    Some(if slot == "first" && failing.load(Ordering::SeqCst) {
                        (500, json!({ "errcode": "M_UNKNOWN", "error": "no" }))
                    } else {
                        (200, json!({ "notifications": [] }))
                    })
                })
                .await;
            dirs.push(dir);
            if slot != "third" {
                let record = json!({ "signIn": active.sign_in, "tag": slot }).to_string();
                let key = super::super::pushers::record_key(slot);
                backend.inner.host.save(&key, &record).await.unwrap();
            }
            let mut accounts = backend.inner.accounts.lock().unwrap();
            accounts.insert(slot.to_owned(), account);
        }

        let mut tags = backend.push_tags().await.unwrap();
        tags.sort();
        assert_eq!(tags, ["first", "second"]);
        assert!(asked.lock().unwrap().is_empty());
        let catch_up = async |tag: &str| {
            asked.lock().unwrap().clear();
            let budget = Duration::from_secs(20);
            let outcome = backend
                .catch_up_within(tag.to_owned(), CatchUpRooms::Every, budget)
                .await;
            let mut asked = asked.lock().unwrap().clone();
            asked.dedup();
            (outcome, asked)
        };
        let (outcome, asked_now) = catch_up("first").await;
        assert!(matches!(outcome, PushOutcome::Failed(_)), "{outcome:?}");
        assert_eq!(asked_now, ["first"]);
        assert_eq!(
            catch_up("second").await,
            (PushOutcome::Nothing, vec!["second"])
        );
        down.store(false, Ordering::SeqCst);
        assert_eq!(
            catch_up("first").await,
            (PushOutcome::Nothing, vec!["first"])
        );
        // No account goes by what stands for all of them.
        assert_eq!(
            catch_up("*").await,
            (PushOutcome::UnknownAccount, Vec::new())
        );

        backend.shutdown().await;
        for dir in dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// The homeserver's record of notifications is read past the page a busy
    /// room fills, up to its end or a number of pages, and says which
    /// messages are unread: nothing else is asked for them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_busy_room_hides_no_other_behind_it() {
        const BUSY: &str = "!busy:example.org";
        const DIRECT: &str = "!direct:example.org";
        let item = |room: &str, id: String, read: bool| {
            json!({
                "room_id": room, "read": read, "ts": 1, "actions": ["notify"],
                "event": {
                    "type": "m.room.message", "event_id": id,
                    "sender": "@ann:example.org", "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": "words" },
                },
            })
        };
        for endless in [false, true] {
            let (account, active, dir, log) =
                crate::account::auth::tests::signed_in(move |received| {
                    if !received.path.ends_with("/v3/notifications") {
                        return None;
                    }
                    let busy = |from: usize| -> Vec<_> {
                        (from..from + 100)
                            .map(|n| item(BUSY, format!("$busy-{n}"), false))
                            .collect()
                    };
                    let page = |from: &str| received.target.contains(&format!("from={from}"));
                    let (items, next) = if endless {
                        (busy(0), crate::util::random_id())
                    } else if page("third") {
                        (vec![], "fourth".to_owned())
                    } else if page("second") {
                        let mut items = busy(100);
                        items.truncate(20);
                        items.push(item(DIRECT, "$new".to_owned(), false));
                        items.push(item(DIRECT, "$older".to_owned(), false));
                        items.push(item(DIRECT, "$read".to_owned(), true));
                        (items, "third".to_owned())
                    } else {
                        (busy(0), "second".to_owned())
                    };
                    Some((200, json!({ "notifications": items, "next_token": next })))
                })
                .await;
            let rooms = active.rooms_with_unread().await.unwrap();
            let busy = &rooms[0];
            assert_eq!(busy.room_id, BUSY);
            let events = busy.events.as_ref().unwrap();
            assert_eq!(events.len(), CATCH_UP_PER_ROOM as usize);
            assert_eq!(events[0], "$busy-0", "the newest");
            let log = log.lock().unwrap().clone();
            let asked = log.iter().filter(|l| l.contains("/v3/notifications"));
            let asked = asked.count();
            assert!(!log.iter().any(|line| line.contains("/messages")));
            if endless {
                assert_eq!((rooms.len(), asked), (1, RECORD_PAGES));
            } else {
                assert_eq!((rooms.len(), asked), (2, 3));
                assert_eq!(rooms[1].room_id, DIRECT);
                assert_eq!(rooms[1].events.as_ref().unwrap(), &["$new", "$older"]);
            }
            account.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// A room's newest messages are told first, as many as its notification
    /// shows, also over several tries, and runs of the process.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_room_s_newest_messages_are_told_first_and_no_more_than_show() {
        use std::sync::atomic::{AtomicBool, Ordering};

        const ROOM: &str = "!hall:example.org";
        let message = |n: usize| {
            json!({
                "type": "m.room.message", "event_id": format!("$m{n}"), "room_id": ROOM,
                "sender": "@ann:example.org", "origin_server_ts": 1_000 + n,
                "content": { "msgtype": "m.text", "body": "@me", "m.mentions": { "user_ids": ["@me:example.org"] } },
            })
        };
        // One of them cannot be had the first time.
        let failing = Arc::new(AtomicBool::new(true));
        let fails = failing.clone();
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |received| {
            let path = received.path.replace("%24", "$");
            if received.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": ROOM })))
            } else if path.ends_with("/messages") {
                let chunk: Vec<_> = (0..13).rev().map(message).collect();
                Some((200, json!({ "start": "a", "chunk": chunk })))
            } else if path.ends_with("/sync") {
                Some((400, json!({ "errcode": "M_BAD_JSON", "error": "not now" })))
            } else if let Some((_, id)) = path.rsplit_once("$m") {
                let n: usize = id.parse().ok()?;
                if n == 9 && fails.load(Ordering::SeqCst) {
                    return Some((500, json!({ "errcode": "M_UNKNOWN", "error": "no" })));
                }
                Some(if path.contains("/context/") {
                    let around = json!({
                        "event": message(n),
                        "events_before": [], "events_after": [], "state": [],
                    });
                    (200, around)
                } else {
                    (200, message(n))
                })
            } else {
                None
            }
        })
        .await;
        let hall = OwnedRoomId::try_from(ROOM).unwrap();
        active.client.join_room_by_id(&hall).await.unwrap();
        // The run before told the newest.
        let newest = OwnedEventId::try_from("$m12").unwrap();
        active.pushes.note_posted(hall.clone(), newest, None);
        let _notifier = active.pushes.acknowledger();
        let mut feed = active.notifications.subscribe();
        let system = active.clone();
        let told: Arc<std::sync::Mutex<Vec<String>>> = Default::default();
        let heard = told.clone();
        let notifier = tokio::spawn(async move {
            while let Ok(notification) = feed.recv().await {
                heard.lock().unwrap().push(notification.event_id.clone());
                system.pushes.ack(dirac_protocol::notifications::AckParams {
                    event_ids: vec![notification.event_id],
                    ..Default::default()
                });
            }
        });
        let catch_up = async || {
            let active = active.clone();
            let rooms = CatchUpRooms::Named(vec![(ROOM.to_owned(), 1)]);
            let deadline = Instant::now() + Duration::from_secs(20);
            // On a task of its own, as the host hands it over.
            let run = tokio::spawn(async move { active.catch_up("", &rooms, deadline).await });
            run.await.unwrap()
        };
        let outcome = catch_up().await;
        assert!(matches!(outcome, PushOutcome::Failed(_)), "{outcome:?}");
        assert_eq!(*told.lock().unwrap(), ["$m11", "$m10"]);
        failing.store(false, Ordering::SeqCst);
        assert_eq!(catch_up().await, PushOutcome::Notified);
        assert_eq!(catch_up().await, PushOutcome::Nothing);
        assert_eq!(*told.lock().unwrap(), ["$m11", "$m10", "$m9", "$m8", "$m7"]);
        let log = log.lock().unwrap().clone();
        assert!(!log.iter().any(|line| line.contains("m12")), "{log:?}");

        account.shutdown().await;
        notifier.abort();
        drop((account, active));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// An empty page with a further token is read past, and a room the
    /// homeserver fails on holds back no other.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_empty_page_or_a_failing_room_hides_no_message() {
        const HALL: &str = "!hall:example.org";
        const CELLAR: &str = "!cellar:example.org";
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|received| {
            if !received.path.ends_with("/messages") {
                None
            } else if received.path.contains("cellar") {
                Some((500, json!({ "errcode": "M_UNKNOWN", "error": "no" })))
            } else if received.target.contains("from=further") {
                Some((
                    200,
                    json!({ "start": "further", "chunk": [{
                        "type": "m.room.message", "event_id": "$one", "room_id": HALL,
                        "sender": "@ann:example.org", "origin_server_ts": 1,
                        "content": { "msgtype": "m.text", "body": "one" },
                    }] }),
                ))
            } else {
                Some((200, json!({ "start": "a", "end": "further", "chunk": [] })))
            }
        })
        .await;

        let hall = OwnedRoomId::try_from(HALL).unwrap();
        assert_eq!(active.catch_up_alerts(&hall).await.unwrap(), ["$one"]);

        let rooms = CatchUpRooms::Named(vec![(CELLAR.to_owned(), 1), (HALL.to_owned(), 1)]);
        let asked = || {
            let log = log.lock().unwrap();
            log.iter().filter(|line| line.contains("hall")).count()
        };
        let before = asked();
        let deadline = Instant::now() + Duration::from_secs(1);
        let outcome = active.catch_up("", &rooms, deadline).await;
        assert!(matches!(outcome, PushOutcome::Failed(_)), "{outcome:?}");
        assert!(asked() > before, "the second room was not looked at");

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
