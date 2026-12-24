//! What the rooms' timelines told of their members and the stored members
//! lack. Some homeservers send a membership or a new name in the timeline
//! only, without the state that goes with it, and the SDK keeps state alone:
//! such an event is kept here, in memory, until the stored member is another
//! one, and whoever shows a member asks here first ([`Active::members_now`],
//! [`Active::member_now`]). Nothing is asked of the homeserver for it.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use dirac_protocol::rooms::{Member, Membership};
use matrix_sdk::{
    Room, RoomMemberships,
    deserialized_responses::{RawAnySyncOrStrippedState, TimelineEvent},
    room::RoomMember,
    ruma::{
        OwnedEventId, OwnedRoomId, OwnedUserId, RoomId, UserId,
        events::{AnySyncTimelineEvent, room::member::MembershipState},
        serde::Raw,
        time::Instant,
    },
    sync::{JoinedRoomUpdate, RoomUpdates, State},
};
use serde_json::Value;
use tokio::sync::broadcast;

use super::{
    Active,
    room::{member, power_level, shown_membership},
};
use crate::{
    error::{Context, Result},
    util::raw_value,
};

/// The most members kept of all rooms. Past it no other is taken: the lists
/// that lack them are marked missing, and come again.
const MOST_TOLD: usize = 5000;

/// A member event as a room's timeline showed it.
#[derive(Clone, Debug, serde::Deserialize)]
struct MemberEvent {
    sender: OwnedUserId,
    #[serde(default)]
    origin_server_ts: Option<u64>,
    content: MemberContent,
}

#[derive(Clone, Debug, serde::Deserialize)]
struct MemberContent {
    membership: MembershipState,
    #[serde(default)]
    displayname: Option<String>,
    #[serde(default)]
    avatar_url: Option<String>,
}

impl MemberEvent {
    /// The name and the picture of the member it is about. One who left keeps
    /// those they had (`stored`): their last event has none.
    fn profile(&self, stored: Option<&RoomMember>) -> (Option<String>, Option<String>) {
        let MemberContent {
            membership,
            displayname,
            avatar_url,
        } = &self.content;
        let gone = matches!(membership, MembershipState::Leave | MembershipState::Ban);
        let had = stored.filter(|_| gone);
        let name = || had.and_then(|had| had.display_name().map(str::to_owned));
        let picture = || had.and_then(|had| had.avatar_url().map(|url| url.to_string()));
        (
            displayname.clone().or_else(name),
            avatar_url.clone().or_else(picture),
        )
    }

    /// Whether it says of the member what the stored event does, since when
    /// included.
    fn says_the_same(&self, stored: &RoomMember) -> bool {
        let (name, picture) = self.profile(Some(stored));
        *stored.membership() == self.content.membership
            && stored.event().origin_server_ts().map(|ts| u64::from(ts.0)) == self.origin_server_ts
            && stored.display_name() == name.as_deref()
            && stored.avatar_url().map(|url| url.as_str()) == picture.as_deref()
            && stored.event().sender() == &*self.sender
    }
}

impl MemberEvent {
    /// Whether someone is stored as gone who came, by this, no later: they
    /// left since. A list may have told that before a sync told this.
    fn is_over(&self, stored: &RoomMember) -> bool {
        let gone = |membership: &MembershipState| {
            matches!(membership, MembershipState::Leave | MembershipState::Ban)
        };
        let since = stored.event().origin_server_ts().map(|ts| u64::from(ts.0));
        gone(stored.membership())
            && !gone(&self.content.membership)
            && self.origin_server_ts <= since
    }
}

/// The last member event of each user among `events`, in timeline order: an
/// earlier one in the same batch is no longer the user's state.
fn last_member_events(
    events: &[TimelineEvent],
) -> HashMap<OwnedUserId, (MemberEvent, Raw<AnySyncTimelineEvent>)> {
    #[derive(serde::Deserialize)]
    struct Event {
        #[serde(rename = "type")]
        event_type: String,
        state_key: OwnedUserId,
        #[serde(flatten)]
        member: MemberEvent,
    }

    let mut last = HashMap::new();
    for event in events {
        // Anything that is not a member event with a user as its key fails
        // to parse as one.
        let Ok(parsed) = serde_json::from_str::<Event>(event.raw().json().get()) else {
            continue;
        };
        if parsed.event_type == "m.room.member" {
            last.insert(parsed.state_key, (parsed.member, event.raw().clone()));
        }
    }
    last
}

/// A member as the timeline told last.
#[derive(Debug)]
struct Told {
    event: MemberEvent,
    raw: Raw<AnySyncTimelineEvent>,
    /// The member event that was stored when this one came. It stands for as
    /// long as that one is: any other the store has since came later, with a
    /// sync's state or a list. Clocks are not compared, as another
    /// homeserver's says what it likes, except where the stored one says that
    /// they are gone ([`MemberEvent::is_over`]).
    over: Option<OwnedEventId>,
    at: Instant,
}

/// The room's members the timeline told of, by their IDs.
type ToldInRoom = HashMap<OwnedUserId, Arc<Told>>;

pub(crate) struct MembersTold {
    rooms: Mutex<HashMap<OwnedRoomId, ToldInRoom>>,
    /// The last event taken in of each room: what a later timeline has up to
    /// it is told again, and may be long over.
    newest: Mutex<HashMap<OwnedRoomId, OwnedEventId>>,
    /// Of whom what is told changed.
    changed: broadcast::Sender<Changed>,
    /// How often the members of a room were read ([`Active::members_now`]).
    #[cfg(test)]
    pub(super) read: std::sync::atomic::AtomicUsize,
}

/// In one room, the members of whom what is told changed.
#[derive(Clone, Debug)]
pub(super) struct Changed {
    pub(super) room_id: OwnedRoomId,
    pub(super) users: Vec<OwnedUserId>,
}

impl Default for MembersTold {
    fn default() -> Self {
        Self {
            rooms: Default::default(),
            newest: Default::default(),
            // One sync after an absence tells of hundreds of rooms. Whoever
            // misses one has to look at every room of the account.
            changed: broadcast::channel(1024).0,
            #[cfg(test)]
            read: Default::default(),
        }
    }
}

impl MembersTold {
    pub(super) fn subscribe(&self) -> broadcast::Receiver<Changed> {
        self.changed.subscribe()
    }

    fn in_room(&self, room_id: &RoomId) -> ToldInRoom {
        let rooms = self.rooms.lock().unwrap();
        rooms.get(room_id).cloned().unwrap_or_default()
    }

    /// A whole list of the room's members, asked for at `asked`, is stored:
    /// it has what was told before.
    pub(super) fn listed(&self, room_id: &RoomId, asked: Instant) {
        if let Some(told) = self.rooms.lock().unwrap().get_mut(room_id) {
            told.retain(|_, told| told.at > asked);
        }
    }

    pub(super) fn forget(&self, room_id: &RoomId) {
        self.rooms.lock().unwrap().remove(room_id);
        self.newest.lock().unwrap().remove(room_id);
    }

    /// The events of the room's timeline that were not taken in before.
    fn new_events<'a>(&self, room_id: &RoomId, events: &'a [TimelineEvent]) -> &'a [TimelineEvent] {
        let mut newest = self.newest.lock().unwrap();
        let known = newest
            .get(room_id)
            .and_then(|known| events.iter().rposition(|e| e.event_id() == Some(known)));
        if let Some(last) = events.iter().rev().find_map(TimelineEvent::event_id) {
            newest.insert(room_id.to_owned(), last.to_owned());
        }
        &events[known.map_or(0, |known| known + 1)..]
    }

    /// What was told of the user, where the member event `stored` is the one
    /// stored of them.
    fn of(&self, room_id: &RoomId, user_id: &UserId, stored: Option<&str>) -> Option<Arc<Told>> {
        let rooms = self.rooms.lock().unwrap();
        let told = rooms.get(room_id)?.get(user_id)?;
        (told.over.as_deref().map(|id| id.as_str()) == stored).then(|| told.clone())
    }

    /// The name the user's member event has now, where the room's `stored`
    /// one is this one.
    pub(super) fn name(
        &self,
        room_id: &RoomId,
        user_id: &UserId,
        stored: Option<&str>,
    ) -> Option<Option<String>> {
        let told = self.of(room_id, user_id, stored)?;
        Some(told.event.content.displayname.clone())
    }

    /// Of the room's `stored` member events and what was told since: the
    /// membership each member has now, and since when.
    pub(super) fn memberships(
        &self,
        room_id: &RoomId,
        stored: &[RawAnySyncOrStrippedState],
    ) -> HashMap<OwnedUserId, (MembershipState, Option<u64>)> {
        #[derive(serde::Deserialize)]
        struct Stored {
            state_key: OwnedUserId,
            #[serde(default)]
            event_id: Option<OwnedEventId>,
            #[serde(default)]
            origin_server_ts: Option<u64>,
            content: Content,
        }
        #[derive(serde::Deserialize)]
        struct Content {
            membership: MembershipState,
        }

        let mut told = self.in_room(room_id);
        let mut now = HashMap::with_capacity(stored.len());
        for event in stored {
            let json = match event {
                RawAnySyncOrStrippedState::Sync(raw) => raw.json(),
                RawAnySyncOrStrippedState::Stripped(raw) => raw.json(),
            };
            let Ok(member) = serde_json::from_str::<Stored>(json.get()) else {
                continue;
            };
            let told = told
                .remove(&member.state_key)
                .filter(|told| told.over == member.event_id);
            let membership = match told {
                Some(told) => (
                    told.event.content.membership.clone(),
                    told.event.origin_server_ts,
                ),
                None => (member.content.membership, member.origin_server_ts),
            };
            now.insert(member.state_key, membership);
        }
        for (user_id, told) in told {
            if told.over.is_none() {
                let MemberEvent {
                    content,
                    origin_server_ts,
                    ..
                } = &told.event;
                now.insert(user_id, (content.membership.clone(), *origin_server_ts));
            }
        }
        now
    }

    /// The room's member events as they are now, of the `stored` ones and what
    /// was told since; of `user` alone, if given.
    pub(super) fn events(
        &self,
        room_id: &RoomId,
        mut stored: Vec<Value>,
        user: Option<&str>,
    ) -> Vec<Value> {
        let text = |event: &Value, key: &str| Some(event.get(key)?.as_str()?.to_owned());
        let told_here = self.in_room(room_id);
        if told_here.is_empty() {
            return stored;
        }
        let places: HashMap<String, usize> = stored
            .iter()
            .enumerate()
            .filter_map(|(at, event)| Some((text(event, "state_key")?, at)))
            .collect();
        for (user_id, told) in told_here {
            if user.is_some_and(|user| user != user_id.as_str()) {
                continue;
            }
            let at = places.get(user_id.as_str()).copied();
            let over = at.and_then(|at| text(&stored[at], "event_id"));
            if over.as_deref() != told.over.as_deref().map(|id| id.as_str()) {
                continue;
            }
            let Some(event) = raw_value(&told.raw) else {
                continue;
            };
            match at {
                Some(at) => stored[at] = event,
                None => stored.push(event),
            }
        }
        stored
    }

    /// Takes in what a sync brought of the room, and says of whom what is
    /// told changed.
    async fn take_in(&self, room: &Room, update: &JoinedRoomUpdate) -> Vec<OwnedUserId> {
        let room_id = room.room_id();
        let mut last = last_member_events(self.new_events(room_id, &update.timeline.events));
        let mut changed = Vec::new();
        // State that came along is stored already, and what counts.
        let (State::Before(state) | State::After(state)) = &update.state;
        for event in state {
            if event.get_field::<String>("type").ok().flatten().as_deref() == Some("m.room.member")
                && let Ok(Some(user)) = event.get_field::<OwnedUserId>("state_key")
            {
                last.remove(&user);
                let mut rooms = self.rooms.lock().unwrap();
                if let Some(told) = rooms.get_mut(room_id)
                    && told.remove(&user).is_some()
                {
                    changed.push(user);
                }
            }
        }
        for (user_id, (event, raw)) in last {
            let stored = room.get_member_no_sync(&user_id).await.ok().flatten();
            let news = stored
                .as_ref()
                .is_none_or(|stored| !event.says_the_same(stored) && !event.is_over(stored));
            let over = stored.and_then(|stored| stored.event().event_id().map(ToOwned::to_owned));
            let mut rooms = self.rooms.lock().unwrap();
            if !news {
                if let Some(told) = rooms.get_mut(room_id)
                    && told.remove(&user_id).is_some()
                {
                    changed.push(user_id);
                }
                continue;
            }
            let full = rooms.values().map(HashMap::len).sum::<usize>() >= MOST_TOLD;
            let told = rooms.entry(room_id.to_owned()).or_default();
            if full && !told.contains_key(&user_id) {
                drop(rooms);
                room.mark_members_missing();
                continue;
            }
            let at = Instant::now();
            told.insert(
                user_id.clone(),
                Arc::new(Told {
                    event,
                    raw,
                    over,
                    at,
                }),
            );
            changed.push(user_id);
        }
        if !changed.is_empty() {
            let _ = self.changed.send(Changed {
                room_id: room_id.to_owned(),
                users: changed.clone(),
            });
        }
        changed
    }
}

/// Takes in what every sync tells of the members of any room.
pub(super) async fn members_told_task(
    active: Arc<Active>,
    mut updates: broadcast::Receiver<Arc<RoomUpdates>>,
) {
    loop {
        match updates.recv().await {
            Ok(updates) => {
                for room_id in updates.left.keys() {
                    active.members_told.forget(room_id);
                    active.member_fetches.left(room_id);
                }
                for (room_id, update) in &updates.joined {
                    let Some(room) = active.client.get_room(room_id) else {
                        continue;
                    };
                    let changed = active.members_told.take_in(&room, update).await;
                    if changed.contains(&active.user_id) {
                        // Read, and counted by, before this was taken in.
                        active.book.renamed_in(room_id);
                    }
                }
            }
            // The SDK marked the lists missing that lack what was missed.
            Err(broadcast::error::RecvError::Lagged(_)) => {}
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// One member of a room, as it is now.
pub(super) struct MemberNow {
    pub(super) event_id: Option<OwnedEventId>,
    pub(super) membership: MembershipState,
    pub(super) display_name: Option<String>,
    pub(super) avatar_url: Option<String>,
}

impl Active {
    /// The room's members, whatever their membership, as far as this device
    /// knows them: the stored ones, with what the timeline told since.
    pub(super) async fn members_now(&self, room: &Room) -> Result<Vec<Member>> {
        #[cfg(test)]
        let _ = (self.members_told.read).fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let stored = room
            .members_no_sync(RoomMemberships::all())
            .await
            .context("loading members")?;
        let mut members: Vec<Member> = stored.iter().map(member).collect();
        let told = self.members_told.in_room(room.room_id());
        if told.is_empty() {
            return Ok(members);
        }
        let levels = room.power_levels_or_default().await;
        // Both can be thousands: each member is looked up, not looked for.
        let at: HashMap<&UserId, usize> = stored
            .iter()
            .enumerate()
            .map(|(at, member)| (member.user_id(), at))
            .collect();
        let mut names = HashSet::new();
        for (user_id, told) in told {
            let of_theirs = at.get(&*user_id).copied();
            if of_theirs.and_then(|at| stored[at].event().event_id()) != told.over.as_deref() {
                continue;
            }
            let MemberEvent {
                sender,
                origin_server_ts,
                content,
            } = &told.event;
            let (display_name, avatar_url) = told.event.profile(of_theirs.map(|at| &stored[at]));
            let ignored = match of_theirs {
                Some(at) => members[at].ignored,
                None => room.client().is_user_ignored(&user_id).await,
            };
            let now = Member {
                user_id: user_id.to_string(),
                display_name,
                avatar_url,
                membership: shown_membership(&content.membership),
                power_level: power_level(levels.for_user(&user_id)),
                name_ambiguous: false,
                ignored,
                changed_by: (*sender != user_id).then(|| sender.to_string()),
                membership_ts: *origin_server_ts,
            };
            names.extend(now.display_name.clone());
            match of_theirs {
                Some(at) => members[at] = now,
                None => members.push(now),
            }
        }
        // Two of one name are told apart by their IDs.
        let named = |member: &Member| {
            let here = matches!(member.membership, Membership::Joined | Membership::Invited);
            names.get(member.display_name.as_ref().filter(|_| here)?)
        };
        let mut times: HashMap<&String, usize> = HashMap::new();
        for name in members.iter().filter_map(named) {
            *times.entry(name).or_default() += 1;
        }
        for member in &mut members {
            if let Some(name) = named(member) {
                member.name_ambiguous = times[name] > 1;
            }
        }
        Ok(members)
    }

    /// One member of the room, as [`Active::members_now`] has them.
    pub(super) async fn member_now(&self, room: &Room, user_id: &UserId) -> Option<MemberNow> {
        let stored = room.get_member_no_sync(user_id).await.ok().flatten();
        let over = stored.as_ref().and_then(|stored| stored.event().event_id());
        if let Some(told) =
            self.members_told
                .of(room.room_id(), user_id, over.map(|id| id.as_str()))
        {
            let (display_name, avatar_url) = told.event.profile(stored.as_ref());
            return Some(MemberNow {
                event_id: told.raw.get_field("event_id").ok().flatten(),
                membership: told.event.content.membership.clone(),
                display_name,
                avatar_url,
            });
        }
        stored.map(|stored| MemberNow {
            event_id: stored.event().event_id().map(ToOwned::to_owned),
            membership: stored.membership().clone(),
            display_name: stored.display_name().map(str::to_owned),
            avatar_url: stored.avatar_url().map(|url| url.to_string()),
        })
    }
}

#[cfg(test)]
pub(super) mod tests {
    use dirac_protocol::rooms::GetStateParams;
    use matrix_sdk::ruma::api::client::sync::sync_events::msc4186 as http;
    use serde_json::json;

    use super::*;

    /// A change of name keeps the membership but replaces the member event:
    /// the event the list must hold is the last of the user in the batch, and
    /// a membership alone does not tell it apart from the one stored.
    #[test]
    fn the_last_member_event_of_each_user_is_the_one_the_list_must_hold() {
        let member = |id: &str, user: &str, name: &str| {
            TimelineEvent::from_plaintext(
                Raw::from_json_string(
                    json!({
                        "type": "m.room.member",
                        "event_id": id,
                        "sender": user,
                        "state_key": user,
                        "origin_server_ts": 1,
                        "content": { "membership": "join", "displayname": name },
                    })
                    .to_string(),
                )
                .unwrap(),
            )
        };
        let message = TimelineEvent::from_plaintext(
            Raw::from_json_string(
                json!({
                    "type": "m.room.message",
                    "event_id": "$said",
                    "sender": "@alex:example.org",
                    "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": "x" },
                })
                .to_string(),
            )
            .unwrap(),
        );
        let last = last_member_events(&[
            member("$first", "@alex:example.org", "Alex"),
            message,
            member("$renamed", "@alex:example.org", "Alexandra"),
            member("$sam", "@sam:example.org", "Sam"),
        ]);
        assert_eq!(last.len(), 2);
        let name = |user: &str| {
            last[&*UserId::parse(user).unwrap()]
                .0
                .content
                .displayname
                .clone()
        };
        assert_eq!(name("@alex:example.org").as_deref(), Some("Alexandra"));
        assert_eq!(name("@sam:example.org").as_deref(), Some("Sam"));
    }

    pub(crate) const HALL: &str = "!hall:example.org";
    pub(crate) const ANN: &str = "@ann:example.org";

    pub(crate) fn ann(event_id: &str, name: &str, membership: &str, ts: u64) -> Value {
        json!({
            "type": "m.room.member", "event_id": event_id, "room_id": HALL,
            "sender": ANN, "state_key": ANN, "origin_server_ts": ts,
            "content": { "membership": membership, "displayname": name },
        })
    }

    /// The account's own member event, which it looks for by itself.
    pub(crate) fn me() -> Value {
        const ME: &str = "@me:example.org";
        json!({
            "type": "m.room.member", "event_id": "$me", "room_id": HALL,
            "sender": ME, "state_key": ME, "origin_server_ts": 1,
            "content": { "membership": "join", "displayname": "Me" },
        })
    }

    pub(crate) async fn sync(active: &Active, timeline: &[Value], state: &[Value], limited: bool) {
        synced(active, timeline, state, limited, None).await;
    }

    /// The same by a request sent just now, after any member list came.
    pub(crate) async fn sync_now(active: &Active, timeline: &[Value], state: &[Value]) {
        let sent_at = active.client.own_membership_ticket();
        synced(active, timeline, state, false, Some(sent_at)).await;
    }

    async fn synced(
        active: &Active,
        timeline: &[Value],
        state: &[Value],
        limited: bool,
        sent_at: Option<matrix_sdk_base::MembershipTicket>,
    ) {
        fn raw<T>(events: &[Value]) -> Vec<Raw<T>> {
            events
                .iter()
                .map(|event| Raw::new(event).unwrap().cast_unchecked())
                .collect()
        }
        let mut room = http::response::Room::new();
        room.timeline = raw(timeline);
        room.required_state = raw(state);
        room.limited = limited;
        let mut response = http::Response::new("1".to_owned());
        response.rooms.insert(RoomId::parse(HALL).unwrap(), room);
        active
            .client
            .process_sliding_sync_sent_at_test_helper(&response, &Default::default(), sent_at)
            .await
            .unwrap();
    }

    /// One device of Ann's in the room's call, for so long from now.
    pub(crate) fn in_call(expires_in: u64) -> Value {
        const EXPIRES: u64 = 14_400_000;
        json!({
            "type": crate::account::membership::MEMBERSHIP, "event_id": "$call", "sender": ANN,
            "state_key": format!("_{ANN}_PHONE_m.call"),
            "origin_server_ts": crate::util::now_ms() + expires_in - EXPIRES,
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room", "device_id": "PHONE",
                "expires": EXPIRES,
                "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                "foci_preferred": [],
            },
        })
    }

    /// Whoever was removed is out of the call at once, also where the timeline
    /// alone told it, and one who came back is in it again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_member_removed_is_out_of_the_call_at_once() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let devices = async || {
            super::super::call_members::devices_in(&room, &active.members_told)
                .await
                .unwrap()
                .len()
        };
        let state = [ann("$ann", "Ann", "join", 1), in_call(3_600_000)];
        sync(&active, &[], &state, false).await;
        assert_eq!(devices().await, 1);

        let mut changed = active.members_told.subscribe();
        let events = [("leave", 0), ("join", 1), ("ban", 0), ("join", 1)];
        for (n, (membership, left)) in events.into_iter().enumerate() {
            let event = ann(&format!("$now{n}"), "Ann", membership, 2 + n as u64);
            sync(&active, &[event], &[], false).await;
            matrix_sdk::timeout::timeout(changed.recv(), std::time::Duration::from_secs(5))
                .await
                .expect("told")
                .unwrap();
            assert_eq!(devices().await, left, "{membership}");
        }

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The first sync after an absence brings many rooms at once: whoever
    /// follows what is told hears of each, and none is missed.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sync_of_many_rooms_tells_of_each() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let ids: Vec<OwnedRoomId> = (0..300)
            .map(|n| RoomId::parse(format!("!room{n}:example.org")).unwrap())
            .collect();
        let mut response = http::Response::new("1".to_owned());
        for room_id in &ids {
            let mut room = http::response::Room::new();
            room.required_state = vec![Raw::new(&me()).unwrap().cast_unchecked()];
            response.rooms.insert(room_id.clone(), room);
        }
        active
            .client
            .process_sliding_sync_test_helper(&response, &Default::default())
            .await
            .unwrap();

        let told = MembersTold::default();
        let mut changed = told.subscribe();
        for room_id in &ids {
            let room = active.client.get_room(room_id).expect("joined");
            let join = Raw::new(&ann("$join", "Ann", "join", 2)).unwrap();
            let mut update = JoinedRoomUpdate::default();
            update.timeline.events = vec![TimelineEvent::from_plaintext(join.cast_unchecked())];
            told.take_in(&room, &update).await;
        }
        for room_id in &ids {
            assert_eq!(&changed.try_recv().expect("told").room_id, room_id);
        }

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The account's own new name in a room counts for the rules where the
    /// timeline alone told it, also when the old one was read just before.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_rules_read_the_name_the_timeline_told() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let named = |id: &str, name: &str| {
            let mut event = me();
            event["event_id"] = id.into();
            event["content"]["displayname"] = name.into();
            event
        };
        let matcher = &active.book.matcher;
        sync(&active, &[], &[named("$first", "Hugo")], false).await;
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        let reads = async |name: &str| {
            loop {
                let now = matcher.name_in_room(&room).await;
                if now.as_deref() == Some(name) {
                    break;
                }
                assert!(Instant::now() < deadline, "{now:?}, not {name}");
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(10)).await;
            }
        };
        reads("Hugo").await;
        sync(&active, &[named("$second", "Ines")], &[], false).await;
        reads("Ines").await;

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The other person of a direct chat is the one in it now, also where the
    /// timeline alone told who left and who came.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_partner_of_a_direct_chat_is_the_one_there_now() {
        const BOB: &str = "@bob:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let partner = async || crate::account::rooms::dm_partner(&room, &active.members_told).await;
        sync(&active, &[], &[me(), ann("$ann", "Ann", "join", 1)], false).await;
        assert_eq!(partner().await.as_deref(), Some(ANN));

        let mut changed = active.members_told.subscribe();
        let bob = json!({
            "type": "m.room.member", "event_id": "$bob", "room_id": HALL,
            "sender": BOB, "state_key": BOB, "origin_server_ts": 3,
            "content": { "membership": "join" },
        });
        let left = ann("$left", "Ann", "leave", 2);
        sync(&active, &[left, bob], &[], false).await;
        matrix_sdk::timeout::timeout(changed.recv(), std::time::Duration::from_secs(5))
            .await
            .expect("told")
            .unwrap();
        assert_eq!(partner().await.as_deref(), Some(BOB));

        // Both are there, since the same moment: always the same one.
        let back = ann("$back", "Ann", "join", 3);
        sync(&active, &[back], &[], false).await;
        matrix_sdk::timeout::timeout(changed.recv(), std::time::Duration::from_secs(5))
            .await
            .expect("told")
            .unwrap();
        for _ in 0..20 {
            assert_eq!(partner().await.as_deref(), Some(ANN));
        }

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A join that is over does not bring back one who left since: neither
    /// told again with the start of a later timeline, nor taken in only after
    /// the leave was stored. A later one does.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_earlier_join_does_not_undo_a_leave() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let ann_id = UserId::parse(ANN).unwrap();
        let is = async |what: &str, membership: MembershipState| {
            let now = active.member_now(&room, &ann_id).await.expect("known");
            assert_eq!(now.membership, membership, "{what}");
        };
        // Taken in here by hand, so that each is before what follows.
        let told = MembersTold::default();
        let update = |timeline: &[Value], state: &[Value]| JoinedRoomUpdate {
            timeline: matrix_sdk::sync::Timeline {
                limited: false,
                prev_batch: None,
                events: timeline
                    .iter()
                    .map(|event| {
                        TimelineEvent::from_plaintext(Raw::new(event).unwrap().cast_unchecked())
                    })
                    .collect(),
            },
            state: State::Before(
                state
                    .iter()
                    .map(|event| Raw::new(event).unwrap().cast_unchecked())
                    .collect(),
            ),
            ..Default::default()
        };
        let known = async || {
            let stored = room.get_member_no_sync(&ann_id).await.unwrap();
            let over = stored.as_ref().and_then(|stored| stored.event().event_id());
            told.of(&hall, &ann_id, over.map(|id| id.as_str()))
                .map(|told| told.event.content.membership.clone())
        };
        let join = ann("$join", "Ann", "join", 10);
        let left = ann("$left", "Ann", "leave", 20);
        // Of another server, whose clock runs ahead.
        let ahead = ann("$ahead", "Ann", "join", 90);

        // The update that told the join is taken in after the leave came.
        sync(&active, &[], std::slice::from_ref(&left), false).await;
        told.take_in(&room, &update(std::slice::from_ref(&join), &[]))
            .await;
        assert_eq!(known().await, None, "queued");

        // The repeated start of a timeline, whatever its clock says.
        told.take_in(&room, &update(std::slice::from_ref(&ahead), &[]))
            .await;
        assert_eq!(known().await, Some(MembershipState::Join));
        // The leave comes as state alone: what was told before is over.
        told.take_in(&room, &update(&[], std::slice::from_ref(&left)))
            .await;
        assert_eq!(known().await, None, "left since");
        let said = json!({
            "type": "m.room.message", "event_id": "$said", "sender": "@me:example.org",
            "origin_server_ts": 95, "content": { "msgtype": "m.text", "body": "x" },
        });
        told.take_in(&room, &update(&[ahead, said], &[])).await;
        assert_eq!(known().await, None, "told again");

        // They came again.
        let again = ann("$again", "Ann", "join", 30);
        told.take_in(&room, &update(&[again], &[])).await;
        assert_eq!(known().await, Some(MembershipState::Join));

        is("in the store", MembershipState::Leave).await;
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A name or a membership the timeline alone told counts for whoever
    /// shows the member, until state came later: whatever the clocks of the
    /// two say, and not where it came with the same sync.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn what_the_timeline_told_counts_until_later_state_comes() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let ann_id = UserId::parse(ANN).unwrap();
        let shown = async |name: &str, membership: Membership| {
            let deadline = Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let list = active.members_now(&room).await.unwrap();
                let listed = list.iter().find(|m| m.user_id == ANN);
                if listed.is_some_and(|m| m.display_name.as_deref() == Some(name)) {
                    assert_eq!(listed.unwrap().membership, membership);
                    break;
                }
                assert!(Instant::now() < deadline, "not {name}: {listed:?}");
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(10)).await;
            }
            let one = active.member_now(&room, &ann_id).await.expect("known");
            assert_eq!(one.display_name.as_deref(), Some(name));
            let state = active
                .get_state(GetStateParams {
                    room_id: HALL.to_owned(),
                    event_type: "m.room.member".to_owned(),
                    state_key: Some(ANN.to_owned()),
                    complete: None,
                })
                .await
                .unwrap();
            assert_eq!(state.len(), 1);
            assert_eq!(state[0]["content"]["displayname"], name);
        };

        sync(&active, &[], &[ann("$one", "One", "join", 50)], false).await;
        shown("One", Membership::Joined).await;
        let told = [
            ann("$two", "Two", "join", 60),
            ann("$three", "Three", "leave", 10),
        ];
        sync(&active, &told, &[], false).await;
        shown("Three", Membership::Left).await;
        sync(&active, &[], &[ann("$four", "Four", "join", 5)], false).await;
        shown("Four", Membership::Joined).await;
        // Another name and back: since when is told too.
        for (n, name) in ["Other", "Four"].into_iter().enumerate() {
            let at = 70 + n as u64;
            let told = ann(&format!("$back{n}"), name, "join", at);
            sync(&active, &[told], &[], false).await;
            shown(name, Membership::Joined).await;
            let deadline = Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let list = active.members_now(&room).await.unwrap();
                let since = list
                    .iter()
                    .find(|m| m.user_id == ANN)
                    .unwrap()
                    .membership_ts;
                if since == Some(at) {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "{name} since {since:?}, not {at}"
                );
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(10)).await;
            }
        }
        // Told with its state: the state counts.
        sync(
            &active,
            &[ann("$old", "Old", "join", 99)],
            &[ann("$five", "Five", "join", 7)],
            false,
        )
        .await;
        shown("Five", Membership::Joined).await;

        // A list asked for after it was told has it.
        sync(&active, &[ann("$six", "Six", "join", 8)], &[], false).await;
        shown("Six", Membership::Joined).await;
        active.members_told.listed(&hall, Instant::now());
        shown("Five", Membership::Joined).await;

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
