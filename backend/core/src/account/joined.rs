//! What a room held just before the account joined it, for what the device
//! must act on.
//!
//! A sync gives a room just joined only its latest events, often the join
//! alone, and Continuwuity's answer to a sync that crosses this device's own
//! join can leave even the join out: a verification request or a ring sent
//! to the room shortly before then comes through no sync. So once per join
//! the device reads the room's latest events into the event cache, as far as
//! `LOOK_BACK` events before the join (`PAGES` reads at most), and hands on
//! from those before this join only what it acts on:
//!
//! - a verification request to the account, within its lifetime
//!   (`Verifications::take_in_history`, which takes an encrypted one once its
//!   key arrives);
//! - a ring, when the call it rings for is still going by the homeserver's
//!   current state of the room at that moment, within the ring's lifetime
//!   (`rings::observe`, with its own rules); an encrypted one once its key
//!   arrives, while it could still ring.
//!
//! Messages and everything else stay unannounced: what a sync delivers is
//! announced as before, and a join the sync never brought is put on the
//! sync's record (`notifications::Newest`), as the sync would have, so that
//! a sync bringing the room's latest events again announces nothing from
//! before the join. Nothing here writes a read position or counts anything.
//!
//! Nothing is handed on once the room is no longer joined by this device's
//! own rules (in doubt, left, kicked, banned, or left and joined again by
//! this device meanwhile).

use std::{
    collections::{HashMap, VecDeque},
    pin::pin,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use futures_util::StreamExt;
use matrix_sdk::{
    Room, RoomState,
    deserialized_responses::TimelineEvent,
    event_cache::PaginationStatus,
    executor::spawn,
    reqwest::Method,
    ruma::{EventId, MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId, RoomId},
};
use serde_json::Value;

use super::{Active, notifications::Newest, rings::RING_TYPES};

/// How many events from before the join are read at most.
const LOOK_BACK: usize = 20;
/// How many pages are read at most to find the join and what came before.
const PAGES: usize = 3;
/// How much earlier than the join command a join event may be dated: the
/// homeserver's clock and the device's differ.
const CLOCKS_DIFFER_MS: u64 = 5 * 60 * 1000;
/// How long a ring is kept at most, as `rings` keeps it.
const RING_MS: u64 = 120_000;
/// How many joins read are remembered, the latest.
const REMEMBERED: usize = 256;

/// Which join a read is for.
#[derive(Clone, Debug)]
pub(crate) enum Join {
    /// A join event a sync brought.
    Seen(OwnedEventId),
    /// The join this device just made, in milliseconds since the epoch when
    /// it was asked for.
    Local { since: u64 },
}

/// The reads under way and the joins read.
#[derive(Default)]
pub(crate) struct Joins {
    /// The reads under way, each with the count of this device's own
    /// membership changes of the room it holds as this join's.
    reading: Mutex<HashMap<OwnedRoomId, Arc<AtomicU64>>>,
    read: Mutex<VecDeque<OwnedEventId>>,
    /// See `notifications::Newest`.
    pub(crate) newest: Arc<Mutex<Newest>>,
}

impl Joins {
    fn was_read(&self, join: &EventId) -> bool {
        self.read.lock().unwrap().iter().any(|read| read == join)
    }

    /// True the first time the join is claimed as read.
    fn claim(&self, join: &EventId) -> bool {
        let mut read = self.read.lock().unwrap();
        if read.iter().any(|read| read == join) {
            return false;
        }
        read.push_back(join.to_owned());
        if read.len() > REMEMBERED {
            read.pop_front();
        }
        true
    }
}

fn now() -> u64 {
    MilliSecondsSinceUnixEpoch::now().get().into()
}

impl Active {
    /// Reads, once per join, what the room held before it (see the module).
    pub(crate) fn read_after_join(self: &Arc<Self>, room_id: &RoomId, join: Join) {
        if let Join::Seen(event_id) = &join
            && self.joins.was_read(event_id)
        {
            return;
        }
        // One read of a room at a time: the join this device made and its
        // echo in the sync are one join. The echo can come before the join
        // command has noted its answer: the command's own count is this
        // join's then.
        let actions = {
            let mut reading = self.joins.reading.lock().unwrap();
            if let Some(actions) = reading.get(room_id) {
                if matches!(join, Join::Local { .. }) {
                    actions.store(self.membership_actions(room_id), Ordering::SeqCst);
                }
                return;
            }
            let actions = Arc::new(AtomicU64::new(self.membership_actions(room_id)));
            reading.insert(room_id.to_owned(), actions.clone());
            actions
        };
        let active = self.clone();
        let room_id = room_id.to_owned();
        self.keep(spawn(async move {
            if let Err(error) = active.read_room_after_join(&room_id, &join, &actions).await {
                tracing::debug!(
                    room = %room_id,
                    %error.message,
                    "could not read a joined room's history"
                );
            }
            active.joins.reading.lock().unwrap().remove(&room_id);
        }));
    }

    /// Whether the room is still joined as it was when its read started: by
    /// this device's own rules, not in doubt, and not left or joined again
    /// by this device since.
    fn still_joined(&self, room: &Room, actions: &AtomicU64) -> bool {
        room.state() == RoomState::Joined
            && room.membership_doubt().is_none()
            && self.membership_actions(room.room_id()) == actions.load(Ordering::SeqCst)
    }

    async fn read_room_after_join(
        self: &Arc<Self>,
        room_id: &RoomId,
        join: &Join,
        actions: &Arc<AtomicU64>,
    ) -> crate::error::Result<()> {
        use crate::error::Context;

        let Some(room) = self.client.get_room(room_id) else {
            return Ok(());
        };
        if !self.still_joined(&room, actions) {
            return Ok(());
        }
        let Some((cache, _handles)) = crate::util::room_event_cache(&room).await else {
            return Ok(());
        };
        let me = self.user_id.as_str();
        let mut pages = 0;
        let (join_id, before) = loop {
            // What the device holds of the room, newest first: this join, and
            // what came before it.
            let mut found: Option<OwnedEventId> = None;
            let mut before = Vec::new();
            let _ = cache
                .rfind_map_event_in_memory_by(|event| {
                    if found.is_some() {
                        before.push(event.clone());
                        return (before.len() >= LOOK_BACK).then_some(());
                    }
                    if is_this_join(event, me, join) {
                        found = event.event_id().map(ToOwned::to_owned);
                    }
                    None
                })
                .await
                .context("reading what the room holds")?;
            let start = matches!(
                cache.pagination().status().get(),
                PaginationStatus::Idle {
                    hit_timeline_start: true
                }
            );
            let enough = found.is_some() && (before.len() >= LOOK_BACK || start);
            if enough || pages == PAGES || (start && found.is_none()) {
                break (found, before);
            }
            pages += 1;
            cache
                .pagination()
                .run_backwards_once(LOOK_BACK as u16)
                .await
                .context("reading the room's latest events")?;
        };
        // Without this join among what was read, nothing read can be told to
        // be from before it.
        let Some(join_id) = join_id else {
            return Ok(());
        };
        if !self.joins.claim(&join_id) || !self.still_joined(&room, actions) {
            return Ok(());
        }
        self.joins
            .newest
            .lock()
            .unwrap()
            .entry(room_id.to_owned())
            .or_insert_with(|| join_id.clone());
        // Oldest first.
        let events: Vec<TimelineEvent> = before.into_iter().rev().collect();
        let still = || self.still_joined(&room, actions);
        self.verifications
            .take_in_history(&self.client, &room, &events, &still)
            .await;
        for event in &events {
            self.take_ring(&room, event, actions).await;
        }
        Ok(())
    }

    /// Hands a ring from before the join on, see the module; an encrypted
    /// event once its key arrives, while a ring could still ring.
    async fn take_ring(
        self: &Arc<Self>,
        room: &Room,
        event: &TimelineEvent,
        actions: &Arc<AtomicU64>,
    ) {
        let Ok(Some(kind)) = event.raw().get_field::<String>("type") else {
            return;
        };
        if kind == "m.room.encrypted" {
            let Ok(Some(sent)) = event.raw().get_field::<u64>("origin_server_ts") else {
                return;
            };
            let until = sent.saturating_add(RING_MS);
            if until <= now() {
                return;
            }
            let active = self.clone();
            let room = room.clone();
            let raw = event.raw().clone();
            let actions = actions.clone();
            self.keep(spawn(async move {
                let Some(keys) = active.client.encryption().room_keys_received_stream().await
                else {
                    return;
                };
                let mut keys = pin!(keys);
                let wait = Duration::from_millis(until.saturating_sub(now()));
                let _ = matrix_sdk::timeout::timeout(
                    async {
                        loop {
                            if let Ok(decrypted) =
                                room.decrypt_event(raw.cast_ref_unchecked(), None).await
                                && decrypted
                                    .raw()
                                    .get_field::<String>("type")
                                    .ok()
                                    .flatten()
                                    .as_deref()
                                    != Some("m.room.encrypted")
                            {
                                active.ring_if_live(&room, &decrypted, &actions).await;
                                return;
                            }
                            if keys.next().await.is_none() {
                                return;
                            }
                        }
                    },
                    wait,
                )
                .await;
            }));
            return;
        }
        if RING_TYPES.contains(&kind.as_str()) {
            self.ring_if_live(room, event, actions).await;
        }
    }

    /// Hands a readable ring to `rings` when the call it names is still
    /// going by the homeserver's current state of the room, and the room is
    /// still joined.
    async fn ring_if_live(
        self: &Arc<Self>,
        room: &Room,
        event: &TimelineEvent,
        actions: &AtomicU64,
    ) {
        if self.call_still_going(room, event).await && self.still_joined(room, actions) {
            super::rings::observe(self, room.room_id(), event.raw());
        }
    }

    /// Whether the call membership a ring names is the one the room holds
    /// now, on the homeserver: a call that ended, or that its device started
    /// again since, rings no more.
    async fn call_still_going(&self, room: &Room, ring: &TimelineEvent) -> bool {
        let Ok(Some(named)) = ring.raw().get_field::<Value>("content").map(|content| {
            content
                .and_then(|c| c.pointer("/m.relates_to/event_id").cloned())
                .and_then(|id| id.as_str().map(ToOwned::to_owned))
        }) else {
            return false;
        };
        let room_id = room.room_id();
        let path = |rest: &str| {
            format!(
                "/_matrix/client/v3/rooms/{}/{rest}",
                urlencode(room_id.as_str())
            )
        };
        let Ok(membership) = self
            .send_raw(
                Method::GET,
                &path(&format!("event/{}", urlencode(&named))),
                None,
                None,
            )
            .await
        else {
            return false;
        };
        let (Some(kind), Some(key)) = (
            membership.get("type").and_then(Value::as_str),
            membership.get("state_key").and_then(Value::as_str),
        ) else {
            return false;
        };
        if kind != super::membership::MEMBERSHIP {
            return false;
        }
        let Ok(now) = self
            .send_raw(
                Method::GET,
                &path(&format!("state/{}/{}", urlencode(kind), urlencode(key))),
                None,
                None,
            )
            .await
        else {
            return false;
        };
        let then = &membership["content"];
        now.get("device_id").is_some()
            && now.get("device_id") == then.get("device_id")
            && now.get("created_ts") == then.get("created_ts")
            && now.get("membershipID") == then.get("membershipID")
    }
}

/// The path segment for `text`.
fn urlencode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Whether the event is the account's join the read is for: its own
/// membership turning to join (not a new name or avatar while joined), the
/// event a sync brought, or for a join this device made, one dated no
/// earlier than the command (give or take the clocks).
fn is_this_join(event: &TimelineEvent, me: &str, join: &Join) -> bool {
    if !is_own_join(event, me) {
        return false;
    }
    match join {
        Join::Seen(id) => event.event_id().is_some_and(|event_id| event_id == *id),
        Join::Local { since } => event
            .raw()
            .get_field::<u64>("origin_server_ts")
            .ok()
            .flatten()
            .is_some_and(|ts| ts.saturating_add(CLOCKS_DIFFER_MS) >= *since),
    }
}

/// Whether the event is the account's own join: its membership turning to
/// join, not a change of its name or avatar while joined.
fn is_own_join(event: &TimelineEvent, me: &str) -> bool {
    let Ok(event) = event.raw().deserialize_as_unchecked::<Value>() else {
        return false;
    };
    event["type"] == "m.room.member"
        && event["state_key"] == me
        && event["content"]["membership"] == "join"
        && event["unsigned"]["prev_content"]["membership"] != "join"
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{event_id, serde::Raw};
    use serde_json::json;

    use super::*;

    fn member(state_key: &str, membership: &str, before: Option<&str>, ts: u64) -> TimelineEvent {
        let mut event = json!({
            "type": "m.room.member",
            "event_id": "$member",
            "sender": state_key,
            "state_key": state_key,
            "origin_server_ts": ts,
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
        assert!(is_own_join(&member(me, "join", Some("invite"), 1), me));
        assert!(is_own_join(&member(me, "join", Some("leave"), 1), me));
        assert!(is_own_join(&member(me, "join", None, 1), me));
        // A new name or avatar while joined.
        assert!(!is_own_join(&member(me, "join", Some("join"), 1), me));
        assert!(!is_own_join(&member(me, "invite", None, 1), me));
        assert!(!is_own_join(
            &member("@friend:example.org", "join", Some("invite"), 1),
            me
        ));
    }

    #[test]
    fn a_read_is_for_its_own_join_and_not_an_earlier_one() {
        let me = "@me:example.org";
        let since = 10 * CLOCKS_DIFFER_MS;
        let earlier = member(me, "join", Some("invite"), since - CLOCKS_DIFFER_MS - 1);
        let this = member(me, "join", Some("invite"), since - 1_000);
        assert!(!is_this_join(&earlier, me, &Join::Local { since }));
        assert!(is_this_join(&this, me, &Join::Local { since }));
        let seen = Join::Seen(event_id!("$member").to_owned());
        assert!(is_this_join(&this, me, &seen));
        assert!(!is_this_join(
            &this,
            me,
            &Join::Seen(event_id!("$other").to_owned())
        ));
    }

    #[test]
    fn each_join_is_read_once() {
        let joins = Joins::default();
        let first = event_id!("$first:example.org");
        assert!(!joins.was_read(first));
        assert!(joins.claim(first));
        assert!(joins.was_read(first));
        assert!(!joins.claim(first));
        // A later join of the same room is another join.
        assert!(joins.claim(event_id!("$second:example.org")));
    }
}
