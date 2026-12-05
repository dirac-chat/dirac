//! What a room held just before the account joined it.
//!
//! A sync gives a room just joined only its latest events, often the join
//! alone, and Continuwuity's answer to a sync that crosses this device's own
//! join can leave even the join out: what was sent to the room shortly
//! before, a message, a verification request, a ring, comes through no sync
//! then. (v1.9.3 got it with the join where the homeserver sent it, as
//! Synapse's classic sync does, up to its timeline limit.)
//!
//! So once after a join, when what the device holds of the room starts at
//! the join, it reads the room's latest events, at most `LOOK_BACK` of them,
//! into the event cache, where the timeline, the counts and the room list
//! read them. What came before the join among them is taken in as the sync
//! would have taken it, by the rules each part already has for old events:
//! verification requests (`Verifications::take_in_history`: one past its
//! lifetime is not offered), rings (one that ran out or whose call ended
//! does not ring), and notifications, the last two only for a join that is
//! news, made while the device was up. Nothing is announced twice
//! (`Joins::first_announce`).

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, Mutex},
};

use matrix_sdk::{
    deserialized_responses::TimelineEvent,
    executor::spawn,
    ruma::{EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, RoomId},
};

use super::Active;

/// How many of the room's latest events are read after a join, as many as
/// the look back for verification requests reads.
const LOOK_BACK: u16 = 20;
/// How long a join is remembered as read: a join of the same room after
/// that is a new one.
const REMEMBERED_MS: u64 = 10 * 60 * 1000;
/// How recent a join the sync brings must be for what came before it to be
/// announced: one an earlier session made, brought by the first sync after
/// a restart, is not news.
const FRESH_MS: u64 = 2 * 60 * 1000;
/// How many events announced are remembered, the latest.
const ANNOUNCED: usize = 2000;

/// The joins read and the events announced.
#[derive(Default)]
pub(crate) struct Joins {
    /// The rooms whose history was read after a join, until when.
    read: Mutex<HashMap<OwnedRoomId, u64>>,
    announced: Mutex<Announced>,
}

#[derive(Default)]
struct Announced {
    order: VecDeque<OwnedEventId>,
    set: HashSet<OwnedEventId>,
}

impl Joins {
    /// True the first time the room is read after a join, within
    /// `REMEMBERED_MS`.
    fn first_read(&self, room_id: &RoomId, now: u64) -> bool {
        let mut read = self.read.lock().unwrap();
        read.retain(|_, until| *until > now);
        if read.contains_key(room_id) {
            return false;
        }
        read.insert(room_id.to_owned(), now + REMEMBERED_MS);
        true
    }

    /// True the first time an event is handed on to be announced: a sync
    /// that brings again what the read after a join announced (Continuwuity
    /// sends a room's latest events when the room is opened) announces
    /// nothing again.
    pub(crate) fn first_announce(&self, event_id: &EventId) -> bool {
        let mut announced = self.announced.lock().unwrap();
        if !announced.set.insert(event_id.to_owned()) {
            return false;
        }
        announced.order.push_back(event_id.to_owned());
        if announced.order.len() > ANNOUNCED
            && let Some(oldest) = announced.order.pop_front()
        {
            announced.set.remove(&oldest);
        }
        true
    }
}

fn now() -> u64 {
    MilliSecondsSinceUnixEpoch::now().get().into()
}

impl Active {
    /// Reads what the room held before the account's join of it, once (see
    /// the module). `joined_at` is when the sync's join event says the join
    /// was; None for a join this device just made.
    pub(crate) fn read_after_join(self: &Arc<Self>, room_id: &RoomId, joined_at: Option<u64>) {
        let now = now();
        if !self.joins.first_read(room_id, now) {
            return;
        }
        // A join the first sync after a restart brings was made while this
        // device was off, or before: what came before it is no news.
        let news = super::session::has_synced(&self.sync.room_list_service().state().get())
            && joined_at.is_none_or(|at| now.saturating_sub(at) <= FRESH_MS);
        let active = self.clone();
        let room_id = room_id.to_owned();
        self.keep(spawn(async move {
            if let Err(error) = active.read_room_after_join(&room_id, news).await {
                tracing::debug!(
                    room = %room_id,
                    %error.message,
                    "could not read a joined room's history"
                );
            }
        }));
    }

    async fn read_room_after_join(
        self: &Arc<Self>,
        room_id: &RoomId,
        news: bool,
    ) -> crate::error::Result<()> {
        use crate::error::Context;

        let Some(room) = self.client.get_room(room_id) else {
            return Ok(());
        };
        let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
            return Ok(());
        };
        let me = self.user_id.as_str();
        // What the device holds of the room, newest first, down to the
        // account's latest join: anything older than the join came with it.
        let mut own_join = false;
        let older = cache
            .rfind_map_event_in_memory_by(|event| {
                if own_join {
                    return Some(());
                }
                own_join = is_own_join(event, me);
                None
            })
            .await
            .context("reading what the room holds")?
            .is_some();
        if older {
            return Ok(());
        }
        let outcome = cache
            .pagination()
            .run_backwards_once(LOOK_BACK)
            .await
            .context("reading the room's latest events")?;
        // Oldest first. What the read found up to the account's latest join
        // came before it; without the join among them, all of it did (the
        // device held the join already).
        let mut events: Vec<TimelineEvent> = outcome.events.into_iter().rev().collect();
        if let Some(join) = events.iter().rposition(|event| is_own_join(event, me)) {
            events.truncate(join);
        }
        if events.is_empty() {
            return Ok(());
        }
        self.verifications
            .take_in_history(&self.client, &room, &events)
            .await;
        if news {
            super::notifications::announce_events(self, &room, &events).await;
        }
        Ok(())
    }
}

/// Whether the event is the account's own join: its membership turning to
/// join, not a change of its name or avatar while joined.
fn is_own_join(event: &TimelineEvent, me: &str) -> bool {
    let Ok(event) = event.raw().deserialize_as_unchecked::<serde_json::Value>() else {
        return false;
    };
    event["type"] == "m.room.member"
        && event["state_key"] == me
        && event["content"]["membership"] == "join"
        && event["unsigned"]["prev_content"]["membership"] != "join"
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{event_id, room_id, serde::Raw};
    use serde_json::json;

    use super::*;

    fn member(state_key: &str, membership: &str, before: Option<&str>) -> TimelineEvent {
        let mut event = json!({
            "type": "m.room.member",
            "event_id": "$member",
            "sender": state_key,
            "state_key": state_key,
            "origin_server_ts": 1,
            "content": { "membership": membership },
        });
        if let Some(before) = before {
            event["unsigned"] = json!({ "prev_content": { "membership": before } });
        }
        TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
    }

    #[test]
    fn only_the_accounts_own_membership_turning_to_join_is_its_join() {
        let me = "@me:example.org";
        assert!(is_own_join(&member(me, "join", Some("invite")), me));
        assert!(is_own_join(&member(me, "join", Some("leave")), me));
        assert!(is_own_join(&member(me, "join", None), me));
        // A new name or avatar while joined.
        assert!(!is_own_join(&member(me, "join", Some("join")), me));
        assert!(!is_own_join(&member(me, "invite", None), me));
        assert!(!is_own_join(
            &member("@friend:example.org", "join", Some("invite")),
            me
        ));
    }

    #[test]
    fn a_room_is_read_once_after_a_join_until_the_join_is_forgotten() {
        let joins = Joins::default();
        let room = room_id!("!den:example.org");
        assert!(joins.first_read(room, 1_000));
        assert!(!joins.first_read(room, 2_000));
        assert!(joins.first_read(room_id!("!hall:example.org"), 2_000));
        assert!(joins.first_read(room, 1_000 + REMEMBERED_MS + 1));
    }

    #[test]
    fn an_event_is_announced_once() {
        let joins = Joins::default();
        let event = event_id!("$hello:example.org");
        assert!(joins.first_announce(event));
        assert!(!joins.first_announce(event));
        // The oldest are let go past the bound.
        for n in 0..ANNOUNCED {
            let id = OwnedEventId::try_from(format!("$e{n}:example.org")).unwrap();
            assert!(joins.first_announce(&id));
        }
        assert!(joins.first_announce(event));
    }
}
