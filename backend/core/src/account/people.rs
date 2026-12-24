//! Whom the filters of the message search offer: who wrote, was mentioned or
//! reacted lately in the rooms searched, by the names and pictures this
//! device has stored. No homeserver is asked, neither for the list nor for
//! anyone in it.
//!
//! In a room the search index keeps, the index says who. The other rooms'
//! latest events are in the SDK's event store: they are read from there the
//! first time a room is asked for, and what the sync brings is added from
//! then on; of a room nobody asked for nothing is kept. The first list needs
//! only the rooms with the latest messages; the others, and everyone's names,
//! are read behind it, before words are typed.
//!
//! A person is shown as they were in the room they were last active in, as a
//! message of theirs there is: by the profile stored for the room, which
//! stays when they leave.

use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use dirac_index::model::{LastActive, Op, Reply};
use dirac_protocol::{
    common::UserRef,
    search::{SuggestKind, SuggestParams},
};
use futures_util::{StreamExt, stream};
use matrix_sdk::{
    linked_chunk::{ChunkContent, LinkedChunkId},
    ruma::{OwnedRoomId, OwnedUserId, RoomId, UserId},
    sync::{RoomUpdates, State},
};
use serde::Deserialize;
use serde_json::value::RawValue;
use unicode_normalization::UnicodeNormalization;

use super::Active;
use crate::error::Result;

/// How many of a room's latest events are read from the store, and in how
/// many parts of its history at most: a part can be a single event.
const LATEST: usize = 100;
const MOST_PARTS: usize = 4;
/// How many rooms, and how many parts of a room's profiles, are read at once.
const AT_ONCE: usize = 8;
/// How many profiles are read in one go: between two of them others have
/// their turn, as in the browser, where all of it runs on one thread.
const PROFILES: usize = 250;
/// How many people are kept in memory over all rooms before all are let go.
const MOST_KEPT: usize = 100_000;
/// Of how many rooms it is kept who was active in them: those asked for
/// longest ago go, and are read from the store again when asked for.
#[cfg(not(test))]
const MOST_ROOMS: usize = 2_000;
#[cfg(test)]
const MOST_ROOMS: usize = 250;

/// Someone's name and picture in a room.
#[derive(Debug, Default, PartialEq)]
struct Face {
    name: Option<String>,
    avatar: Option<String>,
    /// The name as it is compared.
    plain: String,
}

/// Who was active in a room, and when last.
#[derive(Debug, Default)]
struct Latest {
    /// The room's stored events were read into it.
    read: bool,
    /// The list it was last asked for, by `Kept::lists`.
    asked: u64,
    wrote: HashMap<String, u64>,
    mentioned: HashMap<String, u64>,
    reacted: HashMap<String, u64>,
}

/// By user, those with no profile stored among them.
type RoomFaces = HashMap<String, Option<Arc<Face>>>;
/// By room.
type Faces = HashMap<String, RoomFaces>;

#[derive(Default)]
struct Kept {
    /// The rooms asked for ([`MOST_ROOMS`]).
    rooms: HashMap<String, Latest>,
    /// How many lists were made.
    lists: u64,
    faces: Faces,
    /// Raised when a stored profile may have changed: what was read before
    /// is not kept.
    changes: u64,
    /// The rest is being read behind a list.
    preparing: bool,
}

#[derive(Default)]
pub(crate) struct People {
    kept: Mutex<Kept>,
    /// Held by each list being made: no room is let go meanwhile.
    listing: Arc<()>,
}

#[derive(Deserialize)]
struct Said<'a> {
    #[serde(rename = "type")]
    kind: String,
    sender: String,
    origin_server_ts: u64,
    #[serde(borrow, default)]
    content: Option<&'a RawValue>,
    #[serde(borrow, default)]
    unsigned: Option<&'a RawValue>,
}

#[derive(Default, Deserialize)]
struct Mentions {
    #[serde(default)]
    user_ids: Vec<String>,
}

fn part<'a, T: Deserialize<'a>>(raw: Option<&'a RawValue>) -> Option<T> {
    raw.and_then(|raw| serde_json::from_str(raw.get()).ok())
}

fn raise(times: &mut HashMap<String, u64>, user_id: String, ts: u64) {
    let last = times.entry(user_id).or_default();
    *last = ts.max(*last);
}

impl Latest {
    /// Adds what an event says of who was active.
    fn note(&mut self, event: &str) {
        #[derive(Deserialize)]
        struct Unsigned {
            #[serde(default)]
            redacted_because: Option<serde::de::IgnoredAny>,
        }
        #[derive(Deserialize)]
        struct Mentioning {
            #[serde(rename = "m.mentions")]
            mentions: Mentions,
        }
        #[derive(Deserialize)]
        struct Relating {
            #[serde(rename = "m.relates_to")]
            relation: Relation,
        }
        #[derive(Deserialize)]
        struct Relation {
            rel_type: String,
        }

        let Ok(said) = serde_json::from_str::<Said<'_>>(event) else {
            return;
        };
        let ts = said.origin_server_ts;
        let reacts = match said.kind.as_str() {
            "m.reaction" => true,
            // Of a message this device cannot read, the sender and the time
            // are in the clear, and whether it is a reaction.
            "m.room.encrypted" => part::<Relating>(said.content)
                .is_some_and(|content| content.relation.rel_type == "m.annotation"),
            "m.room.message" | "m.sticker" | "m.poll.start" | "org.matrix.msc3381.poll.start" => {
                false
            }
            _ => return,
        };
        if part::<Unsigned>(said.unsigned).is_some_and(|it| it.redacted_because.is_some()) {
            return;
        }
        if reacts {
            raise(&mut self.reacted, said.sender, ts);
            return;
        }
        if let Some(content) = part::<Mentioning>(said.content) {
            for user_id in content.mentions.user_ids {
                if UserId::parse(user_id.as_str()).is_ok() {
                    raise(&mut self.mentioned, user_id, ts);
                }
            }
        }
        raise(&mut self.wrote, said.sender, ts);
    }

    /// When anyone was last active.
    fn last(&self) -> u64 {
        [&self.wrote, &self.mentioned, &self.reacted]
            .into_iter()
            .flat_map(HashMap::values)
            .copied()
            .max()
            .unwrap_or_default()
    }

    fn of(&self, kind: SuggestKind) -> Option<&HashMap<String, u64>> {
        match kind {
            SuggestKind::Senders => Some(&self.wrote),
            SuggestKind::Mentioned => Some(&self.mentioned),
            SuggestKind::ReactionSenders => Some(&self.reacted),
            SuggestKind::Domains => None,
        }
    }
}

impl People {
    /// Takes in what a sync brought: who was active, and whose name or
    /// picture may have changed.
    pub(super) fn take_in(&self, updates: &RoomUpdates) {
        #[derive(Deserialize)]
        struct Member {
            #[serde(rename = "type")]
            kind: String,
            state_key: String,
        }
        let mut kept = self.kept.lock().unwrap();
        for (room_id, update) in &updates.joined {
            let (State::Before(state) | State::After(state)) = &update.state;
            let timeline = &update.timeline.events;
            let changed = (state.iter().map(|event| event.json().get()))
                .chain(timeline.iter().map(|event| event.raw().json().get()))
                .filter(|event| event.contains("m.room.member"))
                .filter_map(|event| serde_json::from_str::<Member>(event).ok())
                .filter(|event| event.kind == "m.room.member");
            for member in changed {
                kept.changes += 1;
                if let Some(faces) = kept.faces.get_mut(room_id.as_str()) {
                    faces.remove(&member.state_key);
                }
            }
            if let Some(latest) = kept.rooms.get_mut(room_id.as_str()) {
                for event in timeline {
                    latest.note(event.raw().json().get());
                }
            }
        }
        for room_id in updates.left.keys() {
            kept.changes += 1;
            kept.rooms.remove(room_id.as_str());
            kept.faces.remove(room_id.as_str());
        }
    }

    /// Lets go of everything, when part of what the syncs brought was missed.
    pub(super) fn forget(&self) {
        let mut kept = self.kept.lock().unwrap();
        let (changes, preparing) = (kept.changes + 1, kept.preparing);
        *kept = Kept {
            changes,
            preparing,
            ..Kept::default()
        };
    }

    /// Lets go of the rooms past [`MOST_ROOMS`] once a list is made, unless
    /// another still is: the longest not asked for, then the longest quiet.
    fn made(&self, listing: Arc<()>) {
        let mut kept = self.kept.lock().unwrap();
        drop(listing);
        let over = kept.rooms.len().saturating_sub(MOST_ROOMS);
        if over == 0 || Arc::strong_count(&self.listing) > 1 {
            return;
        }
        let mut rooms: Vec<(u64, u64, String)> = (kept.rooms.iter())
            .map(|(room, latest)| (latest.asked, latest.last(), room.clone()))
            .collect();
        rooms.sort_unstable();
        for (_, _, room) in rooms.drain(..over) {
            kept.rooms.remove(&room);
        }
    }
}

/// A name, an ID or what was typed, as they are compared.
fn plain(text: &str) -> String {
    let text = text.trim();
    let text = if text.is_ascii() {
        text.to_ascii_lowercase()
    } else {
        text.nfkc().collect::<String>().to_lowercase()
    };
    text.strip_prefix('@').map(str::to_owned).unwrap_or(text)
}

/// Each person once, where and when they were last active, the most recent
/// first.
fn each_once(mut seen: Vec<LastActive>) -> Vec<LastActive> {
    seen.sort_unstable_by(|a, b| (Reverse(a.ts), &a.user_id).cmp(&(Reverse(b.ts), &b.user_id)));
    let mut met = HashSet::new();
    seen.retain(|one| met.insert(one.user_id.clone()));
    seen
}

impl Active {
    /// The people `params` asks for in `rooms`, which the account may read.
    pub(super) async fn people_lately(
        self: &Arc<Self>,
        params: &SuggestParams,
        rooms: Vec<String>,
    ) -> Result<Vec<UserRef>> {
        let limit = params.limit.clamp(1, 200) as usize;
        let words = plain(&params.query);
        let opened = words.is_empty();
        let mut people = self
            .seen_lately(params.kind, &rooms, opened.then_some(limit))
            .await?;
        if opened {
            people.truncate(limit);
            self.prepare(params.kind, rooms);
        } else if params.query.trim().starts_with('@') && words.contains(':') {
            // An address says who is meant: nobody else's name is read.
            people.retain(|one| plain(&one.user_id).contains(&words));
        }
        let mut faces = self.faces_of(&people, opened).await;
        if !opened {
            // Where the name or the ID begins with the words first.
            let mut begin = Vec::new();
            let mut hold = Vec::new();
            for (one, face) in people.into_iter().zip(faces) {
                let id = plain(&one.user_id);
                let name = face.as_ref().map_or("", |face| face.plain.as_str());
                if id.starts_with(&words) || name.starts_with(&words) {
                    begin.push((one, face));
                } else if id.contains(&words) || name.contains(&words) {
                    hold.push((one, face));
                }
            }
            (people, faces) = begin.into_iter().chain(hold).take(limit).unzip();
        }
        Ok(people
            .into_iter()
            .zip(faces)
            .map(|(one, face)| UserRef {
                user_id: one.user_id,
                display_name: face.as_ref().and_then(|face| face.name.clone()),
                avatar_url: face.as_ref().and_then(|face| face.avatar.clone()),
            })
            .collect())
    }

    /// Who was active in `rooms`, the latest first; with `most`, at least
    /// the latest so many of them.
    async fn seen_lately(
        &self,
        kind: SuggestKind,
        rooms: &[String],
        most: Option<usize>,
    ) -> Result<Vec<LastActive>> {
        let (indexed, others): (Vec<_>, Vec<_>) =
            rooms.iter().cloned().partition(|room| self.in_index(room));
        // A room picked for the index is in it encrypted or not.
        let asked = Op::People {
            kind,
            rooms: rooms.to_vec(),
            limit: most.map(|most| most as u32),
        };
        let mut seen = match self.search.run(asked).await {
            Ok(Reply::People(people)) => people,
            Ok(_) => return Err(super::search::unexpected()),
            // An index that cannot be read holds nothing of the others.
            Err(_) if indexed.is_empty() => Vec::new(),
            Err(error) => return Err(error.into()),
        };
        let listing = self.people.listing.clone();
        self.read_stored(kind, others.clone(), most, &seen).await;
        seen.extend(self.active_in(kind, &others));
        self.people.made(listing);
        Ok(each_once(seen))
    }

    /// Reads what a list left out, and the names of everyone, for the words
    /// typed next: a part at a time, behind everything else.
    fn prepare(self: &Arc<Self>, kind: SuggestKind, rooms: Vec<String>) {
        if std::mem::replace(&mut self.people.kept.lock().unwrap().preparing, true) {
            return;
        }
        let active = self.clone();
        self.tasks.spawn_tracked(async move {
            if let Ok(people) = active.seen_lately(kind, &rooms, None).await {
                active.faces_of(&people, true).await;
            }
            active.people.kept.lock().unwrap().preparing = false;
        });
    }

    /// Whether the index keeps what is said in the room, picked or not.
    fn in_index(&self, room_id: &str) -> bool {
        self.search.is_enabled()
            && RoomId::parse(room_id)
                .ok()
                .and_then(|room_id| self.client.get_room(&room_id))
                .is_some_and(|room| room.encryption_state().is_encrypted())
    }

    /// Reads the stored events of those of `rooms` that were not read yet.
    /// With `most`, those with the latest messages first, and no further
    /// once so many people were active after all that is left, `seen`
    /// among them. Reactions are not told by the latest message: for them
    /// every room is read.
    async fn read_stored(
        &self,
        kind: SuggestKind,
        rooms: Vec<String>,
        most: Option<usize>,
        seen: &[LastActive],
    ) {
        let mut unread: Vec<String> = {
            let kept = self.people.kept.lock().unwrap();
            let read = |room: &String| kept.rooms.get(room).is_some_and(|room| room.read);
            rooms.iter().filter(|room| !read(room)).cloned().collect()
        };
        let most = most.filter(|_| kind != SuggestKind::ReactionSenders);
        let mut latest = HashMap::new();
        if most.is_some() {
            // Of a room whose latest message is not known, anything can be.
            for room in &unread {
                let ts = RoomId::parse(room.as_str())
                    .ok()
                    .and_then(|room_id| self.client.get_room(&room_id)?.latest_event_timestamp())
                    .map_or(u64::MAX, |ts| ts.0.into());
                latest.insert(room.clone(), ts);
            }
            unread.sort_by_key(|room| Reverse(latest[room]));
        }
        for part in unread.chunks(AT_ONCE) {
            if let Some(most) = most {
                let left = latest[&part[0]];
                let kept = self.people.kept.lock().unwrap();
                let known = rooms
                    .iter()
                    .filter_map(|room| kept.rooms.get(room)?.of(kind))
                    .flatten()
                    .map(|(user_id, ts)| (user_id.as_str(), *ts))
                    .chain(seen.iter().map(|one| (one.user_id.as_str(), one.ts)));
                let after: HashSet<&str> = known
                    .filter(|(_, ts)| *ts > left)
                    .map(|(user_id, _)| user_id)
                    .collect();
                if after.len() >= most {
                    return;
                }
            }
            // What a sync brings while they are read is noted already.
            {
                let mut kept = self.people.kept.lock().unwrap();
                for room in part {
                    kept.rooms.entry(room.clone()).or_default();
                }
            }
            let mut reads = stream::iter(part.to_vec())
                .map(|room| async move { (self.stored_events(&room).await, room) })
                .buffer_unordered(AT_ONCE);
            while let Some((events, room)) = reads.next().await {
                let Some(events) = events else {
                    continue;
                };
                let mut kept = self.people.kept.lock().unwrap();
                // Let go of meanwhile (`People::forget`): what came since is
                // not in it, and it is read again the next time.
                let whole = kept.rooms.contains_key(&room);
                let latest = kept.rooms.entry(room).or_default();
                latest.read = whole;
                for event in events {
                    latest.note(&event);
                }
            }
        }
    }

    /// Who was active in `rooms`, as far as their events were read.
    fn active_in(&self, kind: SuggestKind, rooms: &[String]) -> Vec<LastActive> {
        let mut kept = self.people.kept.lock().unwrap();
        kept.lists += 1;
        let list = kept.lists;
        for room in rooms {
            if let Some(latest) = kept.rooms.get_mut(room) {
                latest.asked = list;
            }
        }
        rooms
            .iter()
            .filter_map(|room| Some((room, kept.rooms.get(room)?.of(kind)?)))
            .flat_map(|(room, people)| {
                people.iter().map(|(user_id, ts)| LastActive {
                    user_id: user_id.clone(),
                    room_id: room.clone(),
                    ts: *ts,
                })
            })
            .collect()
    }

    /// The latest events stored of a room, as JSON, or nothing when they
    /// cannot be read. The store is read directly: the room's own event
    /// cache would be loaded for good.
    async fn stored_events(&self, room_id: &str) -> Option<Vec<String>> {
        use matrix_sdk_base::event_cache::store::EventCacheStoreLockState;
        let room_id = RoomId::parse(room_id).ok()?;
        let linked = LinkedChunkId::Room(&room_id);
        let store = match self.client.event_cache_store().lock().await {
            Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) => {
                store
            }
            Err(error) => {
                tracing::warn!(%error, "could not read who was active in a room");
                return None;
            }
        };
        let mut events = Vec::new();
        let mut parts = 1;
        let mut chunk = store.load_last_chunk(linked).await.ok()?.0;
        while let Some(part) = chunk {
            if let ChunkContent::Items(items) = part.content {
                events.extend(items.iter().map(|item| item.raw().json().get().to_owned()));
            }
            if parts == MOST_PARTS || events.len() >= LATEST {
                break;
            }
            parts += 1;
            chunk = store
                .load_previous_chunk(linked, part.identifier)
                .await
                .ok()?;
        }
        Some(events)
    }

    /// The names and pictures of `people`, in their order, each as stored for
    /// the room they were seen in. Who had none is looked up once more with
    /// `again`: a list of members read since may have told it.
    async fn faces_of(&self, people: &[LastActive], again: bool) -> Vec<Option<Arc<Face>>> {
        let mut missing: HashMap<&str, Vec<OwnedUserId>> = HashMap::new();
        let before = {
            let mut kept = self.people.kept.lock().unwrap();
            if kept.faces.values().map(HashMap::len).sum::<usize>() > MOST_KEPT {
                kept.faces.clear();
            }
            for one in people {
                let known = (kept.faces.get(&one.room_id))
                    .and_then(|room| room.get(&one.user_id))
                    .is_some_and(|face| face.is_some() || !again);
                if !known && let Ok(user_id) = UserId::parse(one.user_id.as_str()) {
                    missing.entry(&one.room_id).or_default().push(user_id);
                }
            }
            kept.changes
        };
        let parts: Vec<(OwnedRoomId, Vec<OwnedUserId>)> = missing
            .into_iter()
            .filter_map(|(room, users)| Some((RoomId::parse(room).ok()?, users)))
            .flat_map(|(room, users)| {
                users
                    .chunks(PROFILES)
                    .map(|part| (room.clone(), part.to_vec()))
                    .collect::<Vec<_>>()
            })
            .collect();
        let store = self.client.state_store();
        let found: Vec<(OwnedRoomId, RoomFaces)> = stream::iter(parts)
            .map(|(room, users)| async move {
                let mut faces: RoomFaces =
                    users.iter().map(|user| (user.to_string(), None)).collect();
                match store.get_profiles(&room, &users).await {
                    Ok(profiles) => {
                        faces.extend(profiles.into_iter().map(|(user_id, profile)| {
                            let name = (profile.content.displayname)
                                .map(|name| name.trim().to_owned())
                                .filter(|name| !name.is_empty());
                            let face = Face {
                                plain: name.as_deref().map(plain).unwrap_or_default(),
                                name,
                                avatar: profile.content.avatar_url.map(|url| url.to_string()),
                            };
                            (user_id.to_string(), Some(Arc::new(face)))
                        }));
                    }
                    Err(error) => {
                        tracing::warn!(%error, "could not read the names of a room's people");
                        faces.clear();
                    }
                }
                (room, faces)
            })
            .buffer_unordered(AT_ONCE)
            .collect()
            .await;
        let mut new = Faces::new();
        for (room, faces) in found {
            new.entry(room.to_string()).or_default().extend(faces);
        }
        let mut kept = self.people.kept.lock().unwrap();
        let face_in = |faces: &Faces, one: &LastActive| {
            faces
                .get(&one.room_id)?
                .get(&one.user_id)
                .cloned()
                .flatten()
        };
        let faces = people
            .iter()
            .map(|one| face_in(&new, one).or_else(|| face_in(&kept.faces, one)))
            .collect();
        if kept.changes == before {
            for (room, faces) in new {
                kept.faces.entry(room).or_default().extend(faces);
            }
        }
        faces
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests {
    use dirac_index::model::{Body, Change, Message, MessageKind};
    use matrix_sdk::{
        deserialized_responses::TimelineEvent,
        linked_chunk::{ChunkIdentifier, Position, Update},
        ruma::{events::StateEventType, serde::Raw},
        sync::{JoinedRoomUpdate, LeftRoomUpdate},
    };
    use matrix_sdk_base::{
        RoomInfoNotableUpdateReasons, StateChanges, event_cache::store::EventCacheStoreLockState,
        latest_event::LatestEventValue,
    };
    use serde_json::{Value, json};

    use super::*;
    use crate::account::{auth::tests::signed_in, fake};

    const HALL: &str = "!hall:example.org";
    const YARD: &str = "!yard:example.org";
    const ANN: &str = "@ann:example.org";
    const BO: &str = "@nightowl:example.org";
    const CY: &str = "@cy:example.org";

    fn event(kind: &str, sender: &str, ts: u64, content: Value) -> TimelineEvent {
        let event = json!({
            "type": kind,
            "sender": sender,
            "origin_server_ts": ts,
            "event_id": format!("$e{ts}"),
            "content": content,
        });
        TimelineEvent::from_plaintext(Raw::new(&event).unwrap().cast_unchecked())
    }

    fn message(sender: &str, ts: u64) -> TimelineEvent {
        let content = json!({ "msgtype": "m.text", "body": "hi" });
        event("m.room.message", sender, ts, content)
    }

    fn member(user_id: &str, name: &str) -> Value {
        json!({
            "type": "m.room.member",
            "sender": user_id,
            "state_key": user_id,
            "origin_server_ts": 1,
            "event_id": format!("$member{user_id}"),
            "content": {
                "membership": "join",
                "displayname": name,
                "avatar_url": "mxc://example.org/face",
            },
        })
    }

    async fn store_events(active: &Active, room_id: &str, parts: Vec<Vec<TimelineEvent>>) {
        let room_id = RoomId::parse(room_id).unwrap();
        let Ok(EventCacheStoreLockState::Clean(store) | EventCacheStoreLockState::Dirty(store)) =
            active.client.event_cache_store().lock().await
        else {
            panic!("the event cache store");
        };
        let mut updates = Vec::new();
        for (n, items) in parts.into_iter().enumerate() {
            let new = ChunkIdentifier::new(n as u64);
            updates.push(Update::NewItemsChunk {
                previous: (n > 0).then(|| ChunkIdentifier::new(n as u64 - 1)),
                new,
                next: None,
            });
            let at = Position::new(new, 0);
            updates.push(Update::PushItems { at, items });
        }
        store
            .handle_linked_chunk_updates(LinkedChunkId::Room(&room_id), updates)
            .await
            .unwrap();
    }

    /// Has the room's latest message be of this time.
    async fn latest_at(active: &Active, room_id: &str, ts: u64) {
        let room = active.client.get_room(&RoomId::parse(room_id).unwrap());
        room.unwrap()
            .update_room_info(|mut info| {
                info.set_latest_event(LatestEventValue::Remote(message(ANN, ts)));
                (info, RoomInfoNotableUpdateReasons::empty())
            })
            .await;
    }

    async fn store_names(active: &Active, room_id: &str, names: &[(String, String)]) {
        let room_id = RoomId::parse(room_id).unwrap();
        let mut changes = StateChanges::default();
        for (user_id, name) in names {
            let profile = serde_json::from_value(json!({
                "Original": { "content": member(user_id, name)["content"], "event_id": null }
            }))
            .unwrap();
            changes
                .profiles
                .entry(room_id.clone())
                .or_default()
                .insert(UserId::parse(user_id).unwrap(), profile);
            // The store keeps a profile together with its membership.
            changes
                .state
                .entry(room_id.clone())
                .or_default()
                .entry(StateEventType::RoomMember)
                .or_default()
                .insert(
                    user_id.clone(),
                    Raw::new(&member(user_id, name)).unwrap().cast_unchecked(),
                );
        }
        active
            .client
            .state_store()
            .save_changes(&changes)
            .await
            .unwrap();
    }

    fn named(names: &[(&str, &str)]) -> Vec<(String, String)> {
        let owned = |(user, name): &(&str, &str)| ((*user).to_owned(), (*name).to_owned());
        names.iter().map(owned).collect()
    }

    async fn in_rooms(
        rooms: &'static [&'static str],
    ) -> (
        crate::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        fake::Log,
    ) {
        let (account, active, dir, log) = signed_in(|received| {
            let (path, _) = received.path.split_once("/join")?;
            let room = path.rsplit('/').next()?;
            let room = room.replace("%21", "!").replace("%3A", ":");
            Some((200, json!({ "room_id": room })))
        })
        .await;
        for room in rooms {
            let room = RoomId::parse(room).unwrap();
            active.client.join_room_by_id(&room).await.expect("joined");
        }
        active.search.known_for_tests().await;
        (account, active, dir, log)
    }

    async fn asked(
        active: &Arc<Active>,
        kind: SuggestKind,
        rooms: &[&str],
        query: &str,
    ) -> Vec<String> {
        let params = SuggestParams {
            kind,
            rooms: rooms.iter().map(|room| (*room).to_owned()).collect(),
            query: query.to_owned(),
            limit: 100,
        };
        let found = active.search_suggest(params).await.unwrap();
        let people = found.people.expect("the kind lists people");
        assert_eq!(
            found.items,
            people
                .iter()
                .map(|one| one.user_id.clone())
                .collect::<Vec<_>>(),
        );
        people
            .into_iter()
            .map(|one| match one.display_name {
                Some(name) => {
                    assert_eq!(one.avatar_url.as_deref(), Some("mxc://example.org/face"));
                    format!("{} {name}", one.user_id)
                }
                None => one.user_id,
            })
            .collect()
    }

    /// Until what a list left out is read.
    async fn prepared(active: &Active) {
        while active.people.kept.lock().unwrap().preparing {
            tokio::time::sleep(std::time::Duration::from_millis(1)).await;
        }
    }

    fn updates(room_id: &str, state: Vec<Value>, events: Vec<TimelineEvent>) -> RoomUpdates {
        let mut update = JoinedRoomUpdate::default();
        update.timeline.events = events;
        update.state = State::Before(
            state
                .iter()
                .map(|event| Raw::new(event).unwrap().cast_unchecked())
                .collect(),
        );
        let mut updates = RoomUpdates::default();
        updates
            .joined
            .insert(RoomId::parse(room_id).unwrap(), update);
        updates
    }

    /// Of a room nobody searched in nothing is collected, and only so many of
    /// those searched in are kept, the latest asked for.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_rooms_asked_for_are_kept_and_only_so_many() {
        let (account, active, dir, _) = in_rooms(&[HALL, YARD]).await;
        let kept = || {
            let kept = active.people.kept.lock().unwrap();
            kept.rooms.keys().cloned().collect::<Vec<String>>()
        };
        store_events(&active, HALL, vec![vec![message(CY, 10)]]).await;
        for room in [HALL, YARD] {
            let said = updates(room, Vec::new(), vec![message(ANN, 20)]);
            active.people.take_in(&said);
        }
        assert!(kept().is_empty(), "nobody searched yet");

        let senders = SuggestKind::Senders;
        assert_eq!(asked(&active, senders, &[HALL], "").await, [CY]);
        prepared(&active).await;
        for room in [HALL, YARD] {
            let said = updates(room, Vec::new(), vec![message(BO, 30)]);
            active.people.take_in(&said);
        }
        assert_eq!(kept(), [HALL]);
        assert_eq!(asked(&active, senders, &[HALL], "").await, [BO, CY]);
        prepared(&active).await;

        // More rooms than are kept: each is listed all the same, and the one
        // asked for before them goes.
        let many: Vec<String> = (0..MOST_ROOMS + 5)
            .map(|n| format!("!r{n}:example.org"))
            .collect();
        for (n, room) in many.iter().enumerate() {
            let said = message(&format!("@p{n}:example.org"), 100 + n as u64);
            store_events(&active, room, vec![vec![said]]).await;
        }
        let found = active.seen_lately(senders, &many, None).await.unwrap();
        assert_eq!(found.len(), many.len());
        let left = kept();
        assert_eq!(left.len(), MOST_ROOMS);
        assert!(!left.iter().any(|room| room == HALL));
        assert!(!left.contains(&many[0]), "the longest quiet went");
        assert!(left.contains(&many[MOST_ROOMS]));
        assert_eq!(asked(&active, senders, &[HALL], "").await, [CY]);

        prepared(&active).await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Who wrote, was mentioned and reacted in a room the index does not
    /// keep comes from its stored events, in several parts, and then from
    /// the syncs, with names and pictures, and nothing is asked of the
    /// homeserver.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn people_of_a_room_out_of_the_index_come_from_its_stored_events() {
        let (account, active, dir, log) = in_rooms(&[HALL]).await;
        let mut deleted = json!({ "msgtype": "m.text" });
        deleted["body"] = json!("");
        let deleted = json!({
            "type": "m.room.message", "sender": "@gone:example.org", "origin_server_ts": 60,
            "event_id": "$gone", "content": {}, "unsigned": { "redacted_because": {} },
        });
        store_events(
            &active,
            HALL,
            vec![
                vec![message(CY, 10)],
                vec![
                    message(ANN, 20),
                    event(
                        "m.room.message",
                        BO,
                        30,
                        json!({ "msgtype": "m.text", "body": "hey", "m.mentions": { "user_ids": [CY, "nobody"] } }),
                    ),
                    event(
                        "m.reaction",
                        ANN,
                        40,
                        json!({ "m.relates_to": { "rel_type": "m.annotation", "event_id": "$e30", "key": "x" } }),
                    ),
                    event("m.room.topic", "@topic:example.org", 50, json!({ "topic": "x" })),
                    TimelineEvent::from_plaintext(Raw::new(&deleted).unwrap().cast_unchecked()),
                ],
            ],
        )
        .await;
        store_names(&active, HALL, &named(&[(ANN, "Ann"), (BO, "Ada Brook")])).await;
        let before = log.lock().unwrap().len();

        let senders = [
            "@nightowl:example.org Ada Brook",
            "@ann:example.org Ann",
            CY,
        ];
        assert_eq!(
            asked(&active, SuggestKind::Senders, &[HALL], "").await,
            senders
        );
        assert_eq!(
            asked(&active, SuggestKind::Mentioned, &[HALL], "").await,
            [CY]
        );
        assert_eq!(
            asked(&active, SuggestKind::ReactionSenders, &[HALL], "").await,
            ["@ann:example.org Ann"]
        );
        // A room the account is not in says nothing.
        assert!(
            asked(&active, SuggestKind::Senders, &[YARD], "")
                .await
                .is_empty()
        );

        active
            .people
            .take_in(&updates(HALL, Vec::new(), vec![message(CY, 70)]));
        assert_eq!(
            asked(&active, SuggestKind::Senders, &[HALL], "").await[0],
            CY
        );
        let new: Vec<String> = log.lock().unwrap()[before..]
            .iter()
            .filter(|request| request.contains("profile") || request.contains("members"))
            .cloned()
            .collect();
        assert!(new.is_empty(), "asked of the homeserver: {new:?}");

        let mut left = RoomUpdates::default();
        left.left
            .insert(RoomId::parse(HALL).unwrap(), LeftRoomUpdate::default());
        active.people.take_in(&left);
        assert!(active.people.kept.lock().unwrap().rooms.is_empty());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A person is found by name as by ID, where one begins with the words
    /// first, and a new name counts as soon as a sync brought it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn people_are_found_by_name_and_by_id() {
        let (account, active, dir, _) = in_rooms(&[HALL, YARD]).await;
        store_events(&active, HALL, vec![vec![message(BO, 10), message(ANN, 40)]]).await;
        store_events(&active, YARD, vec![vec![message(BO, 30), message(CY, 20)]]).await;
        store_names(&active, HALL, &named(&[(ANN, "Canada"), (BO, "Old Name")])).await;
        store_names(&active, YARD, &named(&[(BO, "Ada Brook"), (CY, "ÅSA")])).await;
        let both = [HALL, YARD];
        let by = async |query: &str| asked(&active, SuggestKind::Senders, &both, query).await;

        let ada = "@nightowl:example.org Ada Brook";
        assert_eq!(by("ada").await, [ada, "@ann:example.org Canada"]);
        assert_eq!(by(" ADA BR").await, [ada]);
        assert_eq!(by("@nightowl:ex").await, [ada]);
        assert_eq!(by("åsa").await, ["@cy:example.org ÅSA"]);
        assert!(by("old name").await.is_empty(), "named as in another room");
        assert!(by("nobody").await.is_empty());

        store_names(&active, YARD, &named(&[(BO, "Zoe")])).await;
        active
            .people
            .take_in(&updates(YARD, vec![member(BO, "Zoe")], Vec::new()));
        assert_eq!(by("zoe").await, ["@nightowl:example.org Zoe"]);
        assert_eq!(by("ada").await, ["@ann:example.org Canada"]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn written(n: usize, room_id: &str, sender: String) -> Change {
        Change::Message(Message {
            event_id: format!("$m{n}"),
            room_id: room_id.to_owned(),
            sender,
            ts: 1_000 + n as u64,
            event_type: "m.room.message".to_owned(),
            kind: MessageKind::Message,
            thread_root: None,
            reply_to: None,
            body: Body {
                content: json!({ "msgtype": "m.text", "body": "hi" }),
                text: "hi".to_owned(),
                msgtype: Some("m.text".to_owned()),
                ..Body::default()
            },
        })
    }

    /// What the index knows and what the stored events say are one list,
    /// each person once and as they were last seen.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_index_and_the_stored_events_make_one_list() {
        let (account, active, dir, _) = in_rooms(&[HALL, YARD]).await;
        let changes = vec![
            written(5, HALL, ANN.to_owned()),
            written(6, HALL, CY.to_owned()),
        ];
        let seen = active.search.seen();
        assert!(
            active
                .search
                .apply(changes, Vec::new(), None, Vec::new(), seen, None)
                .await
        );
        store_events(
            &active,
            YARD,
            vec![vec![message(BO, 1), message(ANN, 2_000)]],
        )
        .await;
        store_names(&active, HALL, &named(&[(ANN, "In the hall")])).await;
        store_names(&active, YARD, &named(&[(ANN, "In the yard")])).await;
        assert_eq!(
            asked(&active, SuggestKind::Senders, &[HALL, YARD], "").await,
            ["@ann:example.org In the yard", CY, BO]
        );
        assert_eq!(
            asked(&active, SuggestKind::Senders, &[HALL], "").await,
            [CY, "@ann:example.org In the hall"]
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The first list reads no more rooms than it needs, those with the
    /// latest messages first; what is left is read behind it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_first_list_reads_the_rooms_it_needs() {
        // As many as are read at once, and one more.
        let rooms: &'static [&'static str] = (0..=AT_ONCE)
            .map(|n| &*format!("!r{n}:example.org").leak())
            .collect::<Vec<_>>()
            .leak();
        let (account, active, dir, _) = in_rooms(rooms).await;
        let (old, new) = (rooms[0], &rooms[1..]);
        store_events(&active, old, vec![vec![message(CY, 10)]]).await;
        latest_at(&active, old, 10).await;
        for room in new {
            store_events(&active, room, vec![vec![message(ANN, 20), message(BO, 30)]]).await;
            latest_at(&active, room, 30).await;
        }
        let all = || rooms.iter().map(|room| (*room).to_owned()).collect();
        let read = |room: &str| {
            let kept = active.people.kept.lock().unwrap();
            kept.rooms.get(room).is_some_and(|room| room.read)
        };

        let senders = SuggestKind::Senders;
        active.read_stored(senders, all(), Some(2), &[]).await;
        assert!(
            new.iter().all(|room| read(room)) && !read(old),
            "two were active after the last of the old one"
        );
        active.read_stored(senders, all(), Some(3), &[]).await;
        assert!(read(old), "a third is only there");

        active.people.forget();
        active
            .read_stored(SuggestKind::ReactionSenders, all(), Some(2), &[])
            .await;
        assert!(read(old), "a reaction can be later than any message");

        active.people.forget();
        assert_eq!(asked(&active, senders, rooms, "").await.len(), 3);
        prepared(&active).await;
        assert!(rooms.iter().all(|room| read(room)));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// How long the answer takes with 10,000 people and 200 rooms, half of
    /// them in the index, each with 50 messages of each kind of room.
    /// Run by hand: `cargo test --release -p dirac-core --lib people_of_many_rooms -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "a measurement"]
    async fn people_of_many_rooms_cost() {
        let rooms: &'static [&'static str] = (0..200)
            .map(|n| &*format!("!r{n}:example.org").leak())
            .collect::<Vec<_>>()
            .leak();
        let user = |n: usize| format!("@user{n}:example.org");
        let (account, active, dir, _) = in_rooms(rooms).await;
        let names: Vec<_> = (0..10_000)
            .map(|n| (user(n), format!("Person {n}")))
            .collect();
        // One room everyone is in and writes in, and the others.
        store_names(&active, rooms[0], &names).await;
        let seen = active.search.seen();
        let mut n = 0;
        for (at, room) in rooms.iter().enumerate() {
            let count = if at == 0 { 20_000 } else { 100 };
            store_names(&active, room, &names[at * 50..at * 50 + 50]).await;
            if at % 2 == 0 {
                let changes = (0..count)
                    .map(|_| {
                        n += 1;
                        let by = if at == 0 {
                            n % 10_000
                        } else {
                            at * 50 + n % 50
                        };
                        written(n, room, user(by))
                    })
                    .collect::<Vec<_>>();
                for part in changes.chunks(2_000) {
                    assert!(
                        active
                            .search
                            .apply(part.to_vec(), Vec::new(), None, Vec::new(), seen, None)
                            .await
                    );
                }
            } else {
                let events = (0..count)
                    .map(|k| message(&user(at * 50 + k % 50), 1_000 + (at * 100 + k) as u64))
                    .collect();
                store_events(&active, room, vec![events]).await;
                latest_at(&active, room, 1_000 + (at * 100 + count) as u64).await;
            }
        }
        for query in ["", "person 77", "person 77", "nobody", ""] {
            // Typing begins a moment after the box opened.
            let waited = std::time::Instant::now();
            prepared(&active).await;
            eprintln!("prepared behind it after {:?}", waited.elapsed());
            let started = std::time::Instant::now();
            let found = asked(&active, SuggestKind::Senders, rooms, query).await;
            eprintln!(
                "all rooms, {query:?}: {:?}, {} found",
                started.elapsed(),
                found.len()
            );
        }
        for (n, query) in ["", "person 99", "nobody", "@user99:example.org"]
            .into_iter()
            .enumerate()
        {
            prepared(&active).await;
            active.people.forget();
            let started = std::time::Instant::now();
            let found = asked(&active, SuggestKind::Senders, rooms, query).await;
            eprintln!(
                "nothing kept ({n}), {query:?}: {:?}, {} found",
                started.elapsed(),
                found.len()
            );
        }
        let started = std::time::Instant::now();
        asked(&active, SuggestKind::Senders, &rooms[..1], "").await;
        eprintln!("the room of 10,000: {:?}", started.elapsed());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
