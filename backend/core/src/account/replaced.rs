//! People the user verified by hand (emoji or a QR code) whose identity was
//! replaced since: nothing encrypted goes to them until they are verified
//! again, or the user gives their verification up. They are then someone who
//! never was verified, until the next time they are.
//!
//! The SDK decides who that is and refuses to encrypt for them
//! (`Room::recipients_replaced_after_verification`): a message then stays in
//! the queue as failed, with what was queued after it. Here the client learns
//! whom a room's messages wait for, and the messages go on by themselves once
//! they wait for nobody. A device of somebody's that is not verified holds
//! nothing, and neither does anybody who never was verified by hand.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::{FutureExt, StreamExt, stream};
use matrix_sdk::{
    Client, QueueWedgeError, Room,
    encryption::identities::{IdentityUpdates, UserIdentity},
    ruma::{OwnedUserId, RoomId, UserId, events::StateEventType, serde::Raw},
    send_queue::{LocalEcho, LocalEchoContent},
    sync::{JoinedRoomUpdate, RoomUpdate, State},
};
use tokio::sync::broadcast::error::RecvError;

use dirac_protocol::{
    BackendError,
    rooms::{RoomParams, UsersParams},
};

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
};

/// Why a call is not joined: the client asks the user first, as it does for a
/// message, and a client that did not know yet learns it from this.
pub(super) const REPLACED: &str = "someone in the room has another identity than the verified one";

/// Whether a sync brought something that changes to whom a message goes.
fn changes_recipients(update: &JoinedRoomUpdate) -> bool {
    fn decides<T>(event: &Raw<T>) -> bool {
        matches!(
            event.get_field::<StateEventType>("type"),
            Ok(Some(
                StateEventType::RoomMember
                    | StateEventType::RoomEncryption
                    | StateEventType::RoomHistoryVisibility
            ))
        ) && matches!(event.get_field::<String>("state_key"), Ok(Some(_)))
    }
    let state = match &update.state {
        State::Before(events) | State::After(events) => events,
    };
    update.timeline.limited
        || state.iter().any(decides)
        || update
            .timeline
            .events
            .iter()
            .any(|event| decides(event.raw()))
}

/// Whether what was learned of somebody's identity can hold or free
/// something: somebody's of `held`, one replaced, or the account's own, which
/// vouches for the others.
fn concerns(update: &IdentityUpdates, own: &UserId, held: &[OwnedUserId]) -> bool {
    let concerns = |(user, identity): (&OwnedUserId, &UserIdentity)| {
        user == own || held.contains(user) || identity.was_replaced_after_verification()
    };
    update.new.iter().chain(&update.changed).any(concerns)
}

/// Whether a message is held for somebody's identity.
fn held_for(echo: &LocalEcho) -> bool {
    let (LocalEchoContent::Event { send_error, .. }
    | LocalEchoContent::Redaction { send_error, .. }) = &echo.content
    else {
        return false;
    };
    matches!(send_error, Some(QueueWedgeError::IdentityViolations { .. }))
}

impl Active {
    /// Whom the room's messages wait for, sorted; nobody where it is not
    /// encrypted.
    pub(super) async fn replaced_in(&self, room: &Room) -> Result<Vec<OwnedUserId>> {
        if !room.encryption_state().is_encrypted() {
            return Ok(Vec::new());
        }
        let mut replaced = room
            .recipients_replaced_after_verification()
            .await
            .context("reading the members' identities")?;
        replaced.sort();
        Ok(replaced)
    }

    /// The `replacedPeople` stream.
    pub(super) async fn replaced_people_stream(
        &self,
        params: RoomParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut identities = std::pin::pin!(self.identities().await?);
        let mut updates = room.subscribe_to_updates();
        let mut came = self.member_fetches.came.subscribe();
        let mut told = self.members_told.subscribe();
        let mut shown: Option<Vec<OwnedUserId>> = None;
        loop {
            let now = self.replaced_in(&room).await?;
            if shown.as_ref() != Some(&now) {
                emitter.snap(&now);
                if now.is_empty() {
                    // Whoever they were left: no identity changed.
                    self.send_what_was_held().await;
                }
                shown = Some(now);
            }
            let held = shown.as_deref().unwrap_or_default();
            // Until something came that can change it. A notice that was
            // missed counts as one.
            loop {
                let changed = tokio::select! {
                    update = identities.next() => match update {
                        Some(Some(update)) => concerns(&update, &self.user_id, held),
                        Some(None) => true,
                        None => return Ok(()),
                    },
                    update = updates.recv() => match update {
                        Ok(RoomUpdate::Joined { updates, .. }) => changes_recipients(&updates),
                        Ok(_) | Err(RecvError::Lagged(_)) => true,
                        Err(RecvError::Closed) => return Ok(()),
                    },
                    of = came.recv() => match of {
                        Ok(of) => of == room.room_id(),
                        Err(RecvError::Lagged(_)) => true,
                        Err(RecvError::Closed) => return Ok(()),
                    },
                    of = told.recv() => match of {
                        Ok(of) => of.room_id == room.room_id(),
                        Err(RecvError::Lagged(_)) => true,
                        Err(RecvError::Closed) => return Ok(()),
                    },
                };
                if changed {
                    break;
                }
            }
        }
    }

    /// `user.giveUpVerification`.
    pub(super) async fn give_up_verification(&self, params: UsersParams) -> Result<()> {
        for user in params.user_ids {
            let user_id = <&UserId>::try_from(user.as_str())
                .map_err(|e| BackendError::bad_request(format!("user ID: {e}")))?;
            let identity = self
                .client
                .encryption()
                .get_user_identity(user_id)
                .await
                .map_err(|e| BackendError::internal(format!("reading the user's identity: {e}")))?;
            // Whoever was verified again meanwhile stays so.
            let Some(identity) = identity.filter(|one| one.was_replaced_after_verification())
            else {
                continue;
            };
            identity
                .withdraw_verification()
                .await
                .map_err(|e| BackendError::internal(format!("giving the verification up: {e}")))?;
        }
        // Sooner than the notice of the change would (`release_held`).
        self.send_what_was_held().await;
        Ok(())
    }

    /// Fails while a call in the room would give its keys to somebody whose
    /// identity was replaced: the user is asked first, as for a message.
    pub(super) async fn may_call_everyone(&self, room: &Room) -> Result<()> {
        if self.replaced_in(room).await?.is_empty() {
            return Ok(());
        }
        Err(BackendError::bad_request(REPLACED))
    }

    /// Says, asked later and at once, whether nobody's identity was found
    /// replaced since now.
    pub(super) async fn no_identity_replaced(&self) -> Result<impl Fn() -> bool + use<>> {
        let news = Mutex::new((Box::pin(identity_news(&self.client).await?), true));
        Ok(move || {
            let (identities, holds) = &mut *news.lock().unwrap();
            while *holds && let Some(update) = identities.next().now_or_never() {
                *holds = update.is_some_and(|update| {
                    let mut all = update.new.values().chain(update.changed.values());
                    !all.any(UserIdentity::was_replaced_after_verification)
                });
            }
            *holds
        })
    }

    /// What is learned of the users' identities from now on, for as long as
    /// the account is logged in: `None` where something may have been missed,
    /// as the store was opened anew.
    pub(super) async fn identities(
        &self,
    ) -> Result<impl stream::Stream<Item = Option<IdentityUpdates>> + use<>> {
        let news = Box::pin(identity_news(&self.client).await?);
        let client = self.client.clone();
        Ok(stream::unfold(
            (client, news),
            |(client, mut news)| async move {
                if let Some(update) = news.next().await {
                    return Some((Some(update), (client, news)));
                }
                loop {
                    matrix_sdk::sleep::sleep(Duration::from_secs(1)).await;
                    if let Ok(again) = identity_news(&client).await {
                        return Some((None, (client, Box::pin(again))));
                    }
                }
            },
        ))
    }

    /// Has the messages held for an identity go again, in each room that
    /// waits for nobody any more.
    pub(super) async fn send_what_was_held(&self) {
        let echoes = match self.client.send_queue().local_echoes().await {
            Ok(echoes) => echoes,
            Err(error) => {
                tracing::warn!(%error, "could not read what is held for an identity");
                return;
            }
        };
        for (room_id, echoes) in echoes {
            if !echoes.iter().any(held_for) {
                continue;
            }
            let Some(room) = self.client.get_room(&room_id) else {
                continue;
            };
            match self.replaced_in(&room).await {
                Ok(replaced) if replaced.is_empty() => {}
                Ok(_) => continue,
                Err(error) => {
                    tracing::warn!(message = %error.message, "could not tell whom messages wait for");
                    continue;
                }
            }
            for echo in echoes.iter().filter(|echo| held_for(echo)) {
                if let Err(error) = super::send_queue::send_handle(echo).unwedge().await {
                    tracing::warn!(%error, "could not send again what was held for an identity");
                }
            }
        }
    }
}

/// What is learned of the users' identities from now on, until the store is
/// opened anew.
async fn identity_news(
    client: &Client,
) -> Result<impl stream::Stream<Item = IdentityUpdates> + use<>> {
    client
        .encryption()
        .user_identities_stream()
        .await
        .map_err(|e| BackendError::internal(format!("following the users' identities: {e}")))
}

/// Sends what was held for somebody's identity once it waits for nobody any
/// more: at the start, as the app may have closed just before, whenever an
/// identity changes, and when somebody left. Runs for as long as the account
/// is logged in.
pub(super) async fn release_held(active: Arc<Active>) {
    // Before the first look, so that no change is missed.
    let identities = match active.identities().await {
        Ok(identities) => identities,
        Err(error) => {
            tracing::warn!(message = %error.message, "held messages wait for the next start");
            return;
        }
    };
    let mut identities = std::pin::pin!(identities);
    let mut rooms = active.client.subscribe_to_all_room_updates_shared();
    let mut came = active.member_fetches.came.subscribe();
    if active.queue_gate.released().await.is_err() {
        return;
    }
    let holds = |room_id: &RoomId| active.queue_gate.waits.waits_for_identity(room_id);
    loop {
        active.send_what_was_held().await;
        loop {
            let freed = tokio::select! {
                update = identities.next() => match update {
                    Some(Some(update)) => frees(&update, &active.user_id),
                    Some(None) => true,
                    None => return,
                },
                update = rooms.recv() => match update {
                    Ok(update) => update
                        .joined
                        .iter()
                        .any(|(room_id, update)| changes_recipients(update) && holds(room_id)),
                    Err(RecvError::Lagged(_)) => true,
                    Err(RecvError::Closed) => return,
                },
                of = came.recv() => match of {
                    Ok(of) => holds(&of),
                    Err(RecvError::Lagged(_)) => true,
                    Err(RecvError::Closed) => return,
                },
            };
            if freed {
                break;
            }
        }
    }
}

/// Whether what was learned of somebody's identity can free something: whoever
/// is verified again was replaced before, and a change of any of the others
/// frees nothing.
fn frees(update: &IdentityUpdates, own: &UserId) -> bool {
    let mut all = update.new.iter().chain(&update.changed);
    all.any(|(user, identity)| user == own || !identity.was_replaced_after_verification())
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::owned_user_id};
    use serde_json::json;

    use super::*;

    /// What changes to whom a message goes has the list read again, in the
    /// state as in the timeline, and a message does not.
    #[test]
    fn only_what_changes_the_recipients_has_them_read_again() {
        let event = |kind: &str, state_key: Option<&str>| {
            let mut event = json!({
                "type": kind, "event_id": "$one", "sender": "@ada:example.org",
                "origin_server_ts": 1, "content": {},
            });
            if let Some(key) = state_key {
                event["state_key"] = json!(key);
            }
            event
        };
        let in_state = |event: serde_json::Value| JoinedRoomUpdate {
            state: State::Before(vec![Raw::new(&event).unwrap().cast_unchecked()]),
            ..Default::default()
        };
        let in_timeline = |event: serde_json::Value| {
            let mut update = JoinedRoomUpdate::default();
            let raw = Raw::new(&event).unwrap().cast_unchecked();
            update
                .timeline
                .events
                .push(TimelineEvent::from_plaintext(raw));
            update
        };
        assert!(!changes_recipients(&JoinedRoomUpdate::default()));
        for (kind, key, changes) in [
            ("m.room.member", Some("@dov:example.org"), true),
            ("m.room.encryption", Some(""), true),
            ("m.room.history_visibility", Some(""), true),
            ("m.room.topic", Some(""), false),
            ("m.room.message", None, false),
            // Of no effect without its key.
            ("m.room.member", None, false),
        ] {
            let event = event(kind, key);
            assert_eq!(
                changes_recipients(&in_state(event.clone())),
                changes,
                "{kind}"
            );
            assert_eq!(changes_recipients(&in_timeline(event)), changes, "{kind}");
        }
        let mut gap = JoinedRoomUpdate::default();
        gap.timeline.limited = true;
        assert!(changes_recipients(&gap), "somebody may have come in it");
    }

    /// Nothing learned about nobody changes anything.
    #[test]
    fn an_update_without_anybody_concerns_nobody() {
        let own = owned_user_id!("@robin:example.org");
        let held = [owned_user_id!("@dov:example.org")];
        assert!(!concerns(&IdentityUpdates::default(), &own, &held));
    }
}
