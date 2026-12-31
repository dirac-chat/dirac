//! Whom the filters of the message search offer: who wrote, was mentioned or
//! reacted lately in the rooms searched, by the names and pictures this
//! device has stored. No homeserver is asked, neither for the list nor for
//! anyone in it.
//!
//! In a room the search index keeps, the index says who. The other rooms'
//! latest events are in the SDK's event store: they are read from there the
//! first time a room is asked for, and what the sync brings is added from
//! then on. A list needs only the rooms with the latest messages, and some
//! of those are read in quiet time after the start; the others, with
//! everyone's names, are read behind the first list, before words are typed.
//!
//! An answer waits for what is not read yet only as long as it was asked to:
//! it then has what is known, and says that it is not all.
//!
//! A person is shown as they were in the room they were last active in, as a
//! message of theirs there is: by the profile stored for the room, which
//! stays when they leave.

use std::{
    cmp::Reverse,
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_index::model::{LastActive, Op, Reply};
use dirac_protocol::{
    BackendError,
    common::UserRef,
    search::{SuggestKind, SuggestParams},
};
use futures_util::{StreamExt, stream};
use matrix_sdk::{
    linked_chunk::{ChunkContent, LinkedChunkId},
    ruma::{OwnedRoomId, OwnedUserId, RoomId, UserId, time::Instant},
    sleep::sleep,
    sync::{RoomUpdates, State},
    timeout::timeout,
};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::sync::watch;
use unicode_normalization::UnicodeNormalization;

use super::Active;
use crate::error::Result;

/// How many of a room's latest events are read from the store, and in how
/// many parts of its history at most: a part can be a single event.
const LATEST: usize = 100;
const MOST_PARTS: usize = 4;
/// How many rooms, and how many parts of a room's profiles, are read at once.
const AT_ONCE: usize = 8;
/// How many people's names are read in one go: between two of them others
/// have their turn, as in the browser, where all of it runs on one thread.
const PROFILES: usize = 250;
/// How many people fill a list before it is scrolled: their names come first.
const FIRST: usize = 32;
/// How many rooms are read in one go when nobody waits for them.
const QUIETLY: usize = 2;
/// Of how many people the names are ready after the start, and how many
/// rooms are read for that at most.
const READY_PEOPLE: usize = 100;
const READY_ROOMS: usize = 48;
/// For how long the index's answer serves whoever asks the same again: the
/// next part of a list, or other words.
const ANSWER_KEPT: Duration = Duration::from_secs(3);
/// How many people are kept in memory over all rooms before all are let go.
const MOST_KEPT: usize = 100_000;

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
    rooms: HashMap<String, Latest>,
    faces: Faces,
    /// Raised when a stored profile may have changed: what was read before
    /// is not kept.
    changes: u64,
    /// Rooms whose stored events are being read, for whoever waits for them.
    under_way: HashSet<String>,
    /// Those that could not be read: not tried again for the same answer.
    failed: HashSet<String>,
    /// The rest is being read behind a list.
    preparing: bool,
    /// What the index was asked just now, and its answers.
    asked: Vec<(Asked, watch::Receiver<Option<InIndex>>)>,
}

/// The kind, the rooms, how many people at most, and the index's revision:
/// an answer from before what may be shown narrowed is not used.
type Asked = (SuggestKind, Vec<String>, Option<usize>, u64);
type InIndex = Result<Vec<LastActive>>;

#[derive(Default)]
pub(crate) struct People {
    kept: Mutex<Kept>,
    /// Told of every room read.
    read: watch::Sender<()>,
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
            if !timeline.is_empty() {
                let latest = kept.rooms.entry(room_id.to_string()).or_default();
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
        kept.changes += 1;
        kept.rooms.clear();
        kept.faces.clear();
        kept.asked.clear();
    }
}

/// How long an answer may still wait: without end when it has to be whole.
#[derive(Clone, Copy)]
struct Patience(Option<Instant>);

impl Patience {
    fn new(ms: Option<u32>) -> Self {
        Self(ms.map(|ms| Instant::now() + Duration::from_millis(ms.into())))
    }

    fn is_over(self) -> bool {
        self.0.is_some_and(|end| Instant::now() >= end)
    }

    /// What `work` comes to, unless the patience ends before.
    async fn wait<T>(self, work: impl Future<Output = T>) -> Option<T> {
        match self.0 {
            None => Some(work.await),
            Some(end) => {
                let left = end.saturating_duration_since(Instant::now());
                timeout(work, left).await.ok()
            }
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
    /// The people `params` asks for in `rooms`, which the account may read,
    /// and whether they are only those known in the time it gives.
    pub(super) async fn people_lately(
        self: &Arc<Self>,
        params: &SuggestParams,
        rooms: Vec<String>,
    ) -> Result<(Vec<UserRef>, bool)> {
        let limit = params.limit.clamp(1, 200) as usize;
        let words = plain(&params.query);
        let opened = words.is_empty();
        self.people.kept.lock().unwrap().failed.clear();
        let most = opened.then_some(limit);
        let patience = Patience::new(params.patience_ms);
        let (indexed, others): (Vec<_>, Vec<_>) =
            rooms.iter().cloned().partition(|room| self.in_index(room));
        // Right after the start the index takes its time to open: the first
        // rooms out of it are read meanwhile.
        let answer = self.ask_index(params.kind, &rooms, most);
        let (answer, _) = futures_util::future::join(
            patience.wait(answer),
            self.read_stored(params.kind, &others, most, &[], patience, AT_ONCE),
        )
        .await;
        let known = answer.is_some();
        let indexed = match answer.unwrap_or_else(|| Ok(Vec::new())) {
            Ok(people) => people,
            // An index that cannot be read holds nothing of the others.
            Err(_) if indexed.is_empty() => Vec::new(),
            Err(error) => return Err(error),
        };
        let mut whole = self
            .read_stored(params.kind, &others, most, &indexed, patience, usize::MAX)
            .await
            && known;
        let mut people = self.all_seen(params.kind, indexed, &others);
        if opened {
            people.truncate(limit);
        } else if params.query.trim().starts_with('@') && words.contains(':') {
            // An address says who is meant: nobody else's name is read.
            people.retain(|one| plain(&one.user_id).contains(&words));
        }
        // The names in parts, those shown first before the others.
        let mut faces = Vec::with_capacity(people.len());
        while faces.len() < people.len() {
            if !faces.is_empty() && patience.is_over() {
                people.truncate(faces.len());
                whole = false;
                break;
            }
            let part = if faces.is_empty() { FIRST } else { PROFILES };
            let part = part.min(people.len() - faces.len());
            let part = &people[faces.len()..][..part];
            faces.extend(self.faces_of(part, opened).await);
        }
        if opened && whole && !params.ahead {
            self.prepare(params.kind, rooms);
        }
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
        let people = people
            .into_iter()
            .zip(faces)
            .map(|(one, face)| UserRef {
                user_id: one.user_id,
                display_name: face.as_ref().and_then(|face| face.name.clone()),
                avatar_url: face.as_ref().and_then(|face| face.avatar.clone()),
            })
            .collect();
        Ok((people, !whole))
    }

    /// Who was active in `rooms` as the index says, the latest `most` of
    /// them. A question goes on when whoever asked stops waiting, and those
    /// who ask the same soon after have its answer.
    async fn ask_index(
        self: &Arc<Self>,
        kind: SuggestKind,
        rooms: &[String],
        most: Option<usize>,
    ) -> InIndex {
        let asked: Asked = (kind, rooms.to_vec(), most, self.search.revision());
        let mut told = {
            let mut kept = self.people.kept.lock().unwrap();
            if let Some((_, told)) = kept.asked.iter().find(|(before, _)| *before == asked) {
                told.clone()
            } else {
                let (tell, told) = watch::channel(None);
                kept.asked.push((asked.clone(), told.clone()));
                let active = self.clone();
                self.tasks.spawn_tracked(async move {
                    // A room picked for the index is in it encrypted or not.
                    let op = Op::People {
                        kind,
                        rooms: asked.1.clone(),
                        limit: most.map(|most| most as u32),
                    };
                    let answer = match active.search.run(op).await {
                        Ok(Reply::People(people)) => Ok(people),
                        Ok(_) => Err(super::search::unexpected()),
                        Err(error) => Err(error.into()),
                    };
                    let good = answer.is_ok();
                    tell.send_replace(Some(answer));
                    if good {
                        sleep(ANSWER_KEPT).await;
                    }
                    let mut kept = active.people.kept.lock().unwrap();
                    kept.asked.retain(|(before, _)| *before != asked);
                });
                told
            }
        };
        match told.wait_for(Option::is_some).await {
            Ok(answer) => answer.clone().expect("waited for"),
            Err(_) => Err(BackendError::internal("the account is closing")),
        }
    }

    /// Those the index told of and those of `rooms`, as far as these were
    /// read, the latest first.
    fn all_seen(
        &self,
        kind: SuggestKind,
        mut indexed: Vec<LastActive>,
        rooms: &[String],
    ) -> Vec<LastActive> {
        indexed.extend(self.active_in(kind, rooms));
        each_once(indexed)
    }

    /// Whether the index keeps what is said in the room, picked or not.
    fn in_index(&self, room_id: &str) -> bool {
        self.search.is_enabled()
            && RoomId::parse(room_id)
                .ok()
                .and_then(|room_id| self.client.get_room(&room_id))
                .is_some_and(|room| room.encryption_state().is_encrypted())
    }

    /// Reads the rooms of `rooms` that can add to the latest `most` people,
    /// `seen` among them, or all of them without `most`, and no more than
    /// `most_rooms`. Whether that was done before the patience ended; the
    /// rooms begun with are read on.
    async fn read_stored(
        self: &Arc<Self>,
        kind: SuggestKind,
        rooms: &[String],
        most: Option<usize>,
        seen: &[LastActive],
        patience: Patience,
        most_rooms: usize,
    ) -> bool {
        let mut unread = self.unread(rooms);
        unread.truncate(most_rooms);
        for part in unread.chunks(AT_ONCE) {
            if most.is_some_and(|most| self.enough(kind, rooms, most, seen, part[0].0)) {
                break;
            }
            if patience.wait(self.read_rooms(part)).await.is_none() {
                return false;
            }
        }
        true
    }

    /// Those of `rooms` whose stored events were not read yet, the latest
    /// message first, each with its time. Where that is not known, it is at
    /// most that of the rooms the homeserver puts before this one.
    fn unread(&self, rooms: &[String]) -> Vec<(u64, String)> {
        let mut unread: Vec<_> = {
            let kept = self.people.kept.lock().unwrap();
            let read = |room: &String| {
                kept.failed.contains(room) || kept.rooms.get(room).is_some_and(|room| room.read)
            };
            (rooms.iter().filter(|room| !read(room)))
                .map(|room| (None, None, room.clone()))
                .collect()
        };
        for (stamp, at, room) in &mut unread {
            if let Ok(room_id) = RoomId::parse(room.as_str())
                && let Some(room) = self.client.get_room(&room_id)
            {
                *stamp = room.recency_stamp();
                *at = room.latest_event_timestamp().map(|ts| u64::from(ts.0));
            }
        }
        unread.sort_by_key(|(stamp, at, _)| Reverse((*stamp, *at)));
        let mut before = u64::MAX;
        let mut unread: Vec<(u64, String)> = unread
            .into_iter()
            .map(|(_, at, room)| {
                before = before.min(at.unwrap_or(before));
                (at.unwrap_or(before), room)
            })
            .collect();
        unread.sort_by_key(|(at, _)| Reverse(*at));
        unread
    }

    /// Whether `most` people were active in `rooms` or `seen` after `left`,
    /// the latest message of the rooms not read. Reactions are not told by
    /// it: for them every room is read.
    fn enough(
        &self,
        kind: SuggestKind,
        rooms: &[String],
        most: usize,
        seen: &[LastActive],
        left: u64,
    ) -> bool {
        if kind == SuggestKind::ReactionSenders || left == u64::MAX {
            return false;
        }
        let kept = self.people.kept.lock().unwrap();
        let after: HashSet<&str> = rooms
            .iter()
            .filter_map(|room| kept.rooms.get(room)?.of(kind))
            .flatten()
            .map(|(user_id, ts)| (user_id.as_str(), *ts))
            .chain(seen.iter().map(|one| (one.user_id.as_str(), one.ts)))
            .filter(|(_, ts)| *ts > left)
            .map(|(user_id, _)| user_id)
            .collect();
        after.len() >= most
    }

    /// Reads the stored events of these rooms, each once however many wait
    /// for it. Someone who stops waiting does not stop it.
    async fn read_rooms(self: &Arc<Self>, rooms: &[(u64, String)]) {
        let mut read = self.people.read.subscribe();
        for (_, room) in rooms {
            {
                let mut kept = self.people.kept.lock().unwrap();
                if kept.rooms.get(room).is_some_and(|room| room.read)
                    || !kept.under_way.insert(room.clone())
                {
                    continue;
                }
            }
            let (active, room) = (self.clone(), room.clone());
            self.tasks.spawn_tracked(async move {
                let events = active.stored_events(&room).await;
                {
                    let mut kept = active.people.kept.lock().unwrap();
                    kept.under_way.remove(&room);
                    if let Some(events) = events {
                        let latest = kept.rooms.entry(room).or_default();
                        latest.read = true;
                        for event in events {
                            latest.note(&event);
                        }
                    } else {
                        kept.failed.insert(room);
                    }
                }
                active.people.read.send_replace(());
            });
        }
        loop {
            read.mark_unchanged();
            {
                let kept = self.people.kept.lock().unwrap();
                if !rooms.iter().any(|(_, room)| kept.under_way.contains(room)) {
                    return;
                }
            }
            if read.changed().await.is_err() {
                return;
            }
        }
    }

    /// Reads what a list left out, and the names of everyone, for the words
    /// typed next: a part at a time, behind everything else.
    fn prepare(self: &Arc<Self>, kind: SuggestKind, rooms: Vec<String>) {
        if std::mem::replace(&mut self.people.kept.lock().unwrap().preparing, true) {
            return;
        }
        let active = self.clone();
        self.tasks.spawn_tracked(async move {
            active.ready_people(kind, &rooms, None, usize::MAX).await;
            active.people.kept.lock().unwrap().preparing = false;
        });
    }

    /// Gets ready whom the first list of all rooms shows.
    pub(super) async fn ready_first_people(self: &Arc<Self>) {
        let rooms: Vec<String> = super::warm::recent_rooms(&self.client, usize::MAX)
            .iter()
            .map(ToString::to_string)
            .collect();
        self.ready_people(
            SuggestKind::Senders,
            &rooms,
            Some(READY_PEOPLE),
            READY_ROOMS,
        )
        .await;
    }

    /// Reads, a little at a time, what the latest `most` people of `rooms`
    /// are known by, or all of them, from so many rooms at most.
    async fn ready_people(
        self: &Arc<Self>,
        kind: SuggestKind,
        rooms: &[String],
        most: Option<usize>,
        most_rooms: usize,
    ) {
        let mut others = rooms.to_vec();
        others.retain(|room| !self.in_index(room));
        let asked = self.ask_index(kind, rooms, most);
        let Ok(indexed) = self.gently(asked).await else {
            return;
        };
        let mut unread = self.unread(&others);
        unread.truncate(most_rooms);
        for part in unread.chunks(QUIETLY) {
            if most.is_some_and(|most| self.enough(kind, &others, most, &indexed, part[0].0)) {
                break;
            }
            self.gently(self.read_rooms(part)).await;
        }
        let mut people = self.all_seen(kind, indexed, &others);
        people.truncate(most.unwrap_or(usize::MAX));
        for part in people.chunks(FIRST) {
            self.gently(self.faces_of(part, true)).await;
        }
    }

    /// Does a part of the work nobody waits for: only with the app in front
    /// and while the user does not write, and then rests for as long as it
    /// took, so that others have their turn.
    async fn gently<T>(&self, work: impl Future<Output = T>) -> T {
        self.until_in_front().await;
        self.after_foreground().await;
        let started = Instant::now();
        let done = work.await;
        sleep(started.elapsed()).await;
        done
    }

    /// Who was active in `rooms`, as far as their events were read.
    fn active_in(&self, kind: SuggestKind, rooms: &[String]) -> Vec<LastActive> {
        let kept = self.people.kept.lock().unwrap();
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
            patience_ms: None,
            ahead: false,
        };
        let found = active.search_suggest(params).await.unwrap();
        assert!(!found.partial, "all of it without a limit of time");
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
            came_encrypted: None,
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
        let all = || -> Vec<String> { rooms.iter().map(|room| (*room).to_owned()).collect() };
        let read = |room: &str| {
            let kept = active.people.kept.lock().unwrap();
            kept.rooms.get(room).is_some_and(|room| room.read)
        };

        let senders = SuggestKind::Senders;
        let rooms_read = async |kind, most| {
            let whole = Patience(None);
            assert!(
                active
                    .read_stored(kind, &all(), Some(most), &[], whole, usize::MAX)
                    .await
            );
        };
        rooms_read(senders, 2).await;
        assert!(
            new.iter().all(|room| read(room)) && !read(old),
            "two were active after the last of the old one"
        );
        rooms_read(senders, 3).await;
        assert!(read(old), "a third is only there");

        active.people.forget();
        rooms_read(SuggestKind::ReactionSenders, 2).await;
        assert!(read(old), "a reaction can be later than any message");

        active.people.forget();
        assert_eq!(asked(&active, senders, rooms, "").await.len(), 3);
        prepared(&active).await;
        assert!(rooms.iter().all(|room| read(room)));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An answer that may not wait has what is known and says that it is not
    /// all; asked again it has more, until it is whole. Nobody asking again,
    /// no more is read than was begun with. What is read after the start is
    /// bounded as well.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_comes_in_parts_and_reads_only_what_is_asked_for() {
        let rooms: &'static [&'static str] = (0..3 * AT_ONCE)
            .map(|n| &*format!("!r{n}:example.org").leak())
            .collect::<Vec<_>>()
            .leak();
        let (account, active, dir, _) = in_rooms(rooms).await;
        // Each room someone of its own, the first the latest.
        let user = |n: usize| format!("@user{n}:example.org");
        for (n, room) in rooms.iter().enumerate() {
            let ts = 1_000 - n as u64;
            store_events(&active, room, vec![vec![message(&user(n), ts)]]).await;
            store_names(&active, room, &[(user(n), format!("Person {n}"))]).await;
            latest_at(&active, room, ts).await;
        }
        let all: Vec<String> = rooms.iter().map(|room| (*room).to_owned()).collect();
        let read = || {
            let kept = active.people.kept.lock().unwrap();
            assert!(kept.under_way.len() <= AT_ONCE, "too many at once");
            (0..rooms.len())
                .filter(|n| kept.rooms.get(rooms[*n]).is_some_and(|room| room.read))
                .collect::<Vec<_>>()
        };
        let ask = async |query: &str, patience_ms| {
            let params = SuggestParams {
                kind: SuggestKind::Senders,
                rooms: all.clone(),
                query: query.to_owned(),
                limit: 100,
                patience_ms: Some(patience_ms),
                ahead: false,
            };
            active.search_suggest(params).await.unwrap()
        };
        let idle = async || {
            while !active.people.kept.lock().unwrap().under_way.is_empty() {
                sleep(Duration::from_millis(1)).await;
            }
        };

        assert!(ask("", 0).await.partial);
        idle().await;
        assert_eq!(read(), (0..AT_ONCE).collect::<Vec<_>>(), "the latest rooms");
        sleep(Duration::from_millis(50)).await;
        assert_eq!(read().len(), AT_ONCE, "nobody asked again");

        let mut shown = 0;
        let mut asks = 0;
        let last = loop {
            let answer = ask("", 0).await;
            assert!(answer.items.len() >= shown, "a part takes nothing away");
            shown = answer.items.len();
            if !answer.partial {
                break answer;
            }
            idle().await;
            asks += 1;
            assert!(asks <= 3, "each time it has more");
        };
        assert_eq!(
            last.items,
            (0..rooms.len()).map(user).collect::<Vec<_>>(),
            "in the end all, the latest first"
        );
        let names = last.people.unwrap();
        assert_eq!(names[20].display_name.as_deref(), Some("Person 20"));

        // Words typed before everything was read are answered in parts too.
        prepared(&active).await;
        active.people.forget();
        let oldest = format!("person {}", rooms.len() - 1);
        assert!(ask(&oldest, 0).await.partial);
        assert_eq!(ask(&oldest, 10_000).await.items, [user(rooms.len() - 1)]);

        idle().await;
        active.people.forget();
        let some = Some(100);
        active
            .ready_people(SuggestKind::Senders, &all, some, 4)
            .await;
        assert_eq!(read(), [0, 1, 2, 3], "after the start only a few");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Right after the start the index can take seconds to answer: those in
    /// the other rooms are told meanwhile, and it is asked only once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_index_that_takes_its_time_holds_nobody_back() {
        let (account, active, dir, _) = in_rooms(&[HALL, YARD]).await;
        store_events(&active, YARD, vec![vec![message(BO, 1)]]).await;
        let rooms = vec![HALL.to_owned(), YARD.to_owned()];
        let (tell, told) = watch::channel(None);
        let asked = (
            SuggestKind::Senders,
            rooms.clone(),
            Some(100),
            active.search.revision(),
        );
        let slow = || (asked.clone(), told.clone());
        active.people.kept.lock().unwrap().asked.push(slow());
        let ask = async |patience_ms| {
            let params = SuggestParams {
                kind: SuggestKind::Senders,
                rooms: rooms.clone(),
                query: String::new(),
                limit: 100,
                patience_ms: Some(patience_ms),
                ahead: false,
            };
            active.search_suggest(params).await.unwrap()
        };
        let first = ask(200).await;
        assert!(first.partial);
        assert_eq!(first.items, [BO]);
        assert_eq!(active.people.kept.lock().unwrap().asked.len(), 1);

        tell.send_replace(Some(Ok(vec![LastActive {
            user_id: ANN.to_owned(),
            room_id: HALL.to_owned(),
            ts: 5,
        }])));
        let all = ask(10_000).await;
        assert!(!all.partial);
        assert_eq!(all.items, [ANN, BO]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// How long the answer takes with 8,000 people and 1,000 rooms of 500
    /// messages each: 700 out of the index, 200 in it, 100 with nothing said.
    /// Run by hand: `cargo test --release -p dirac-core --lib people_of_many_rooms -- --ignored --nocapture`.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "a measurement"]
    async fn people_of_many_rooms_cost() {
        const EVENTS: usize = 500;
        let rooms: &'static [&'static str] = (0..1_000)
            .map(|n| &*format!("!r{n}:example.org").leak())
            .collect::<Vec<_>>()
            .leak();
        let (account, active, dir, _) = in_rooms(rooms).await;
        // Thirty people write in each room, some of them in many.
        let user = |at: usize, k: usize| match k % 30 {
            k @ 0..5 => format!("@user{}:example.org", (at * 3 + k) % 200),
            k => format!("@user{}:example.org", (at * 25 + k * 7) % 8_000),
        };
        let seen = active.search.seen();
        for (at, room) in rooms.iter().enumerate() {
            let names: Vec<_> = (0..30)
                .map(|k| (user(at, k), format!("Person {}", user(at, k))))
                .collect();
            store_names(&active, room, &names).await;
            // An hour between two messages, and forty minutes from the
            // latest of a room to that of the next.
            let ts = |k: usize| (3_000_000 - at * 40 - (EVENTS - k) * 60) as u64 * 60_000;
            match at * 617 % 10 {
                0..7 => {
                    let events: Vec<_> =
                        (0..EVENTS).map(|k| message(&user(at, k), ts(k))).collect();
                    let parts = events.chunks(128).map(<[_]>::to_vec).collect();
                    store_events(&active, room, parts).await;
                    latest_at(&active, room, ts(EVENTS - 1)).await;
                }
                7..9 => {
                    let changes = (0..EVENTS)
                        .map(|k| match written(at * EVENTS + k, room, user(at, k)) {
                            Change::Message(said) => Change::Message(Message { ts: ts(k), ..said }),
                            change => change,
                        })
                        .collect();
                    let search = &active.search;
                    assert!(
                        search
                            .apply(changes, Vec::new(), None, Vec::new(), seen, None)
                            .await
                    );
                }
                _ => {}
            }
        }
        let ask = async |what: &str, kind, query: &str| {
            let started = std::time::Instant::now();
            let found = asked(&active, kind, rooms, query).await;
            eprintln!("{what}: {:?}, {} found", started.elapsed(), found.len());
        };
        for kind in [
            SuggestKind::Senders,
            SuggestKind::Mentioned,
            SuggestKind::ReactionSenders,
        ] {
            for _ in 0..3 {
                prepared(&active).await;
                active.people.forget();
                ask(&format!("{kind:?}, nothing kept"), kind, "").await;
            }
        }
        for query in ["person @user77", "nobody", "@user99:example.org"] {
            prepared(&active).await;
            active.people.forget();
            ask(
                &format!("{query:?}, nothing kept"),
                SuggestKind::Senders,
                query,
            )
            .await;
        }
        ask("the first list", SuggestKind::Senders, "").await;
        let started = std::time::Instant::now();
        prepared(&active).await;
        eprintln!("the rest behind it: {:?}", started.elapsed());
        for query in ["", "person @user77", "nobody"] {
            ask(&format!("{query:?}, all kept"), SuggestKind::Senders, query).await;
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
