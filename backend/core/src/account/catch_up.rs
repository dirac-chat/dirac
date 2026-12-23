//! Catching up an account whose oldest alerts the device's push queue
//! collapsed into one (`Backend::catch_up_within`): what is still unread in
//! those rooms is announced by this device's rules, each message as a push
//! of its own would be. Nothing the user would have been shown is lost, and
//! what was read meanwhile is not shown.

use std::sync::Arc;

use dirac_protocol::{BackendError, ErrorCode, RawRequestParams};
use matrix_sdk::ruma::{OwnedEventId, OwnedRoomId, time::Instant};

use super::{Active, walks::Walk};
use crate::push::{CATCH_UP_PER_ROOM, CatchUpRooms, Push, PushOutcome};

/// Events a catch-up reads of a room per request, and requests at most.
const MESSAGE_PAGE: u32 = 50;
const MESSAGE_PAGES: usize = 4;

/// Rooms a catch-up of every room looks at at most.
const EVERY_ROOM_LIMIT: usize = 50;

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
        let rooms: Vec<OwnedRoomId> = match rooms {
            CatchUpRooms::Named(named) => named
                .iter()
                .filter(|(_, count)| *count > 0)
                .filter_map(|(room, _)| OwnedRoomId::try_from(room.as_str()).ok())
                .collect(),
            CatchUpRooms::Every => match self.rooms_with_unread().await {
                Ok(rooms) => rooms,
                Err(error) => return PushOutcome::Failed(error),
            },
        };
        let mut shown = false;
        // A room that cannot be read keeps back no other, unless nothing
        // answers.
        let mut failed = None;
        for room_id in rooms {
            match self.catch_up_room(tag, &room_id, deadline).await {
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

    /// Announces what is still unread in the room. Whether anything was.
    async fn catch_up_room(
        self: &Arc<Self>,
        tag: &str,
        room_id: &OwnedRoomId,
        deadline: Instant,
    ) -> Result<bool, BackendError> {
        let mut shown = false;
        for event_id in self.catch_up_alerts(room_id).await? {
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
                PushOutcome::Notified => shown = true,
                _ => {}
            }
        }
        Ok(shown)
    }

    /// The room's alerts to judge, oldest first: its newest messages from
    /// others, as many as its conversation shows. How many alerts collapsed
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
        found.reverse();
        Ok(found)
    }

    /// The rooms with something unread: those the homeserver's record of
    /// notifications lists unread, where it keeps one, and those this
    /// device counts unread.
    async fn rooms_with_unread(&self) -> Result<Vec<OwnedRoomId>, BackendError> {
        let mut rooms: Vec<OwnedRoomId> = Vec::new();
        match self
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/notifications".to_owned(),
                query: Some(vec![("limit".to_owned(), "100".to_owned())]),
                body: None,
            })
            .await
        {
            Ok(response) => {
                for item in response["notifications"].as_array().into_iter().flatten() {
                    if item["read"].as_bool() == Some(true) {
                        continue;
                    }
                    if let Some(room) = item["room_id"]
                        .as_str()
                        .and_then(|r| OwnedRoomId::try_from(r).ok())
                        && !rooms.contains(&room)
                    {
                        rooms.push(room);
                    }
                }
            }
            // Some homeservers keep no such record.
            Err(error)
                if error.matrix.as_ref().is_some_and(|m| {
                    m.errcode == "M_UNRECOGNIZED" || (m.status == 404 && m.errcode == "M_NOT_FOUND")
                }) => {}
            Err(error) => return Err(error),
        }
        for room in self.client.joined_rooms() {
            if room.num_unread_notifications() > 0 && !rooms.iter().any(|r| r == room.room_id()) {
                rooms.push(room.room_id().to_owned());
            }
        }
        rooms.truncate(EVERY_ROOM_LIMIT);
        Ok(rooms)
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

    /// Pushes the platform dropped, without saying whose, have every account
    /// that keeps a pusher asked, whatever another comes to; what failed for
    /// one is handed over again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn dropped_pushes_have_every_account_with_a_pusher_caught_up() {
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

        let catch_up = async || {
            asked.lock().unwrap().clear();
            let tag = crate::push::EVERY_ACCOUNT.to_owned();
            let budget = Duration::from_secs(20);
            let outcome = backend
                .catch_up_within(tag, CatchUpRooms::Every, budget)
                .await;
            let mut asked = asked.lock().unwrap().clone();
            asked.sort();
            asked.dedup();
            (outcome, asked)
        };
        let (outcome, asked_now) = catch_up().await;
        assert!(matches!(outcome, PushOutcome::Failed(_)), "{outcome:?}");
        assert_eq!(asked_now, ["first", "second"]);
        down.store(false, Ordering::SeqCst);
        let (outcome, asked_now) = catch_up().await;
        assert_eq!(outcome, PushOutcome::Nothing);
        assert_eq!(asked_now, ["first", "second"]);

        backend.shutdown().await;
        for dir in dirs {
            let _ = std::fs::remove_dir_all(dir);
        }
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
