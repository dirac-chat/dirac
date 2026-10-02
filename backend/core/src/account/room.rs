//! One room: the `room`, `members`, `typing` and `accountData` streams, and
//! the commands that act on a room.

use dirac_protocol::{
    BackendError, Json, RawRequestParams,
    rooms::{
        AccountDataParams, CreateRoomParams, EventIdResult, GetStateParams, JoinParams, Member,
        MemberActionParams, RoomDetails, RoomIdResult, RoomParams, RoomStateEvent, RoomStateParams,
        SetAccountDataParams, SetStateParams, TypingParams, UserParams, UserRooms, UsersParams,
    },
};
use matrix_sdk::{
    Room, RoomMemberships, RoomState,
    deserialized_responses::{RawAnySyncOrStrippedState, TimelineEvent},
    event_handler::RawEvent,
    room::RoomMember,
    ruma::{
        OwnedRoomOrAliasId, OwnedServerName, OwnedUserId, RoomId, UserId,
        api::client::membership::invite_user::{self, v3::InviteUserId},
        events::{
            AnyGlobalAccountDataEvent, AnyRoomAccountDataEvent, GlobalAccountDataEventType,
            RoomAccountDataEventType, StateEventType,
            room::{member::MembershipState, power_levels::UserPowerLevel},
        },
        serde::Raw,
    },
    sync::RoomUpdate,
};
use serde_json::Value;
use tokio::sync::{broadcast::error::RecvError, mpsc};

use super::{Active, rooms::summarize};
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::{KeyedDiffer, raw_value},
};

fn user_id(user_id: &str) -> Result<OwnedUserId> {
    UserId::parse(user_id).map_err(|e| BackendError::bad_request(format!("user ID: {e}")))
}

fn power_level(level: UserPowerLevel) -> Option<i64> {
    match level {
        UserPowerLevel::Int(level) => Some(level.into()),
        // A room creator in room versions that give creators unlimited power.
        _ => None,
    }
}

/// Whether a membership the timeline just showed is missing from the stored
/// member list.
async fn members_behind(room: &Room, events: &[TimelineEvent]) -> bool {
    #[derive(serde::Deserialize)]
    struct Content {
        membership: MembershipState,
    }
    #[derive(serde::Deserialize)]
    struct MemberEvent {
        #[serde(rename = "type")]
        event_type: String,
        state_key: OwnedUserId,
        content: Content,
    }

    for event in events {
        // Anything that is not a membership fails to parse as one.
        let Ok(event) = serde_json::from_str::<MemberEvent>(event.raw().json().get()) else {
            continue;
        };
        if event.event_type != "m.room.member" {
            continue;
        }
        let stored = room
            .get_member_no_sync(&event.state_key)
            .await
            .ok()
            .flatten()
            .map(|member| member.membership().clone());
        if stored.as_ref() != Some(&event.content.membership) {
            return true;
        }
    }
    false
}

fn member(member: &RoomMember) -> Member {
    use dirac_protocol::rooms::Membership;
    Member {
        user_id: member.user_id().to_string(),
        display_name: member.display_name().map(str::to_owned),
        avatar_url: member.avatar_url().map(|u| u.to_string()),
        membership: match member.membership() {
            MembershipState::Join => Membership::Joined,
            MembershipState::Invite => Membership::Invited,
            MembershipState::Knock => Membership::Knocked,
            MembershipState::Ban => Membership::Banned,
            _ => Membership::Left,
        },
        power_level: power_level(member.power_level()),
        name_ambiguous: member.name_ambiguous(),
        ignored: member.is_ignored(),
    }
}

fn state_json(event: &RawAnySyncOrStrippedState) -> Option<Value> {
    match event {
        RawAnySyncOrStrippedState::Sync(raw) => raw_value(raw),
        RawAnySyncOrStrippedState::Stripped(raw) => raw_value(raw),
    }
}

fn state_event(event: &RawAnySyncOrStrippedState) -> Option<RoomStateEvent> {
    let event = state_json(event)?;
    Some(RoomStateEvent {
        state_key: event.get("state_key")?.as_str()?.to_owned(),
        event_id: event
            .get("event_id")
            .and_then(Value::as_str)
            .map(str::to_owned),
        sender: event
            .get("sender")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned(),
        ts: event.get("origin_server_ts").and_then(Value::as_u64),
        content: event.get("content").cloned().unwrap_or(Value::Null),
    })
}

async fn details(room: &Room) -> RoomDetails {
    let power_levels = match room
        .get_state_event(StateEventType::RoomPowerLevels, "")
        .await
    {
        Ok(Some(event)) => state_json(&event).and_then(|e| e.get("content").cloned()),
        _ => None,
    };
    let own_power_level = match room.get_user_power_level(room.own_user_id()).await {
        Ok(level) => power_level(level),
        Err(_) => Some(0),
    };
    RoomDetails {
        summary: summarize(room).await,
        alt_aliases: room.alt_aliases().iter().map(|a| a.to_string()).collect(),
        version: room.version().map(|v| v.to_string()),
        creators: room
            .creators()
            .unwrap_or_default()
            .iter()
            .map(|u| u.to_string())
            .collect(),
        predecessor: room.predecessor_room().map(|p| p.room_id.to_string()),
        history_visibility: room.history_visibility().map(|h| h.to_string()),
        guest_access: Some(room.guest_access().to_string()),
        power_levels: power_levels.unwrap_or_else(|| Value::Object(Default::default())),
        own_power_level,
        pinned_event_ids: room
            .pinned_event_ids()
            .unwrap_or_default()
            .iter()
            .map(|e| e.to_string())
            .collect(),
        fully_read_event_id: room.fully_read_event_id().map(|e| e.to_string()),
        members_loaded: room.are_members_synced(),
    }
}

impl Active {
    pub(super) async fn room_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut info = room.subscribe_info();
        let mut last = None;
        loop {
            let details = details(&room).await;
            if last.as_ref() != Some(&details) {
                emitter.snap(&details);
                last = Some(details);
            }
            if info.next().await.is_none() {
                return Ok(());
            }
        }
    }

    pub(super) async fn members_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut updates = room.subscribe_to_updates();
        let mut differ = KeyedDiffer::new();

        let load = |room: Room| async move {
            let members = room
                .members_no_sync(RoomMemberships::all())
                .await
                .context("loading members")?;
            Ok::<_, BackendError>(members.iter().map(member).collect::<Vec<_>>())
        };
        let keyed = |members: &[Member]| {
            members
                .iter()
                .map(|m| (m.user_id.clone(), m.clone()))
                .collect::<Vec<_>>()
        };

        // What is stored comes first; the full list follows from the server.
        let members = load(room.clone()).await?;
        differ.reset(keyed(&members));
        emitter.snap(&members);

        if !room.are_members_synced() {
            if let Err(error) = room.sync_members().await {
                tracing::warn!(room = %room.room_id(), %error, "could not fetch the member list");
            }
            emitter.diff(&differ.update(keyed(&load(room.clone()).await?)));
        }

        loop {
            // The stored list falls behind in two ways: a sync with a gap
            // marks it incomplete, and some homeservers show a membership
            // change in the timeline without sending the state that goes
            // with it. Either way the list is fetched again.
            let behind = match updates.recv().await {
                Ok(RoomUpdate::Joined { updates, .. }) => {
                    members_behind(&room, &updates.timeline.events).await
                }
                Ok(_) | Err(RecvError::Lagged(_)) => false,
                Err(RecvError::Closed) => return Ok(()),
            };
            if behind {
                room.mark_members_missing();
            }
            if !room.are_members_synced()
                && let Err(error) = room.sync_members().await
            {
                tracing::warn!(room = %room.room_id(), %error, "could not fetch the member list");
            }
            emitter.diff(&differ.update(keyed(&load(room.clone()).await?)));
        }
    }

    pub(super) async fn room_state_stream(
        &self,
        params: RoomStateParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut updates = room.subscribe_to_updates();
        let mut differ = KeyedDiffer::new();
        let event_type = StateEventType::from(params.event_type.as_str());

        let load = |room: Room, event_type: StateEventType| async move {
            let events = room
                .get_state_events(event_type)
                .await
                .context("reading room state")?;
            Ok::<_, BackendError>(events.iter().filter_map(state_event).collect::<Vec<_>>())
        };
        let keyed = |events: &[RoomStateEvent]| {
            events
                .iter()
                .map(|e| (e.state_key.clone(), e.clone()))
                .collect::<Vec<_>>()
        };

        let events = load(room.clone(), event_type.clone()).await?;
        differ.reset(keyed(&events));
        emitter.snap(&events);

        loop {
            match updates.recv().await {
                Ok(_) | Err(RecvError::Lagged(_)) => {
                    let ops = differ.update(keyed(&load(room.clone(), event_type.clone()).await?));
                    if !ops.is_empty() {
                        emitter.diff(&ops);
                    }
                }
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }

    pub(super) async fn typing_stream(&self, params: RoomParams, emitter: &Emitter) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let (_guard, mut typing) = room.subscribe_to_typing_notifications();
        emitter.snap(&Vec::<String>::new());
        loop {
            match typing.recv().await {
                Ok(users) => {
                    emitter.snap(&users.iter().map(|u| u.to_string()).collect::<Vec<_>>());
                }
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }

    async fn account_data(&self, params: &AccountDataParams) -> Result<Option<Json>> {
        match &params.room_id {
            None => {
                let event_type = GlobalAccountDataEventType::from(params.event_type.as_str());
                let raw = self
                    .client
                    .account()
                    .account_data_raw(event_type)
                    .await
                    .context("reading account data")?;
                Ok(raw.as_ref().and_then(raw_value))
            }
            Some(room_id) => {
                let room = self.room(room_id)?;
                let event_type = RoomAccountDataEventType::from(params.event_type.as_str());
                let raw = room
                    .account_data(event_type)
                    .await
                    .context("reading room account data")?;
                Ok(raw
                    .as_ref()
                    .and_then(raw_value)
                    .and_then(|event| event.get("content").cloned()))
            }
        }
    }

    pub(super) async fn account_data_stream(
        &self,
        params: AccountDataParams,
        emitter: &Emitter,
    ) -> Result<()> {
        // The handlers only say that an event of this type arrived; the
        // content is then read from the store, the same way as the snapshot.
        let (changed, mut changes) = mpsc::unbounded_channel::<()>();
        let wanted = params.event_type.clone();
        let matches = move |raw: &RawEvent| {
            serde_json::from_str::<Value>(raw.get())
                .ok()
                .and_then(|event| {
                    event
                        .get("type")
                        .and_then(Value::as_str)
                        .map(|t| t == wanted)
                })
                .unwrap_or(false)
        };
        let handle = match &params.room_id {
            None => {
                self.client
                    .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                        if matches(&raw) {
                            let _ = changed.send(());
                        }
                        async {}
                    })
            }
            Some(room_id) => {
                let room_id = Self::room_id(room_id)?;
                self.client.add_room_event_handler(
                    &room_id,
                    move |_: AnyRoomAccountDataEvent, raw: RawEvent| {
                        if matches(&raw) {
                            let _ = changed.send(());
                        }
                        async {}
                    },
                )
            }
        };
        let _guard = self.client.event_handler_drop_guard(handle);

        let mut last = None;
        loop {
            let content = self.account_data(&params).await?;
            if last.as_ref() != Some(&content) {
                emitter.snap(&content);
                last = Some(content);
            }
            if changes.recv().await.is_none() {
                return Ok(());
            }
        }
    }

    pub(super) async fn set_account_data(&self, params: SetAccountDataParams) -> Result<()> {
        let content =
            serde_json::value::to_raw_value(&params.content).context("account data content")?;
        match &params.room_id {
            None => {
                self.client
                    .account()
                    .set_account_data_raw(
                        params.event_type.as_str().into(),
                        Raw::from_json(content),
                    )
                    .await
                    .context("writing account data")?;
            }
            Some(room_id) => {
                self.room(room_id)?
                    .set_account_data_raw(
                        params.event_type.as_str().into(),
                        Raw::from_json(content),
                    )
                    .await
                    .context("writing room account data")?;
            }
        }
        Ok(())
    }

    pub(super) async fn create(&self, params: CreateRoomParams) -> Result<RoomIdResult> {
        // The request body is passed through as it is, so every option of
        // the endpoint is available without the protocol naming each one.
        // A direct chat is also recorded as one in the account's data, which
        // the homeserver does not do.
        let direct_with: Vec<OwnedUserId> =
            if params.request.get("is_direct").and_then(Value::as_bool) == Some(true) {
                params
                    .request
                    .get("invite")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|user| UserId::parse(user.as_str()?).ok())
                    .collect()
            } else {
                Vec::new()
            };
        let response = self
            .raw_request(RawRequestParams {
                method: "POST".to_owned(),
                path: "/_matrix/client/v3/createRoom".to_owned(),
                query: None,
                body: Some(params.request),
            })
            .await?;
        let room_id = response
            .get("room_id")
            .and_then(Value::as_str)
            .ok_or_else(|| BackendError::internal("the homeserver returned no room ID"))?;
        if !direct_with.is_empty() {
            let id = Self::room_id(room_id)?;
            if let Err(error) = self.client.account().mark_as_dm(&id, &direct_with).await {
                tracing::warn!(room = %id, %error, "could not record the room as a direct chat");
            }
        }
        Ok(RoomIdResult {
            room_id: room_id.to_owned(),
        })
    }

    pub(super) async fn join(&self, params: JoinParams) -> Result<RoomIdResult> {
        let target = OwnedRoomOrAliasId::try_from(params.id_or_alias.as_str())
            .map_err(|e| BackendError::bad_request(format!("room ID or alias: {e}")))?;
        let via: Vec<OwnedServerName> = params
            .via
            .iter()
            .map(|s| OwnedServerName::try_from(s.as_str()))
            .collect::<std::result::Result<_, _>>()
            .map_err(|e| BackendError::bad_request(format!("via: {e}")))?;
        let room = self
            .client
            .join_room_by_id_or_alias(&target, &via)
            .await
            .context("joining")?;
        Ok(RoomIdResult {
            room_id: room.room_id().to_string(),
        })
    }

    pub(super) async fn leave(&self, params: RoomParams) -> Result<()> {
        self.room(&params.room_id)?.leave().await.context("leaving")
    }

    pub(super) async fn forget(&self, params: RoomParams) -> Result<()> {
        self.room(&params.room_id)?
            .forget()
            .await
            .context("forgetting the room")
    }

    pub(super) async fn invite(&self, params: MemberActionParams) -> Result<()> {
        // The SDK's own call has no place for the reason.
        let room = self.room(&params.room_id)?;
        let mut recipient = InviteUserId::new(user_id(&params.user_id)?);
        recipient.reason = params.reason;
        let request = invite_user::v3::Request::new(room.room_id().to_owned(), recipient.into());
        self.client.send(request).await.context("inviting")?;
        Ok(())
    }

    pub(super) async fn kick(&self, params: MemberActionParams) -> Result<()> {
        self.room(&params.room_id)?
            .kick_user(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
            .context("removing the member")
    }

    pub(super) async fn ban(&self, params: MemberActionParams) -> Result<()> {
        self.room(&params.room_id)?
            .ban_user(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
            .context("banning")
    }

    pub(super) async fn unban(&self, params: MemberActionParams) -> Result<()> {
        self.room(&params.room_id)?
            .unban_user(&user_id(&params.user_id)?, params.reason.as_deref())
            .await
            .context("unbanning")
    }

    pub(super) async fn set_state(&self, params: SetStateParams) -> Result<EventIdResult> {
        let response = self
            .room(&params.room_id)?
            .send_state_event_raw(&params.event_type, &params.state_key, params.content)
            .await
            .context("sending the state event")?;
        Ok(EventIdResult {
            event_id: response.event_id.to_string(),
        })
    }

    pub(super) async fn get_state(&self, params: GetStateParams) -> Result<Vec<Json>> {
        let room = self.room(&params.room_id)?;
        let event_type = StateEventType::from(params.event_type.as_str());
        let events = match &params.state_key {
            Some(state_key) => room
                .get_state_event(event_type, state_key)
                .await
                .context("reading room state")?
                .into_iter()
                .collect(),
            None => room
                .get_state_events(event_type)
                .await
                .context("reading room state")?,
        };
        Ok(events.iter().filter_map(state_json).collect())
    }

    pub(super) async fn via(&self, params: RoomParams) -> Result<Vec<String>> {
        let servers = self
            .room(&params.room_id)?
            .route()
            .await
            .context("choosing servers for a link")?;
        Ok(servers
            .into_iter()
            .map(|server| server.to_string())
            .collect())
    }

    pub(super) async fn user_rooms(&self, params: UserParams) -> Result<UserRooms> {
        let user_id = user_id(&params.user_id)?;
        let mut rooms = UserRooms {
            shared: Vec::new(),
            banned_in: Vec::new(),
        };
        for room in self.client.joined_rooms() {
            // Only what is stored: this must not fetch every member list.
            let Ok(Some(member)) = room.get_member_no_sync(&user_id).await else {
                continue;
            };
            match member.membership() {
                MembershipState::Join => rooms.shared.push(room.room_id().to_string()),
                MembershipState::Ban => rooms.banned_in.push(room.room_id().to_string()),
                _ => {}
            }
        }
        // The stored member lists are incomplete for rooms that were never
        // opened. A homeserver that can tell fills the rest in.
        for room_id in self.server_mutual_rooms(&user_id).await.unwrap_or_default() {
            let joined = RoomId::parse(&room_id)
                .ok()
                .and_then(|id| self.client.get_room(&id))
                .is_some_and(|room| room.state() == RoomState::Joined);
            if joined && !rooms.shared.contains(&room_id) {
                rooms.shared.push(room_id);
            }
        }
        Ok(rooms)
    }

    /// The rooms the homeserver knows the account to share with a user, from
    /// a homeserver that offers the lookup (MSC2666).
    async fn server_mutual_rooms(&self, user_id: &UserId) -> Option<Vec<String>> {
        const FEATURE: &str = "uk.half-shot.msc2666.query_mutual_rooms.stable";
        const PATH: &str = "/_matrix/client/unstable/uk.half-shot.msc2666/user/mutual_rooms";
        // More pages than any account needs; a homeserver that never stops
        // handing out tokens is not followed forever.
        const MAX_PAGES: usize = 20;

        let features = self.client.unstable_features().await.ok()?;
        if !features.iter().any(|feature| feature.as_str() == FEATURE) {
            return None;
        }

        let mut rooms = Vec::new();
        let mut batch_token: Option<String> = None;
        for _ in 0..MAX_PAGES {
            let mut query = vec![("user_id".to_owned(), user_id.to_string())];
            if let Some(token) = batch_token.take() {
                query.push(("batch_token".to_owned(), token));
            }
            let page = self
                .raw_request(RawRequestParams {
                    method: "GET".to_owned(),
                    path: PATH.to_owned(),
                    query: Some(query),
                    body: None,
                })
                .await
                .ok()?;
            rooms.extend(
                page.get("joined")?
                    .as_array()?
                    .iter()
                    .filter_map(|room_id| room_id.as_str().map(str::to_owned)),
            );
            match page.get("next_batch_token").and_then(Value::as_str) {
                Some(token) => batch_token = Some(token.to_owned()),
                None => break,
            }
        }
        Some(rooms)
    }

    pub(super) async fn ignore(&self, params: UsersParams, ignore: bool) -> Result<()> {
        let account = self.client.account();
        for id in &params.user_ids {
            let user_id = user_id(id)?;
            if ignore {
                account.ignore_user(&user_id).await
            } else {
                account.unignore_user(&user_id).await
            }
            .context("changing the ignored users")?;
        }
        Ok(())
    }

    pub(super) async fn set_typing(&self, params: TypingParams) -> Result<()> {
        self.room(&params.room_id)?
            .typing_notice(params.typing)
            .await
            .context("sending the typing notice")
    }
}
