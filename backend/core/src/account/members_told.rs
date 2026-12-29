//! What the rooms' timelines told of their members and the stored members
//! lack. Some homeservers send a membership or a new name in the timeline
//! only, without the state that goes with it, and the SDK keeps state alone, but
//! for the name and the picture, which it stores beside it:
//! such an event is kept here, in memory, until the stored member is another
//! one, and whoever shows a member asks here first ([`Active::members_now`],
//! [`Active::member_now`]). Nothing is asked of the homeserver for it.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use dirac_protocol::{
    UserRef,
    rooms::{Member, Membership, NamesSharedParams},
};
use matrix_sdk::{
    Room, RoomMemberships, RoomState,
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
use matrix_sdk_base::{MinimalRoomMemberEvent, deserialized_responses::DisplayName};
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
    /// The event the stored profile was from when this one came.
    over_profile: Option<OwnedEventId>,
    at: Instant,
}

/// The name and the picture stored of someone in the room, with the event they
/// are from: the member event, or a later one the timeline alone told.
pub(super) async fn stored_profile(
    room: &Room,
    user_id: &UserId,
) -> Option<MinimalRoomMemberEvent> {
    let client = room.client();
    let store = client.state_store();
    store.get_profile(room.room_id(), user_id).await.ok()?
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
            changed: broadcast::channel(16).0,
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

    /// The name and the picture someone has in the room, by what the store
    /// has of them or was told since; nothing where neither knows them. Asks
    /// the homeserver nothing, and reads one entry of the store.
    pub(super) async fn profile(&self, room: &Room, user_id: &UserId) -> Option<UserRef> {
        let stored = stored_profile(room, user_id).await;
        let over = stored.as_ref().and_then(|stored| stored.event_id.as_ref());
        let told = self
            .in_room(room.room_id())
            .remove(user_id)
            .filter(|told| told.over_profile.as_ref() == over)
            // The event of one who left has neither.
            .filter(|told| told.event.content.membership == MembershipState::Join);
        let (display_name, avatar_url) = match told {
            Some(told) => told.event.profile(None),
            None => {
                let content = stored?.content;
                (
                    content.displayname,
                    content.avatar_url.map(|url| url.to_string()),
                )
            }
        };
        Some(UserRef {
            user_id: user_id.to_string(),
            display_name,
            avatar_url,
        })
    }

    /// Of the room's `stored` members and those told of: the membership each
    /// has now, and since when.
    pub(super) fn memberships(
        &self,
        room_id: &RoomId,
        stored: &[RoomMember],
    ) -> HashMap<OwnedUserId, (MembershipState, Option<u64>)> {
        let mut told = self.in_room(room_id);
        let mut now = HashMap::new();
        for member in stored {
            let told = told
                .remove(member.user_id())
                .filter(|told| told.over.as_deref() == member.event().event_id());
            let membership = match told {
                Some(told) => (
                    told.event.content.membership.clone(),
                    told.event.origin_server_ts,
                ),
                None => (
                    member.membership().clone(),
                    member.event().timestamp().map(u64::from),
                ),
            };
            now.insert(member.user_id().to_owned(), membership);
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

    /// Takes in the member event of `user_id` that the homeserver answered to
    /// a question sent at `asked`. What a sync told of them since stays.
    pub(super) async fn answered(
        &self,
        room: &Room,
        user_id: &UserId,
        raw: Raw<AnySyncTimelineEvent>,
        asked: Instant,
    ) {
        #[derive(serde::Deserialize)]
        struct Of {
            #[serde(rename = "type")]
            event_type: String,
            state_key: OwnedUserId,
            room_id: Option<OwnedRoomId>,
        }

        let room_id = room.room_id();
        let theirs = raw.deserialize_as_unchecked::<Of>().is_ok_and(|of| {
            of.event_type == "m.room.member"
                && of.state_key == user_id
                && of.room_id.is_none_or(|of| of == room_id)
        });
        let Ok(event) = raw.deserialize_as_unchecked::<MemberEvent>() else {
            return;
        };
        // Stored by now, it came with a sync or a list.
        if !theirs || !matches!(room.get_member_no_sync(user_id).await, Ok(None)) {
            return;
        }
        let over_profile = stored_profile(room, user_id).await.and_then(|p| p.event_id);
        {
            let mut rooms = self.rooms.lock().unwrap();
            let full = rooms.values().map(HashMap::len).sum::<usize>() >= MOST_TOLD;
            // The room may have been left meanwhile, or joined anew.
            if full || room.state() != RoomState::Joined {
                return;
            }
            let told = rooms.entry(room_id.to_owned()).or_default();
            if told.get(user_id).is_some_and(|told| told.at > asked) {
                return;
            }
            let told_now = Told {
                event,
                raw,
                over: None,
                over_profile,
                at: asked,
            };
            told.insert(user_id.to_owned(), Arc::new(told_now));
        }
        let _ = self.changed.send(Changed {
            room_id: room_id.to_owned(),
            users: vec![user_id.to_owned()],
        });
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
            let over_profile = if news {
                stored_profile(room, &user_id)
                    .await
                    .and_then(|p| p.event_id)
            } else {
                None
            };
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
                    over_profile,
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

/// Whether a member's name counts where names are compared: not that of
/// someone who left or is banned.
fn goes_by_a_name(member: &Member) -> bool {
    matches!(
        member.membership,
        Membership::Joined | Membership::Invited | Membership::Knocked
    )
}

/// The emoji of a name: the SDK's comparison takes some for letters, and a
/// bear for a heart.
fn pictures_in(name: &str) -> String {
    name.chars()
        .filter(|c| matches!(c, '\u{2600}'..='\u{2775}' | '\u{1f300}'..='\u{1faff}'))
        .collect()
}

/// Says of each member whether the name tells who it is, and who else has
/// it: names that look the same count as the same, as the SDK compares them,
/// and whoever has none, or an empty one, goes by the first part of the ID.
/// The SDK found who shares a name in the stored list, so without `renamed`
/// only those are looked at; but it takes an empty name for a name.
fn tell_same_names(members: &mut [Member], renamed: bool) {
    let empty = |member: &Member| member.display_name.as_deref() == Some("");
    let all = renamed || members.iter().any(|m| empty(m) && goes_by_a_name(m));
    let mut by_name: HashMap<(DisplayName, String), Vec<usize>> = HashMap::new();
    for (at, member) in members.iter_mut().enumerate() {
        if !all && !member.name_ambiguous {
            continue;
        }
        member.name_ambiguous = false;
        if !goes_by_a_name(member) {
            continue;
        }
        let own = member.display_name.as_deref().filter(|n| !n.is_empty());
        let shown = match (own, <&UserId>::try_from(&*member.user_id)) {
            (Some(name), _) => name,
            (None, Ok(user_id)) => user_id.localpart(),
            (None, Err(_)) => continue,
        };
        let name = DisplayName::new(shown);
        let pictures = pictures_in(shown);
        member.name_ambiguous = name.is_inherently_ambiguous();
        by_name.entry((name, pictures)).or_default().push(at);
    }
    for same in by_name.into_values().filter(|same| same.len() > 1) {
        let first = same.iter().map(|at| &members[*at].user_id).min().cloned();
        for at in same {
            members[at].name_ambiguous = true;
            members[at].same_name.clone_from(&first);
        }
    }
}

/// Which of `people` have a name that does not tell who they are, among
/// themselves and `members`. They count as here by the name they are shown with.
fn shared_among(mut members: Vec<Member>, people: &[UserRef]) -> Vec<String> {
    let mut at: HashMap<String, usize> = members
        .iter()
        .enumerate()
        .map(|(at, member)| (member.user_id.clone(), at))
        .collect();
    for person in people {
        let shown = Member {
            user_id: person.user_id.clone(),
            display_name: person.display_name.clone(),
            avatar_url: None,
            membership: Membership::Joined,
            power_level: None,
            name_ambiguous: false,
            same_name: None,
            ignored: false,
            changed_by: None,
            membership_ts: None,
        };
        match at.get(&person.user_id) {
            Some(at) => members[*at] = shown,
            None => {
                at.insert(person.user_id.clone(), members.len());
                members.push(shown);
            }
        }
    }
    tell_same_names(&mut members, true);
    let mut told: Vec<String> = people
        .iter()
        .filter(|person| members[at[&person.user_id]].name_ambiguous)
        .map(|person| person.user_id.clone())
        .collect();
    told.sort();
    told.dedup();
    told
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
        let stored = room
            .members_no_sync(RoomMemberships::all())
            .await
            .context("loading members")?;
        let mut members: Vec<Member> = stored.iter().map(member).collect();
        let told = self.members_told.in_room(room.room_id());
        if told.is_empty() {
            tell_same_names(&mut members, false);
            return Ok(members);
        }
        let levels = room.power_levels_or_default().await;
        // Whether the stored list's word on who shares a name still holds.
        let mut renamed = false;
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
                same_name: None,
                ignored,
                changed_by: (*sender != user_id).then(|| sender.to_string()),
                membership_ts: *origin_server_ts,
            };
            match of_theirs {
                Some(at) => {
                    let before = &members[at];
                    if goes_by_a_name(before) == goes_by_a_name(&now)
                        && before.display_name == now.display_name
                    {
                        members[at] = Member {
                            name_ambiguous: before.name_ambiguous,
                            ..now
                        };
                    } else {
                        renamed = true;
                        members[at] = now;
                    }
                }
                None => {
                    renamed = true;
                    members.push(now);
                }
            }
        }
        tell_same_names(&mut members, renamed);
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

    /// The name and the picture someone in the room is shown with, also where
    /// nothing but a name of theirs is stored.
    pub(super) async fn shown_as(
        &self,
        room: &Room,
        user_id: &UserId,
    ) -> Option<(Option<String>, Option<String>)> {
        if let Some(member) = self.member_now(room, user_id).await {
            return Some((member.display_name, member.avatar_url));
        }
        let profile = self.members_told.profile(room, user_id).await?;
        Some((profile.display_name, profile.avatar_url))
    }

    /// Whether a member's name does not tell who it is, as the list has it
    /// ([`Member::name_ambiguous`]).
    pub(super) async fn name_ambiguous(&self, room: &Room, user_id: &UserId) -> bool {
        // The SDK tells of more than there are, never of fewer.
        if self.members_told.in_room(room.room_id()).is_empty() {
            let stored = room.get_member_no_sync(user_id).await.ok().flatten();
            if !stored.is_some_and(|stored| stored.name_ambiguous()) {
                return false;
            }
        }
        let members = self.members_now(room).await.unwrap_or_default();
        let mut members = members.iter();
        members.any(|m| m.user_id == user_id.as_str() && m.name_ambiguous)
    }

    /// `user.namesShared`.
    pub(super) async fn names_shared(&self, params: NamesSharedParams) -> Result<Vec<String>> {
        // Of a room the account does not have, nobody is known.
        let room = params.room_id.and_then(|id| self.room(&id).ok());
        let members = match room {
            Some(room) => self.members_now(&room).await?,
            None => Vec::new(),
        };
        Ok(shared_among(members, &params.people))
    }

    /// A member's name where nothing beside it can say who it is, as in a
    /// notification: with the user ID after it where the name does not tell.
    pub(super) async fn name_apart(&self, room: &Room, user_id: &UserId) -> Option<String> {
        let (name, _) = self.shown_as(room, user_id).await?;
        let shown = name.clone().filter(|name| !name.is_empty());
        let shown = shown.unwrap_or_else(|| user_id.localpart().to_owned());
        let shared = match self.member_now(room, user_id).await {
            Some(_) => self.name_ambiguous(room, user_id).await,
            // The list lacks them.
            None => {
                let named = DisplayName::new(&shown);
                let client = room.client();
                let same = client
                    .state_store()
                    .get_users_with_display_name(room.room_id(), &named)
                    .await;
                named.is_inherently_ambiguous() || same.is_ok_and(|same| same.len() > 1)
            }
        };
        if !shared {
            return name;
        }
        let name = shown;
        Some(format!("{name} ({user_id})"))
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

    fn named(user_id: &str, name: Option<&str>, membership: Membership) -> Member {
        Member {
            user_id: user_id.to_owned(),
            display_name: name.map(str::to_owned),
            avatar_url: None,
            membership,
            power_level: Some(0),
            name_ambiguous: false,
            same_name: None,
            ignored: false,
            changed_by: None,
            membership_ts: None,
        }
    }

    /// Names that look the same are the same, whoever has none goes by the
    /// ID, and only those who are here, invited or asking to join count.
    #[test]
    fn who_shares_a_name_is_told_by_how_it_looks() {
        use Membership::{Banned, Invited, Joined, Knocked, Left};
        let mut members = vec![
            named("@ada:one.example", Some("Ada Quill"), Joined),
            named("@other:two.example", Some("ada Qu\u{456}ll"), Invited),
            named("@third:two.example", Some("Ada\u{200b} Quill"), Knocked),
            named("@gone:two.example", Some("Ada Quill"), Left),
            named("@alex:one.example", None, Joined),
            named("@alex:two.example", Some(""), Joined),
            named("@sam:one.example", Some("Sam"), Joined),
            named("@out:one.example", Some("Sam"), Banned),
            named("@zoe:one.example", Some("Zoe\u{308}"), Joined),
            named("@posing:one.example", Some("@sam:one.example"), Joined),
            named("@bear:one.example", Some("\u{1f43b}"), Joined),
            named("@heart:one.example", Some("\u{2764}\u{fe0f}"), Joined),
            named("@o:one.example", None, Joined),
            named("@wave:one.example", Some("Jo \u{1f44b}"), Joined),
            named("@wave:two.example", Some("jo \u{1f44b}"), Joined),
        ];
        tell_same_names(&mut members, true);
        let told: Vec<_> = members
            .iter()
            .map(|m| (m.name_ambiguous, m.same_name.as_deref()))
            .collect();
        let ada = (true, Some("@ada:one.example"));
        let alex = (true, Some("@alex:one.example"));
        let wave = (true, Some("@wave:one.example"));
        let none = (false, None);
        assert_eq!(told[..6], [ada, ada, ada, none, alex, alex]);
        assert_eq!(told[6..9], [none; 3]);
        assert_eq!(told[9], (true, None), "it looks like an ID");
        assert_eq!(told[10..], [none, none, none, wave, wave]);
    }

    /// Of a stored list only those the SDK found are compared again; an
    /// empty name, which it takes for one, has all of them compared.
    #[test]
    fn a_stored_list_is_gone_through_only_where_it_must() {
        use Membership::Joined;
        let mut members = vec![
            named("@a:one.example", Some("Sam"), Joined),
            named("@b:one.example", Some("Sam"), Joined),
        ];
        tell_same_names(&mut members, false);
        assert!(members.iter().all(|m| !m.name_ambiguous));
        members.push(named("@sam:one.example", Some(""), Joined));
        tell_same_names(&mut members, false);
        assert!(
            members
                .iter()
                .all(|m| m.same_name.as_deref() == Some("@a:one.example"))
        );
    }

    /// People shown together are compared with each other and with the
    /// members, each by the name shown.
    #[test]
    fn people_shown_together_are_told_apart_by_the_same_rule() {
        let person = |user_id: &str, name: Option<&str>| UserRef {
            user_id: user_id.to_owned(),
            display_name: name.map(str::to_owned),
            avatar_url: None,
        };
        let ada = person("@ada:one.example", Some("Ada Quill"));
        let twin = person("@other:two.example", Some("Ada Qu\u{456}ll"));
        let sam = person("@sam:one.example", None);
        let shared = |members: &[Member], people: &[&UserRef]| {
            let people: Vec<_> = people.iter().map(|one| (*one).clone()).collect();
            shared_among(members.to_vec(), &people)
        };
        assert!(shared(&[], &[&ada, &sam]).is_empty());
        assert_eq!(
            shared(&[], &[&twin, &ada, &sam, &ada]),
            ["@ada:one.example", "@other:two.example"]
        );
        // The member is not one of those asked about.
        let member = named("@other:two.example", Some("Ada Quill"), Membership::Joined);
        assert_eq!(
            shared(std::slice::from_ref(&member), &[&ada]),
            ["@ada:one.example"]
        );
        // Shown by another name than the member list has, theirs is that.
        let renamed = person("@other:two.example", Some("Bram"));
        assert!(shared(&[member], &[&ada, &renamed]).is_empty());
        let gone = named("@other:two.example", Some("Ada Quill"), Membership::Left);
        assert!(shared(&[gone], &[&ada]).is_empty());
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

    /// Who wrote last is named by the name they have now, also where the
    /// timeline alone told it, and after they left.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn someone_is_named_as_they_were_last() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let ann_id = UserId::parse(ANN).unwrap();
        assert!(active.members_told.profile(&room, &ann_id).await.is_none());

        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        let named = async |name: Option<&str>| {
            loop {
                let profile = active.members_told.profile(&room, &ann_id).await;
                let now = profile.expect("Ann is known").display_name;
                if now.as_deref() == name {
                    break;
                }
                assert!(Instant::now() < deadline, "{now:?}, not {name:?}");
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(10)).await;
            }
        };
        sync(&active, &[], &[ann("$ann", "Ann", "join", 1)], false).await;
        named(Some("Ann")).await;
        sync(&active, &[ann("$anna", "Anna", "join", 2)], &[], false).await;
        named(Some("Anna")).await;
        let mut nameless = ann("$nameless", "", "join", 3);
        nameless["content"] = json!({ "membership": "join" });
        sync(&active, &[nameless], &[], false).await;
        named(None).await;
        sync(&active, &[ann("$annika", "Annika", "join", 4)], &[], false).await;
        named(Some("Annika")).await;
        let mut left = ann("$left", "", "leave", 5);
        left["content"] = json!({ "membership": "leave" });
        sync(&active, &[], &[left], false).await;
        named(Some("Annika")).await;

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
        let listed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let listed = listed.clone();
            move |received| {
                if received.method == "POST" && received.path.contains("/join") {
                    return Some((200, json!({ "room_id": HALL })));
                }
                let list = received.path.ends_with("/members")
                    && listed.load(std::sync::atomic::Ordering::SeqCst);
                list.then(|| {
                    (
                        200,
                        json!({ "chunk": [me(), ann("$five", "Five", "join", 7)] }),
                    )
                })
            }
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
        listed.store(true, std::sync::atomic::Ordering::SeqCst);
        room.sync_members().await.expect("the list");
        active.members_told.listed(&hall, Instant::now());
        shown("Five", Membership::Joined).await;

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A name the timeline alone told is there after a restart, for whoever
    /// names someone or compares names, until the next one: also when it was
    /// taken back, and when its owner left.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_name_is_kept_over_a_restart() {
        let (mut account, mut active, dir, _) =
            crate::account::auth::tests::signed_in(|received| {
                (received.method == "POST" && received.path.contains("/join"))
                    .then(|| (200, json!({ "room_id": HALL })))
            })
            .await;
        let hall = RoomId::parse(HALL).unwrap();
        active.client.join_room_by_id(&hall).await.expect("joined");
        let ann_id = UserId::parse(ANN).unwrap();
        let mut ben = ann("$ben", "Anna", "join", 1);
        ben["sender"] = json!("@ben:example.org");
        ben["state_key"] = json!("@ben:example.org");
        let state = [me(), ben, ann("$ann", "Ann", "join", 1)];
        sync(&active, &[], &state, false).await;

        let without = |id: &str, membership: &str, ts: u64| {
            let mut event = ann(id, "", membership, ts);
            event["content"] = json!({ "membership": membership });
            event
        };
        let mut own = me();
        own["event_id"] = json!("$mine");
        own["origin_server_ts"] = json!(2);
        own["content"]["displayname"] = json!("Myself");
        // Of whom no state ever came.
        let eve_id = UserId::parse("@eve:example.org").unwrap();
        let mut eve = ann("$eve", "Eve", "join", 2);
        eve["sender"] = json!(eve_id);
        eve["state_key"] = json!(eve_id);
        let rounds = [
            (
                vec![ann("$1", "Anna", "join", 2), own, eve],
                Some("Anna"),
                true,
            ),
            // Back to the ID, by no name and by an empty one.
            (vec![without("$2", "join", 3)], None, false),
            (vec![ann("$3", "Anna", "join", 4)], Some("Anna"), true),
            (vec![ann("$4", "", "join", 5)], Some(""), false),
            (
                vec![ann("$5", "Annika", "join", 6), without("$6", "leave", 7)],
                Some("Annika"),
                false,
            ),
        ];
        for (timeline, name, shared) in rounds {
            sync(&active, &timeline, &[], false).await;
            (account, active) = crate::account::auth::tests::restarted(account, &dir).await;
            let room = active.client.get_room(&hall).expect("the room");
            assert!(active.members_told.in_room(&hall).is_empty());

            let latest = active.members_told.profile(&room, &ann_id).await;
            assert_eq!(latest.unwrap().display_name.as_deref(), name);
            let one = active.member_now(&room, &ann_id).await.unwrap();
            assert_eq!(one.display_name.as_deref(), name);
            let list = active.members_now(&room).await.unwrap();
            let listed = list.iter().find(|m| m.user_id == ANN).unwrap();
            assert_eq!(listed.display_name.as_deref(), name);
            assert_eq!(listed.name_ambiguous, shared, "{name:?}");
            let ben = list
                .iter()
                .find(|m| m.user_id != ANN && m.user_id.contains("ben"));
            assert_eq!(ben.unwrap().name_ambiguous, shared, "Ben beside {name:?}");
            let apart = active.name_apart(&room, &ann_id).await;
            if shared {
                assert_eq!(apart, Some(format!("Anna ({ANN})")));
            } else {
                assert_eq!(apart.as_deref(), name);
            }
            let mine = active.book.matcher.name_in_room(&room).await;
            assert_eq!(mine.as_deref(), Some("Myself"));
            assert!(active.member_now(&room, &eve_id).await.is_none());
            let eve = active.name_apart(&room, &eve_id).await;
            assert_eq!(eve.as_deref(), Some("Eve"));
        }

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A name the timeline alone told is compared as those of the list are:
    /// one that only looks like another's counts, for both, until it goes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_name_the_timeline_told_is_compared_by_its_looks() {
        const BOB: &str = "@bob:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            (received.method == "POST" && received.path.contains("/join"))
                .then(|| (200, json!({ "room_id": HALL })))
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        let until_same = async |what: &str, expected: Option<&str>| {
            let deadline = Instant::now() + std::time::Duration::from_secs(5);
            loop {
                let list = active.members_now(&room).await.unwrap();
                let told = |id: &str| {
                    let member = list.iter().find(|m| m.user_id == id);
                    member.map(|m| (m.name_ambiguous, m.same_name.clone()))
                };
                let both = Some((expected.is_some(), expected.map(str::to_owned)));
                if told(ANN) == both && told(BOB) == both {
                    break;
                }
                assert!(
                    Instant::now() < deadline,
                    "{what}: {:?}, {:?}",
                    told(ANN),
                    told(BOB)
                );
                matrix_sdk::sleep::sleep(std::time::Duration::from_millis(10)).await;
            }
        };
        let mut bob = ann("$bob", "Ada Quill", "join", 40);
        bob["sender"] = json!(BOB);
        bob["state_key"] = json!(BOB);
        sync(
            &active,
            &[],
            &[ann("$one", "Ann", "join", 50), bob.clone()],
            false,
        )
        .await;
        until_same("two names", None).await;
        let posing = ann("$two", "Ada Qu\u{456}ll", "join", 60);
        sync(&active, &[posing], &[], false).await;
        until_same("one that looks the same", Some(ANN)).await;
        let back = ann("$three", "Ann", "join", 70);
        sync(&active, &[back], &[], false).await;
        until_same("Ann once more", None).await;
        // The clash of the stored list ends with what the timeline tells.
        let state = ann("$four", "Ada Quill", "join", 80);
        sync(&active, &[], &[state], false).await;
        until_same("the same name", Some(ANN)).await;
        bob["event_id"] = json!("$gone");
        bob["origin_server_ts"] = json!(90);
        bob["content"]["membership"] = json!("leave");
        sync(&active, &[bob], &[], false).await;
        until_same("one of them left", None).await;

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
