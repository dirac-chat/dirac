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
    deserialized_responses::TimelineEvent,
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
    /// homeserver's says what it likes.
    over: Option<OwnedEventId>,
    at: Instant,
}

/// The room's members the timeline told of, by their IDs.
type ToldInRoom = HashMap<OwnedUserId, Arc<Told>>;

pub(crate) struct MembersTold {
    rooms: Mutex<HashMap<OwnedRoomId, ToldInRoom>>,
    /// The rooms whose list was all here in this run with nothing skipped
    /// since: with what is told, every change since is known.
    covered: Mutex<HashSet<OwnedRoomId>>,
    /// The rooms where what is told of someone changed.
    changed: broadcast::Sender<OwnedRoomId>,
}

impl Default for MembersTold {
    fn default() -> Self {
        Self {
            rooms: Default::default(),
            covered: Default::default(),
            changed: broadcast::channel(16).0,
        }
    }
}

impl MembersTold {
    pub(super) fn subscribe(&self) -> broadcast::Receiver<OwnedRoomId> {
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
        self.covered.lock().unwrap().insert(room_id.to_owned());
    }

    /// Whether who is in the room is known: its list is all here, or was, and
    /// what came since was told.
    pub(super) fn sure(&self, room: &Room) -> bool {
        let mut covered = self.covered.lock().unwrap();
        if room.are_members_synced() {
            covered.insert(room.room_id().to_owned());
            return true;
        }
        covered.contains(room.room_id())
    }

    pub(super) fn forget(&self, room_id: &RoomId) {
        self.rooms.lock().unwrap().remove(room_id);
        self.covered.lock().unwrap().remove(room_id);
    }

    /// What was told of the user, where the member event `stored` is the one
    /// stored of them.
    fn of(&self, room_id: &RoomId, user_id: &UserId, stored: Option<&str>) -> Option<Arc<Told>> {
        let rooms = self.rooms.lock().unwrap();
        let told = rooms.get(room_id)?.get(user_id)?;
        (told.over.as_deref().map(|id| id.as_str()) == stored).then(|| told.clone())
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
        for (user_id, told) in self.in_room(room_id) {
            if user.is_some_and(|user| user != user_id.as_str()) {
                continue;
            }
            let at = stored
                .iter()
                .position(|event| text(event, "state_key").as_deref() == Some(user_id.as_str()));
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

    /// Takes in what a sync brought of the room.
    async fn take_in(&self, room: &Room, update: &JoinedRoomUpdate) {
        if update.timeline.limited {
            self.covered.lock().unwrap().remove(room.room_id());
        }
        let mut last = last_member_events(&update.timeline.events);
        if last.is_empty() {
            return;
        }
        // State that came along is stored already, and what counts.
        let (State::Before(state) | State::After(state)) = &update.state;
        for event in state {
            if event.get_field::<String>("type").ok().flatten().as_deref() == Some("m.room.member")
                && let Ok(Some(user)) = event.get_field::<OwnedUserId>("state_key")
            {
                last.remove(&user);
            }
        }
        let mut changed = false;
        for (user_id, (event, raw)) in last {
            let stored = room.get_member_no_sync(&user_id).await.ok().flatten();
            let news = stored
                .as_ref()
                .is_none_or(|stored| !event.says_the_same(stored));
            let over = stored.and_then(|stored| stored.event().event_id().map(ToOwned::to_owned));
            let mut rooms = self.rooms.lock().unwrap();
            if !news {
                changed |= rooms
                    .get_mut(room.room_id())
                    .is_some_and(|told| told.remove(&user_id).is_some());
                continue;
            }
            let full = rooms.values().map(HashMap::len).sum::<usize>() >= MOST_TOLD;
            let told = rooms.entry(room.room_id().to_owned()).or_default();
            if full && !told.contains_key(&user_id) {
                drop(rooms);
                self.covered.lock().unwrap().remove(room.room_id());
                room.mark_members_missing();
                continue;
            }
            let at = Instant::now();
            told.insert(
                user_id,
                Arc::new(Told {
                    event,
                    raw,
                    over,
                    at,
                }),
            );
            changed = true;
        }
        if changed {
            let _ = self.changed.send(room.room_id().to_owned());
        }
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
                }
                for (room_id, update) in &updates.joined {
                    if let Some(room) = active.client.get_room(room_id) {
                        active.members_told.take_in(&room, update).await;
                    }
                }
            }
            // The SDK marked the lists missing that lack what was missed.
            Err(broadcast::error::RecvError::Lagged(_)) => {
                active.members_told.covered.lock().unwrap().clear();
            }
            Err(broadcast::error::RecvError::Closed) => return,
        }
    }
}

/// One member of a room, as it is now.
pub(super) struct MemberNow {
    pub(super) membership: MembershipState,
    pub(super) display_name: Option<String>,
    pub(super) avatar_url: Option<String>,
}

impl Active {
    /// The room's members, whatever their membership, as far as this device
    /// knows them: the stored ones, with what the timeline told since.
    pub(super) async fn members_now(&self, room: &Room) -> Result<Vec<Member>> {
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
        let mut names = Vec::new();
        for (user_id, told) in told {
            let of_theirs = stored.iter().position(|m| m.user_id() == user_id);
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
        for name in names {
            let of_name = |m: &&mut Member| {
                matches!(m.membership, Membership::Joined | Membership::Invited)
                    && m.display_name.as_ref() == Some(&name)
            };
            let ambiguous = members.iter_mut().filter(of_name).count() > 1;
            for shown in members.iter_mut().filter(of_name) {
                shown.name_ambiguous = ambiguous;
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
                membership: told.event.content.membership.clone(),
                display_name,
                avatar_url,
            });
        }
        stored.map(|stored| MemberNow {
            membership: stored.membership().clone(),
            display_name: stored.display_name().map(str::to_owned),
            avatar_url: stored.avatar_url().map(|url| url.to_string()),
        })
    }
}

#[cfg(test)]
mod tests {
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

    const HALL: &str = "!hall:example.org";
    const ANN: &str = "@ann:example.org";

    fn ann(event_id: &str, name: &str, membership: &str, ts: u64) -> Value {
        json!({
            "type": "m.room.member", "event_id": event_id, "room_id": HALL,
            "sender": ANN, "state_key": ANN, "origin_server_ts": ts,
            "content": { "membership": membership, "displayname": name },
        })
    }

    /// The account's own member event, which it looks for by itself.
    fn me() -> Value {
        const ME: &str = "@me:example.org";
        json!({
            "type": "m.room.member", "event_id": "$me", "room_id": HALL,
            "sender": ME, "state_key": ME, "origin_server_ts": 1,
            "content": { "membership": "join", "displayname": "Me" },
        })
    }

    async fn sync(active: &Active, timeline: &[Value], state: &[Value], limited: bool) {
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
            .process_sliding_sync_test_helper(&response, &Default::default())
            .await
            .unwrap();
    }

    /// One device of Ann's in the room's call.
    fn in_call() -> Value {
        json!({
            "type": crate::account::membership::MEMBERSHIP, "event_id": "$call", "sender": ANN,
            "state_key": format!("_{ANN}_PHONE_m.call"),
            "origin_server_ts": crate::util::now_ms(),
            "content": {
                "application": "m.call", "call_id": "", "scope": "m.room", "device_id": "PHONE",
                "expires": 14_400_000,
                "focus_active": { "type": "livekit", "focus_selection": "multi_sfu" },
                "foci_preferred": [],
            },
        })
    }

    /// Whoever was removed gets no more of a call's keys, at once, also where
    /// the timeline alone told it. After a gap, which may hide that, the list
    /// is asked for before the next key, once, and without it none goes out.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_member_removed_is_out_of_the_call_at_once() {
        use std::sync::atomic::{AtomicBool, Ordering};
        let refuses = Arc::new(AtomicBool::new(false));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in({
            let refuses = refuses.clone();
            move |received| {
                if received.method == "POST" && received.path.contains("/join") {
                    Some((200, json!({ "room_id": HALL })))
                } else if received.path.contains("/state/m.room.member/") {
                    Some((200, me()))
                } else if !received.path.ends_with("/members") {
                    None
                } else if refuses.load(Ordering::SeqCst) {
                    Some((500, json!({ "errcode": "M_UNKNOWN", "error": "no" })))
                } else {
                    Some((
                        200,
                        json!({ "chunk": [me(), ann("$ann", "Ann", "join", 1)] }),
                    ))
                }
            }
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let lists = || {
            let log = log.lock().unwrap();
            log.iter().filter(|line| line.contains("/members")).count()
        };
        let told = async |changed: &mut broadcast::Receiver<OwnedRoomId>| {
            matrix_sdk::timeout::timeout(changed.recv(), std::time::Duration::from_secs(5))
                .await
                .expect("told")
                .unwrap();
        };
        let devices = async || {
            super::super::call_members::devices_in(&room, &active.members_told)
                .await
                .unwrap()
                .len()
        };

        assert!(active.know_members(&room).await);
        let fetched = lists();
        sync(&active, &[], &[in_call()], false).await;
        assert_eq!(devices().await, 1);

        let mut changed = active.members_told.subscribe();
        for (n, membership) in ["leave", "ban"].into_iter().enumerate() {
            let removed = ann(&format!("$removed{n}"), "Ann", membership, 2);
            sync(&active, &[removed], &[], false).await;
            told(&mut changed).await;
            assert_eq!(devices().await, 0, "{membership}");
            let back = ann(&format!("$back{n}"), "Ann", "join", 3);
            sync(&active, &[back], &[], false).await;
            told(&mut changed).await;
            assert_eq!(devices().await, 1);
        }
        assert!(active.know_members(&room).await);
        assert_eq!(lists(), fetched, "nothing was skipped");

        refuses.store(true, Ordering::SeqCst);
        sync(&active, &[], &[], true).await;
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        while active.members_told.sure(&room) {
            assert!(Instant::now() < deadline, "sure after a gap");
            matrix_sdk::sleep::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert!(!active.know_members(&room).await);
        assert_eq!(lists(), fetched + 1);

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
