//! Who spoke in each room lately, and whom the account mentioned there in
//! what it sent: what orders a room's suggestions for a mention.
//!
//! A room's record holds, per user, the time of their latest message,
//! sticker or poll there, and the time of the latest message of the
//! account's own whose `m.mentions` names them. It is written as the sync
//! brings events, for every room, whether its composer is open or not. A
//! mention counts once the homeserver has the event, as its echo in the
//! sync: a suggestion taken and then deleted before sending, or a draft
//! thrown away, never reaches `m.mentions` of a sent event and counts for
//! nothing. Messages sent from the account's other devices count as well.
//! Joins, profile changes, reactions, deletions, receipts and typing are
//! not speaking. A message this device cannot read (yet) counts for its
//! sender as it comes: the sender and time are in the clear. The first time a room's record is read, what the room's
//! event cache holds is added to it.
//!
//! Records are kept in the account's state store, which never leaves the
//! device and goes with the account's other stores at sign-out. A room keeps
//! the `MAX_USERS` users with the latest times; its record is removed when
//! the account leaves the room or is removed from it.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    sync::Arc,
};

use dirac_protocol::rooms::{RoomParams, UserRecency};
use matrix_sdk::{
    Client, RoomState,
    deserialized_responses::TimelineEvent,
    ruma::{OwnedRoomId, RoomId},
    sync::RoomUpdates,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{Mutex, broadcast, broadcast::error::RecvError};

use super::Active;
use crate::{conn::Emitter, error::Result, util::raw_value};

/// The most users a room's record keeps.
pub(crate) const MAX_USERS: usize = 200;
/// The rooms that have a record.
const ROOMS_KEY: &[u8] = b"chat.dirac.mention_recency.rooms";

fn room_key(room_id: &RoomId) -> Vec<u8> {
    format!("chat.dirac.mention_recency.room.{room_id}").into_bytes()
}

/// The events that are someone speaking.
const SPEAKING: &[&str] = &[
    "m.room.message",
    "m.sticker",
    "m.poll.start",
    "org.matrix.msc3381.poll.start",
];

const ENCRYPTED: &str = "m.room.encrypted";

/// One user's times in a room.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Times {
    #[serde(default, rename = "s", skip_serializing_if = "Option::is_none")]
    pub spoke: Option<u64>,
    #[serde(default, rename = "m", skip_serializing_if = "Option::is_none")]
    pub mentioned: Option<u64>,
}

impl Times {
    fn latest(&self) -> u64 {
        self.spoke.max(self.mentioned).unwrap_or(0)
    }
}

/// A room's record.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Record {
    /// Whether the room's event cache was read into it.
    #[serde(default)]
    pub seeded: bool,
    #[serde(default)]
    pub users: BTreeMap<String, Times>,
}

impl Record {
    /// Adds what one event says. Says whether anything changed.
    pub(crate) fn note(&mut self, event: &Value, me: &str) -> bool {
        let Some(kind) = event.get("type").and_then(Value::as_str) else {
            return false;
        };
        // An event still sealed is someone speaking all the same: its sender
        // and time are in the clear, and what is encrypted is a message, a
        // sticker or a poll but for a reaction, whose relation shows. Only
        // the account's own mentions need the content, so its own sealed
        // events count for nothing until they read.
        let sealed = kind == ENCRYPTED;
        if sealed && event["content"]["m.relates_to"]["rel_type"] == "m.annotation" {
            return false;
        }
        if !(sealed || SPEAKING.contains(&kind))
            || event["unsigned"].get("redacted_because").is_some()
        {
            return false;
        }
        let (Some(sender), Some(ts)) = (
            event.get("sender").and_then(Value::as_str),
            event.get("origin_server_ts").and_then(Value::as_u64),
        ) else {
            return false;
        };
        let raise = |slot: &mut Option<u64>| {
            if slot.is_none_or(|was| was < ts) {
                *slot = Some(ts);
                true
            } else {
                false
            }
        };
        if sender != me {
            return raise(&mut self.users.entry(sender.to_owned()).or_default().spoke);
        }
        if sealed {
            return false;
        }
        let mentioned: BTreeSet<&str> = event["content"]["m.mentions"]["user_ids"]
            .as_array()
            .map(|ids| ids.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let mut changed = false;
        for user_id in mentioned {
            if user_id != me && user_id.starts_with('@') {
                changed |= raise(&mut self.users.entry(user_id.to_owned()).or_default().mentioned);
            }
        }
        changed
    }

    /// Keeps the `MAX_USERS` users with the latest times.
    pub(crate) fn bound(&mut self) {
        if self.users.len() <= MAX_USERS {
            return;
        }
        let mut latest: Vec<u64> = self.users.values().map(Times::latest).collect();
        latest.sort_unstable_by(|a, b| b.cmp(a));
        let cut = latest[MAX_USERS - 1];
        // Those at the cut are kept by name until the bound is met.
        let mut at_cut = latest[..MAX_USERS].iter().filter(|t| **t == cut).count();
        self.users.retain(|_, times| {
            let t = times.latest();
            if t > cut {
                true
            } else if t == cut && at_cut > 0 {
                at_cut -= 1;
                true
            } else {
                false
            }
        });
    }

    /// The record as the stream sends it: newest first.
    pub(crate) fn listed(&self) -> Vec<UserRecency> {
        let mut users: Vec<UserRecency> = self
            .users
            .iter()
            .map(|(user_id, times)| UserRecency {
                user_id: user_id.clone(),
                spoke: times.spoke,
                mentioned: times.mentioned,
            })
            .collect();
        users.sort_by_key(|u| std::cmp::Reverse(u.spoke.max(u.mentioned)));
        users
    }
}

/// The records read so far.
#[derive(Default)]
struct Records {
    by_room: HashMap<OwnedRoomId, Record>,
    /// The rooms that have one in the store, once read: every sync asks for
    /// them, and they can be thousands.
    listed: Option<BTreeSet<OwnedRoomId>>,
}

impl Records {
    /// The rooms that have a record in the store; `None` while the store
    /// cannot say.
    async fn listed(&mut self, client: &Client) -> Option<&mut BTreeSet<OwnedRoomId>> {
        if self.listed.is_none() {
            self.listed = stored_rooms(client).await;
        }
        self.listed.as_mut()
    }

    /// Puts the rooms among those that have a record, before it is written.
    async fn list(&mut self, client: &Client, rooms: impl IntoIterator<Item = &OwnedRoomId>) {
        let Some(listed) = self.listed(client).await else {
            return;
        };
        let before = listed.len();
        listed.extend(rooms.into_iter().cloned());
        if listed.len() != before {
            store_rooms(client, listed).await;
        }
    }
}

/// The records read so far, and who is told of a change.
pub(crate) struct Recency {
    records: Mutex<Records>,
    changed: broadcast::Sender<OwnedRoomId>,
}

impl Default for Recency {
    fn default() -> Self {
        Self {
            records: Default::default(),
            changed: broadcast::channel(64).0,
        }
    }
}

async fn stored_rooms(client: &Client) -> Option<BTreeSet<OwnedRoomId>> {
    match client.state_store().get_custom_value(ROOMS_KEY).await {
        Ok(Some(bytes)) => Some(crate::util::from_json_slice(&bytes).unwrap_or_default()),
        Ok(None) => Some(BTreeSet::new()),
        Err(error) => {
            tracing::warn!(%error, "could not read the rooms of mention recency");
            None
        }
    }
}

async fn store_rooms(client: &Client, rooms: &BTreeSet<OwnedRoomId>) {
    let bytes = serde_json::to_vec(rooms).unwrap_or_default();
    if let Err(error) = client
        .state_store()
        .set_custom_value(ROOMS_KEY, bytes)
        .await
    {
        tracing::warn!(%error, "could not write the rooms of mention recency");
    }
}

async fn stored_record(client: &Client, room_id: &RoomId) -> Record {
    match client
        .state_store()
        .get_custom_value(&room_key(room_id))
        .await
    {
        Ok(Some(bytes)) => crate::util::from_json_slice(&bytes).unwrap_or_default(),
        Ok(None) => Record::default(),
        Err(error) => {
            tracing::warn!(room = %room_id, %error, "could not read the mention recency");
            Record::default()
        }
    }
}

/// Whether a room's record is to go: the account left it or was removed.
fn gone(client: &Client, room_id: &RoomId) -> bool {
    client
        .get_room(room_id)
        .is_some_and(|room| matches!(room.state(), RoomState::Left | RoomState::Banned))
}

impl Active {
    /// Changes a room's record with `change`, reading it from the store
    /// first if this run has not; writes and announces it if `change` says
    /// it changed.
    async fn change_recency(
        &self,
        room_id: &RoomId,
        change: impl FnOnce(&mut Record) -> bool,
    ) -> Record {
        let mut records = self.recency.records.lock().await;
        if !records.by_room.contains_key(room_id) {
            let stored = stored_record(&self.client, room_id).await;
            records.by_room.insert(room_id.to_owned(), stored);
        }
        let record = records.by_room.get_mut(room_id).expect("just inserted");
        if !change(record) {
            return record.clone();
        }
        record.bound();
        let record = record.clone();
        records.list(&self.client, [&room_id.to_owned()]).await;
        let bytes = serde_json::to_vec(&record).unwrap_or_default();
        if let Err(error) = self
            .client
            .state_store()
            .set_custom_value(&room_key(room_id), bytes)
            .await
        {
            tracing::warn!(room = %room_id, %error, "could not write the mention recency");
        }
        drop(records);
        let _ = self.recency.changed.send(room_id.to_owned());
        record
    }

    /// Adds what events of a room say to its record.
    pub(crate) async fn note_recency(&self, room_id: &RoomId, events: &[Value]) {
        let me = self.user_id.as_str();
        self.change_recency(room_id, |record| {
            events
                .iter()
                .fold(false, |changed, event| record.note(event, me) | changed)
        })
        .await;
    }

    /// Removes a room's record.
    pub(crate) async fn forget_recency(&self, room_id: &RoomId) {
        let mut records = self.recency.records.lock().await;
        records.by_room.remove(room_id);
        if let Err(error) = self
            .client
            .state_store()
            .remove_custom_value(&room_key(room_id))
            .await
        {
            tracing::warn!(room = %room_id, %error, "could not remove the mention recency");
        }
        if let Some(listed) = records.listed(&self.client).await
            && listed.remove(room_id)
        {
            store_rooms(&self.client, listed).await;
        }
        drop(records);
        let _ = self.recency.changed.send(room_id.to_owned());
    }

    /// A room's record, with what its event cache holds added the first
    /// time.
    pub(crate) async fn recency_of(&self, room_id: &RoomId) -> Record {
        if gone(&self.client, room_id) {
            return Record::default();
        }
        let record = self.change_recency(room_id, |_| false).await;
        if record.seeded {
            return record;
        }
        let mut events = Vec::new();
        if let Some(room) = self.client.get_room(room_id)
            && let Some((cache, _handles)) = crate::util::room_event_cache(&room).await
            && let Ok(cached) = cache.events().await
        {
            events.extend(cached.iter().filter_map(|e| raw_value(e.raw())));
        }
        let me = self.user_id.as_str();
        self.change_recency(room_id, |record| {
            for event in &events {
                record.note(event, me);
            }
            record.seeded = true;
            true
        })
        .await
    }

    /// Adds what a sync brought, and removes the records of rooms left.
    pub(crate) async fn note_recency_updates(&self, updates: &RoomUpdates) {
        // All of them at once: the first syncs bring every room of the account.
        let spoken = updates
            .joined
            .iter()
            .filter(|(_, update)| !update.timeline.events.is_empty())
            .map(|(room_id, _)| room_id);
        let mut records = self.recency.records.lock().await;
        records.list(&self.client, spoken).await;
        drop(records);
        for (room_id, update) in &updates.joined {
            let events = timeline_values(&update.timeline.events);
            if !events.is_empty() {
                self.note_recency(room_id, &events).await;
            }
        }
        for room_id in updates.left.keys() {
            self.forget_recency(room_id).await;
        }
    }

    /// Removes the records of rooms the account is no longer in, as the
    /// SDK knows it now (also from a leave no sync told of, see
    /// `reconcile`).
    async fn prune_recency(&self) {
        let listed = async {
            let mut records = self.recency.records.lock().await;
            let listed = records.listed(&self.client).await?;
            let gone = |room_id: &&OwnedRoomId| gone(&self.client, room_id);
            Some(listed.iter().filter(gone).cloned().collect::<Vec<_>>())
        };
        for room_id in listed.await.unwrap_or_default() {
            self.forget_recency(&room_id).await;
        }
    }

    pub(super) async fn mention_recency_stream(
        &self,
        params: RoomParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let room_id = room.room_id().to_owned();
        let mut changes = self.recency.changed.subscribe();
        let mut last = self.recency_of(&room_id).await.listed();
        emitter.snap(&last);
        loop {
            match changes.recv().await {
                Ok(changed) if changed != room_id => continue,
                Ok(_) | Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
            let now = self.recency_of(&room_id).await.listed();
            if now != last {
                emitter.snap(&now);
                last = now;
            }
        }
    }
}

fn timeline_values(events: &[TimelineEvent]) -> Vec<Value> {
    events.iter().filter_map(|e| raw_value(e.raw())).collect()
}

/// Keeps every room's record as the sync brings events.
pub(super) async fn recency_task(
    active: Arc<Active>,
    mut updates: broadcast::Receiver<Arc<RoomUpdates>>,
) {
    active.prune_recency().await;
    loop {
        match updates.recv().await {
            Ok(updates) => {
                active.people.take_in(&updates);
                active.note_recency_updates(&updates).await;
            }
            Err(RecvError::Lagged(_)) => active.people.forget(),
            Err(RecvError::Closed) => return,
        }
        active.prune_recency().await;
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        ruma::{owned_room_id, serde::Raw},
        sync::{JoinedRoomUpdate, LeftRoomUpdate},
    };
    use serde_json::json;

    use super::*;

    const ME: &str = "@me:example.org";

    fn event(kind: &str, sender: &str, ts: u64, content: Value) -> Value {
        json!({
            "type": kind,
            "sender": sender,
            "origin_server_ts": ts,
            "event_id": format!("$e{ts}"),
            "content": content,
        })
    }

    fn message(sender: &str, ts: u64) -> Value {
        event(
            "m.room.message",
            sender,
            ts,
            json!({ "msgtype": "m.text", "body": "hi" }),
        )
    }

    fn mention(ts: u64, users: &[&str]) -> Value {
        event(
            "m.room.message",
            ME,
            ts,
            json!({ "msgtype": "m.text", "body": "hey", "m.mentions": { "user_ids": users } }),
        )
    }

    #[test]
    fn messages_stickers_and_polls_are_speaking_and_the_rest_is_not() {
        let mut record = Record::default();
        assert!(record.note(&message("@ann:example.org", 10), ME));
        assert!(record.note(&event("m.sticker", "@bo:example.org", 11, json!({})), ME));
        assert!(record.note(
            &event(
                "org.matrix.msc3381.poll.start",
                "@cy:example.org",
                12,
                json!({})
            ),
            ME
        ));
        for kind in [
            "m.reaction",
            "m.room.member",
            "m.room.redaction",
            "m.receipt",
            "m.typing",
        ] {
            assert!(
                !record.note(&event(kind, "@dee:example.org", 20, json!({})), ME),
                "{kind} counted"
            );
        }
        let mut deleted = message("@dee:example.org", 21);
        deleted["unsigned"] = json!({ "redacted_because": {} });
        assert!(!record.note(&deleted, ME));
        assert_eq!(
            record.users.keys().collect::<Vec<_>>(),
            ["@ann:example.org", "@bo:example.org", "@cy:example.org"]
        );
    }

    /// A message this device cannot decrypt counts for its sender as it
    /// comes; an encrypted reaction does not, nor the account's own sealed
    /// event, whose mentions are unknown.
    #[test]
    fn an_undecryptable_message_counts_for_its_sender() {
        let sealed = |sender: &str, ts: u64, relates: Value| {
            let mut content = json!({
                "algorithm": "m.megolm.v1.aes-sha2",
                "ciphertext": "AwgAEnB4",
                "session_id": "sess",
                "device_id": "DEV",
            });
            if !relates.is_null() {
                content["m.relates_to"] = relates;
            }
            event("m.room.encrypted", sender, ts, content)
        };
        let mut record = Record::default();
        assert!(record.note(&sealed("@ann:example.org", 40, Value::Null), ME));
        assert_eq!(record.users["@ann:example.org"].spoke, Some(40));
        assert!(!record.note(
            &sealed(
                "@bo:example.org",
                41,
                json!({ "rel_type": "m.annotation", "event_id": "$e40", "key": "x" })
            ),
            ME
        ));
        assert!(!record.note(&sealed(ME, 42, Value::Null), ME));
        assert_eq!(
            record.users.keys().collect::<Vec<_>>(),
            ["@ann:example.org"]
        );
    }

    #[test]
    fn the_latest_time_wins_and_an_older_event_changes_nothing() {
        let mut record = Record::default();
        record.note(&message("@ann:example.org", 20), ME);
        assert!(!record.note(&message("@ann:example.org", 10), ME));
        assert_eq!(record.users["@ann:example.org"].spoke, Some(20));
    }

    #[test]
    fn own_messages_count_their_mentions_and_not_the_account() {
        let mut record = Record::default();
        assert!(record.note(&mention(30, &["@ann:example.org", ME]), ME));
        assert!(
            !record.note(&message(ME, 31), ME),
            "a message without mentions"
        );
        assert_eq!(
            record.users,
            BTreeMap::from([(
                "@ann:example.org".to_owned(),
                Times {
                    spoke: None,
                    mentioned: Some(30)
                }
            )])
        );
    }

    #[test]
    fn a_record_keeps_the_most_recent_users() {
        let mut record = Record::default();
        for n in 0..(MAX_USERS as u64 + 50) {
            record.note(&message(&format!("@u{n}:example.org"), 1000 + n), ME);
        }
        record.bound();
        assert_eq!(record.users.len(), MAX_USERS);
        assert!(!record.users.contains_key("@u0:example.org"));
        assert!(
            record
                .users
                .contains_key(&format!("@u{}:example.org", MAX_USERS + 49))
        );
        let listed = record.listed();
        assert_eq!(
            listed[0].user_id,
            format!("@u{}:example.org", MAX_USERS + 49)
        );
    }

    fn joined(room: &str, events: Vec<Value>) -> RoomUpdates {
        let mut update = JoinedRoomUpdate::default();
        update.timeline.events = events
            .into_iter()
            .map(|e| TimelineEvent::from_plaintext(Raw::new(&e).unwrap().cast_unchecked()))
            .collect();
        let mut updates = RoomUpdates::default();
        updates.joined.insert(room.try_into().unwrap(), update);
        updates
    }

    /// A sync's messages and the account's own sent mentions go into the
    /// stored record, reactions and joins do not, the record outlives the
    /// run, and leaving the room removes it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_record_follows_the_sync_is_kept_and_goes_with_the_room() {
        let (_account, active, _dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let room_id = owned_room_id!("!room:example.org");
        active
            .note_recency_updates(&joined(
                room_id.as_str(),
                vec![
                    message("@ann:example.org", 100),
                    event(
                        "m.reaction",
                        "@bo:example.org",
                        101,
                        json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$e100", "key": "x" } }),
                    ),
                    event(
                        "m.room.member",
                        "@cy:example.org",
                        102,
                        json!({ "membership": "join" }),
                    ),
                    mention(103, &["@dee:example.org"]),
                ],
            ))
            .await;

        // As a restart reads it: from the store alone.
        *active.recency.records.lock().await = Records::default();
        let stored = stored_record(&active.client, &room_id).await;
        assert_eq!(
            stored.users,
            BTreeMap::from([
                (
                    "@ann:example.org".to_owned(),
                    Times {
                        spoke: Some(100),
                        mentioned: None
                    }
                ),
                (
                    "@dee:example.org".to_owned(),
                    Times {
                        spoke: None,
                        mentioned: Some(103)
                    }
                ),
            ])
        );
        let listed = active.recency_of(&room_id).await.listed();
        assert_eq!(
            listed
                .iter()
                .map(|u| u.user_id.as_str())
                .collect::<Vec<_>>(),
            ["@dee:example.org", "@ann:example.org"]
        );
        let listed = async || stored_rooms(&active.client).await.unwrap();
        assert!(listed().await.contains(&room_id));

        let mut left = RoomUpdates::default();
        left.left.insert(room_id.clone(), LeftRoomUpdate::default());
        active.note_recency_updates(&left).await;
        assert_eq!(
            stored_record(&active.client, &room_id).await,
            Record::default()
        );
        assert!(!listed().await.contains(&room_id));
        let records = active.recency.records.lock().await;
        assert!(!records.by_room.contains_key(&room_id));
    }

    /// With thousands of rooms, the list of those with a record is long: it is
    /// not read from the store, nor written, for every message.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_in_a_known_room_leaves_the_list_of_rooms_alone() {
        let (_account, active, _dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let mut updates = joined("!one:example.org", vec![message("@ann:example.org", 1)]);
        let two = joined("!two:example.org", vec![message("@ann:example.org", 1)]);
        updates.joined.extend(two.joined);
        active.note_recency_updates(&updates).await;
        assert_eq!(stored_rooms(&active.client).await.unwrap().len(), 2);

        // Read or written again, this would show.
        store_rooms(&active.client, &BTreeSet::new()).await;
        let news = joined("!one:example.org", vec![message("@ann:example.org", 2)]);
        active.note_recency_updates(&news).await;
        active.prune_recency().await;
        assert!(stored_rooms(&active.client).await.unwrap().is_empty());
        let one = stored_record(&active.client, &owned_room_id!("!one:example.org")).await;
        assert_eq!(one.users["@ann:example.org"].spoke, Some(2));
    }
}
