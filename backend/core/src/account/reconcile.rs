//! Fills in what a homeserver's sync leaves out.
//!
//! First, the SDK's set of joined rooms is kept equal to the homeserver's.
//!
//! Sliding sync tells a client that it left a room by sending the room once
//! more with the leave event. That signal can be lost: some servers never
//! send it (Continuwuity, after a kick or a ban), and Synapse drops it when
//! it resets a sliding sync session that was offline for long. The SDK then
//! lists rooms the account is no longer in, forever. So the backend asks the
//! homeserver after startup and from time to time, comparing with
//! `GET /joined_rooms` and then asking about each room missing from it
//! (`reconcile_joined_rooms`).
//!
//! A room the account is no longer in is recorded as a sync would have: left
//! or banned, with the account's own member event when the homeserver lets it
//! read that. Nothing is sent to the homeserver for it: leaving through the
//! SDK would also leave the room's predecessors, which the account may still
//! be in.
//!
//! The other gap filled here is the account's own membership of each room,
//! which some servers do not send; see `own_membership_task`.

use std::{collections::BTreeSet, sync::Arc, time::Duration};

use matrix_sdk::{
    Room, RoomState, StateChanges,
    reqwest::Method,
    ruma::{
        OwnedRoomId, RoomId, api::client::membership::joined_rooms, events::AnySyncStateEvent,
        serde::Raw,
    },
    sleep::sleep,
};
use matrix_sdk_base::RoomInfoNotableUpdateReasons;
use matrix_sdk_ui::room_list_service::RoomListLoadingState;
use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;

use super::Active;
use crate::error::{Context, Result};

/// How long after the room list loads the first comparison runs. Leaves that
/// the server does signal arrive within the first few sync responses.
const SETTLE: Duration = Duration::from_secs(20);
const INTERVAL: Duration = Duration::from_secs(30 * 60);

/// What the homeserver says of the account's membership of a room.
#[derive(Debug, PartialEq)]
pub(crate) enum Standing {
    /// In it, or nothing says otherwise.
    In,
    /// No longer in it.
    Gone {
        banned: bool,
        /// The account's own member event, when the homeserver let the
        /// account read it.
        event: Option<Value>,
    },
}

/// One segment of a URL path, with everything but unreserved characters
/// percent-encoded.
fn segment(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Reads the answer to `GET /rooms/{id}/state/m.room.member/{own ID}`, asked
/// with `format=event`. A homeserver that keeps to the older spec answers
/// with the content alone.
fn standing_of(answer: &Value, user_id: &str) -> Option<Standing> {
    let full = answer.get("content").is_some() && answer.get("type").is_some();
    let content = if full { &answer["content"] } else { answer };
    let event = (full
        && answer["type"] == "m.room.member"
        && answer["state_key"] == user_id
        && answer.get("event_id").is_some())
    .then(|| answer.clone());
    match content.get("membership")?.as_str()? {
        "join" => Some(Standing::In),
        "leave" => Some(Standing::Gone {
            banned: false,
            event,
        }),
        "ban" => Some(Standing::Gone {
            banned: true,
            event,
        }),
        // Invited or knocking again after being removed: the sync brings
        // that, and nothing is marked here.
        _ => Some(Standing::In),
    }
}

impl Active {
    /// The account's membership of one room as the homeserver has it now,
    /// asked about that room alone. A refusal to answer is confirmed with the
    /// homeserver's list of joined rooms, fetched after the refusal (once
    /// for all the rooms of one comparison: `confirm` keeps it).
    async fn standing(
        &self,
        room_id: &RoomId,
        confirm: &mut Option<BTreeSet<OwnedRoomId>>,
    ) -> Result<Standing> {
        // The cheapest question: one small state event. Synapse lets an
        // account read it after a kick, Tuwunel also after a ban.
        let path = format!(
            "/_matrix/client/v3/rooms/{}/state/m.room.member/{}",
            segment(room_id.as_str()),
            segment(self.user_id.as_str()),
        );
        let query = [("format".to_owned(), "event".to_owned())];
        match self.send_raw(Method::GET, &path, Some(&query), None).await {
            Ok(answer) => {
                if let Some(standing) = standing_of(&answer, self.user_id.as_str()) {
                    return Ok(standing);
                }
                // An answer that names no membership settles nothing.
                return Ok(Standing::In);
            }
            // Refused: Synapse after a ban, Continuwuity after either, as
            // the account is not in the room. Confirmed below.
            Err(error)
                if error
                    .matrix
                    .as_ref()
                    .is_some_and(|m| m.status == 403 || m.status == 404) => {}
            Err(error) => return Err(error),
        }
        let joined = match confirm {
            Some(joined) => joined,
            None => confirm.insert(self.joined_on_server().await?),
        };
        Ok(if joined.contains(room_id) {
            Standing::In
        } else {
            Standing::Gone {
                banned: false,
                event: None,
            }
        })
    }

    async fn joined_on_server(&self) -> Result<BTreeSet<OwnedRoomId>> {
        Ok(self
            .client
            .send(joined_rooms::v3::Request::new())
            .await
            .context("asking the homeserver for the joined rooms")?
            .joined_rooms
            .into_iter()
            .collect())
    }

    /// Records that the account is no longer in a room, as a sync would: the
    /// member event goes in the store, and the room becomes left or banned,
    /// which takes it off the room list and closes it in the UI. Only this
    /// room, only in this device's store: nothing is sent to the homeserver
    /// (leaving through the SDK would also leave the room's predecessors).
    /// A room that is no longer joined here, because the sync or the user
    /// changed it meanwhile, is left as it is. Returns whether it was marked.
    pub(crate) async fn record_gone(
        &self,
        room: &Room,
        banned: bool,
        event: Option<Value>,
    ) -> Result<bool> {
        if room.state() != RoomState::Joined {
            return Ok(false);
        }
        if let Some(event) = event
            && let Ok(raw) = serde_json::value::to_raw_value(&event)
            && let raw = Raw::<AnySyncStateEvent>::from_json(raw)
            && let Ok(parsed) = raw.deserialize()
        {
            let mut changes = StateChanges::default();
            changes.add_state_event(room.room_id(), parsed, raw);
            self.client
                .state_store()
                .save_changes(&changes)
                .await
                .context("storing the member event")?;
        }
        room.update_and_save_room_info(|mut info| {
            if banned {
                info.mark_as_banned();
            } else {
                info.mark_as_left();
            }
            info.mark_state_partially_synced();
            // The account's own member event changed.
            info.mark_members_missing();
            (info, RoomInfoNotableUpdateReasons::MEMBERSHIP)
        })
        .await
        .context("recording the room as left")?;
        tracing::info!(room = %room.room_id(), banned, "the account is no longer in the room");
        Ok(true)
    }

    /// Compares every room the SDK has as joined with the homeserver's list,
    /// and marks those the account is confirmed to be out of. Returns how
    /// many it marked.
    pub(crate) async fn reconcile_joined_rooms(&self) -> Result<usize> {
        // This device's rooms first: a room joined after the homeserver
        // answered would otherwise look stale.
        let local = self.client.joined_rooms();
        let server = self.joined_on_server().await?;
        let mut confirm = None;
        let mut fixed = 0;
        for room in local.iter().filter(|room| !server.contains(room.room_id())) {
            // Each room is confirmed on its own: the list alone can be out of
            // date by the time it is read.
            let result = match self.standing(room.room_id(), &mut confirm).await {
                Ok(Standing::Gone { banned, event }) => self.record_gone(room, banned, event).await,
                Ok(Standing::In) => Ok(false),
                Err(error) => Err(error),
            };
            match result {
                Ok(marked) => fixed += usize::from(marked),
                Err(error) => {
                    tracing::warn!(room = %room.room_id(), %error, "could not mark a stale room as left")
                }
            }
        }
        Ok(fixed)
    }
}

pub(super) async fn reconcile_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }
    sleep(SETTLE).await;
    loop {
        match active.reconcile_joined_rooms().await {
            Ok(0) => {}
            Ok(fixed) => tracing::info!(fixed, "marked stale rooms as left"),
            Err(error) => {
                tracing::debug!(%error, "could not compare joined rooms with the homeserver")
            }
        }
        sleep(INTERVAL).await;
    }
}

impl Active {
    /// Fetches the member list of a room that does not know the account's
    /// own membership.
    async fn ensure_own_membership(&self, room: &Room) {
        if matches!(room.get_member_no_sync(&self.user_id).await, Ok(Some(_))) {
            return;
        }
        room.mark_members_missing();
        if let Err(error) = room.sync_members().await {
            tracing::debug!(room = %room.room_id(), %error, "could not fetch the member list");
        }
    }
}

/// Makes sure every joined room knows the account's own membership.
///
/// The SDK works out what to notify about from the push rules, and those
/// read the account's display name in the room. A homeserver that does not
/// send member state with the sync leaves it unknown, and such a room would
/// never notify. Fetching the member list fills it in, once: it is stored.
pub(super) async fn own_membership_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }

    let mut updates = active.client.subscribe_to_all_room_updates();
    loop {
        // Every room first, and again after falling behind the updates.
        for room in active.client.joined_rooms() {
            active.ensure_own_membership(&room).await;
        }
        loop {
            match updates.recv().await {
                Ok(updates) => {
                    for room_id in updates.joined.keys() {
                        if let Some(room) = active.client.get_room(room_id) {
                            active.ensure_own_membership(&room).await;
                        }
                    }
                }
                Err(RecvError::Lagged(_)) => break,
                Err(RecvError::Closed) => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use matrix_sdk::ruma::room_id;
    use serde_json::json;

    use super::*;
    use crate::account::{auth::tests::signed_in, fake::Received};

    const ROOM: &str = "!hall:example.org";
    const STATE_PATH: &str =
        "/_matrix/client/v3/rooms/%21hall%3Aexample.org/state/m.room.member/%40me%3Aexample.org";

    fn ban_event() -> Value {
        json!({
            "type": "m.room.member",
            "state_key": "@me:example.org",
            "sender": "@boss:example.org",
            "event_id": "$ban",
            "origin_server_ts": 5,
            "room_id": ROOM,
            "content": { "membership": "ban", "reason": "spam" },
        })
    }

    /// An account in the room, on a homeserver that answers the account's
    /// member state with what `state` says and its `n`th list of joined rooms
    /// with what `joined(n)` says, logging the questions it gets.
    async fn in_the_hall(
        state: impl Fn() -> (u16, Value) + Send + Sync + 'static,
        joined: impl Fn(usize) -> Vec<&'static str> + Send + Sync + 'static,
    ) -> (
        crate::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        Arc<Mutex<Vec<String>>>,
    ) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let (account, active, dir) = signed_in(move |received: &Received| {
            let path = received.path.as_str();
            let answer = if received.method == "POST" && path.ends_with("/join") {
                (200, json!({ "room_id": ROOM }))
            } else if path == STATE_PATH {
                log.lock().unwrap().push("state".to_owned());
                state()
            } else if path.ends_with("/leave") || path.ends_with("/forget") {
                log.lock().unwrap().push("leave".to_owned());
                (200, json!({}))
            } else if path == "/_matrix/client/v3/joined_rooms" {
                let mut log = log.lock().unwrap();
                let n = log.iter().filter(|line| *line == "joined_rooms").count();
                log.push("joined_rooms".to_owned());
                (200, json!({ "joined_rooms": joined(n) }))
            } else {
                return None;
            };
            Some(answer)
        })
        .await;
        active
            .client
            .join_room_by_id(room_id!("!hall:example.org"))
            .await
            .expect("joined");
        asked.lock().unwrap().clear();
        (account, active, dir, asked)
    }

    fn room(active: &Active) -> Room {
        active
            .client
            .get_room(room_id!("!hall:example.org"))
            .unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_comparison_records_a_ban_with_its_event_and_sends_nothing() {
        let (account, active, dir, asked) = in_the_hall(|| (200, ban_event()), |_| vec![]).await;
        assert_eq!(active.reconcile_joined_rooms().await.unwrap(), 1);
        let room = room(&active);
        assert_eq!(room.state(), RoomState::Banned);
        let me = room
            .get_member_no_sync(&active.user_id)
            .await
            .unwrap()
            .expect("the account's member event");
        assert_eq!(me.event().reason(), Some("spam"));
        assert_eq!(me.event().sender(), "@boss:example.org");
        assert_eq!(*asked.lock().unwrap(), ["joined_rooms", "state"]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_member_read_is_confirmed_by_a_fresh_list() {
        // Continuwuity answers 404 for the state of a room the account was
        // removed from. That and a list fetched after it, without the room,
        // mark it left.
        let (account, active, dir, asked) = in_the_hall(
            || {
                (
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "no permission" }),
                )
            },
            |_| vec![],
        )
        .await;
        assert_eq!(active.reconcile_joined_rooms().await.unwrap(), 1);
        assert_eq!(room(&active).state(), RoomState::Left);
        assert_eq!(
            *asked.lock().unwrap(),
            ["joined_rooms", "state", "joined_rooms"]
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_refused_or_failed_member_read_never_marks_by_itself() {
        // Refused, but by the time it was confirmed the room was joined.
        let (account, active, dir, _) = in_the_hall(
            || (404, json!({ "errcode": "M_NOT_FOUND", "error": "not yet" })),
            |n| if n == 0 { vec![] } else { vec![ROOM] },
        )
        .await;
        assert_eq!(active.reconcile_joined_rooms().await.unwrap(), 0);
        assert_eq!(room(&active).state(), RoomState::Joined);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);

        // The homeserver failing to answer says nothing at all.
        let (account, active, dir, asked) = in_the_hall(
            || (500, json!({ "errcode": "M_UNKNOWN", "error": "down" })),
            |_| vec![],
        )
        .await;
        assert_eq!(active.reconcile_joined_rooms().await.unwrap(), 0);
        assert_eq!(room(&active).state(), RoomState::Joined);
        assert_eq!(*asked.lock().unwrap(), ["joined_rooms", "state"]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_room_joined_between_the_two_reads_is_left_alone() {
        // The homeserver's list was read before the join reached it, so the
        // room is missing from it; the room's own member event says joined.
        let (account, active, dir, asked) =
            in_the_hall(|| (200, json!({ "membership": "join" })), |_| vec![]).await;
        assert_eq!(active.reconcile_joined_rooms().await.unwrap(), 0);
        assert_eq!(room(&active).state(), RoomState::Joined);
        assert_eq!(*asked.lock().unwrap(), ["joined_rooms", "state"]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_stale_upgraded_room_never_touches_its_predecessor() {
        let asked = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = asked.clone();
        let (account, active, dir) = signed_in(move |received: &Received| {
            let path = received.path.as_str();
            let old = path.contains("%21old%3Aexample.org") || path.contains("!old:example.org");
            log.lock()
                .unwrap()
                .push(format!("{} {}", received.method, path));
            Some(if received.method == "POST" && path.ends_with("/join") {
                let room_id = if old { "!old:example.org" } else { ROOM };
                (200, json!({ "room_id": room_id }))
            } else if path.contains("/state/m.room.member/") {
                if old {
                    (200, json!({ "membership": "join" }))
                } else {
                    (200, ban_event())
                }
            } else if path == "/_matrix/client/v3/joined_rooms" {
                (200, json!({ "joined_rooms": ["!old:example.org"] }))
            } else {
                (200, json!({}))
            })
        })
        .await;
        for room_id in [room_id!("!old:example.org"), room_id!("!hall:example.org")] {
            active.client.join_room_by_id(room_id).await.unwrap();
        }
        // The hall replaced the old room.
        let create = Raw::<AnySyncStateEvent>::from_json(
            serde_json::value::to_raw_value(&json!({
                "type": "m.room.create",
                "state_key": "",
                "sender": "@boss:example.org",
                "event_id": "$create",
                "origin_server_ts": 1,
                "content": {
                    "room_version": "11",
                    "predecessor": { "room_id": "!old:example.org" },
                },
            }))
            .unwrap(),
        );
        let mut create =
            matrix_sdk_base::RawStateEventWithKeys::try_from_raw_state_event(create).unwrap();
        room(&active)
            .update_and_save_room_info(|mut info| {
                info.handle_state_event(&mut create);
                (info, RoomInfoNotableUpdateReasons::empty())
            })
            .await
            .unwrap();
        assert_eq!(
            room(&active).predecessor_room().map(|p| p.room_id),
            Some(room_id!("!old:example.org").to_owned())
        );
        asked.lock().unwrap().clear();

        assert_eq!(active.reconcile_joined_rooms().await.unwrap(), 1);
        assert_eq!(room(&active).state(), RoomState::Banned);
        let old = active
            .client
            .get_room(room_id!("!old:example.org"))
            .unwrap();
        assert_eq!(old.state(), RoomState::Joined);
        // Nothing but questions went to the homeserver, beside the sync.
        let asked = asked.lock().unwrap().clone();
        assert!(
            asked
                .iter()
                .all(|line| line.starts_with("GET ") || line.ends_with("/sync")),
            "{asked:?}"
        );
        assert!(
            !asked
                .iter()
                .any(|line| line.contains("/leave") || line.contains("/forget")),
            "{asked:?}"
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_own_member_state_is_read_in_both_forms() {
        let me = "@me:example.org";
        assert_eq!(
            standing_of(&ban_event(), me),
            Some(Standing::Gone {
                banned: true,
                event: Some(ban_event())
            })
        );
        // Content alone, from a homeserver without `format=event`.
        assert_eq!(
            standing_of(&json!({ "membership": "leave", "reason": "bye" }), me),
            Some(Standing::Gone {
                banned: false,
                event: None
            })
        );
        assert_eq!(
            standing_of(&json!({ "membership": "join" }), me),
            Some(Standing::In)
        );
        // Someone else's event is never stored as the account's.
        let mut other = ban_event();
        other["state_key"] = json!("@other:example.org");
        assert_eq!(
            standing_of(&other, me),
            Some(Standing::Gone {
                banned: true,
                event: None
            })
        );
        assert_eq!(
            standing_of(&json!({ "membership": "invite" }), me),
            Some(Standing::In)
        );
        assert_eq!(standing_of(&json!({}), me), None);
    }

    #[test]
    fn ids_are_encoded_in_paths() {
        assert_eq!(segment("!hall:example.org"), "%21hall%3Aexample.org");
        assert_eq!(segment("@me:x.org"), "%40me%3Ax.org");
    }
}
