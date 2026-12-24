//! The keys of a room's history that were to go with an invitation, and wait
//! because the invitee has another identity than the one the user verified by
//! hand (`replaced`): the invitation itself went. They go by themselves once
//! the person is verified again or the user gives their verification up, also
//! after a restart, and are forgotten after a week, as a message is given up
//! on.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use futures_util::StreamExt;
use matrix_sdk::{
    HistoryNotShared, RoomState,
    encryption::identities::UserIdentity,
    ruma::{OwnedRoomId, OwnedUserId, RoomId, UserId},
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use dirac_protocol::{
    BackendError,
    rooms::{HistoryShare, RoomParams},
};

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
    util::now_ms,
};

/// What waits, in the state store.
const KEY: &[u8] = b"dirac.held_history";
/// How long it waits.
const PATIENCE_MS: u64 = 7 * 24 * 60 * 60 * 1000;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Held {
    room_id: OwnedRoomId,
    user_id: OwnedUserId,
    /// When it was held first.
    since: u64,
}

#[derive(Default)]
pub(crate) struct HeldHistory {
    /// The record as the store has it; None until it was read.
    held: tokio::sync::Mutex<Option<Vec<Held>>>,
    changed: watch::Sender<()>,
    /// One share of what waited at a time, so that nothing goes twice.
    sharing: tokio::sync::Mutex<()>,
    /// What became of what went by itself, until the page asks.
    became: Mutex<HashMap<(OwnedRoomId, OwnedUserId), HistoryShare>>,
}

/// Whether trying again later can change what became of a share.
fn may_go_later(shared: &matrix_sdk::Result<usize>) -> bool {
    use matrix_sdk::Error;
    match shared {
        Ok(_) => false,
        Err(Error::HistoryNotShared(why)) => *why == HistoryNotShared::IdentityReplaced,
        Err(Error::HistoryRecipientNotInRoom) => false,
        // No connection, or a homeserver in trouble.
        Err(_) => true,
    }
}

impl Active {
    async fn held_history(&self) -> Result<Vec<Held>> {
        let mut held = self.held_history.held.lock().await;
        self.read_held(&mut held).await?;
        Ok(held.clone().unwrap_or_default())
    }

    async fn read_held(&self, held: &mut Option<Vec<Held>>) -> Result<()> {
        if held.is_none() {
            let stored = self
                .client
                .state_store()
                .get_custom_value(KEY)
                .await
                .context("reading whose history keys wait")?;
            *held = Some(
                stored
                    .and_then(|stored| crate::util::from_json_slice(&stored).ok())
                    .unwrap_or_default(),
            );
        }
        Ok(())
    }

    async fn change_held(&self, change: impl FnOnce(&mut Vec<Held>)) -> Result<()> {
        let mut held = self.held_history.held.lock().await;
        self.read_held(&mut held).await?;
        let before = held.clone().unwrap_or_default();
        let mut after = before.clone();
        change(&mut after);
        if after == before {
            return Ok(());
        }
        let stored = serde_json::to_vec(&after).context("writing whose history keys wait")?;
        self.client
            .state_store()
            .set_custom_value(KEY, stored)
            .await
            .context("recording whose history keys wait")?;
        *held = Some(after);
        self.held_history.changed.send_replace(());
        Ok(())
    }

    /// What became of an earlier share is old news: somebody is invited anew.
    pub(super) fn forget_history_outcome(&self, room_id: &RoomId, user_id: &UserId) {
        let key = (room_id.to_owned(), user_id.to_owned());
        self.held_history.became.lock().unwrap().remove(&key);
    }

    /// Records that the keys of the room's history wait for `user_id`.
    pub(super) async fn hold_history(&self, room_id: &RoomId, user_id: &UserId) {
        self.forget_history_outcome(room_id, user_id);
        let entry = Held {
            room_id: room_id.to_owned(),
            user_id: user_id.to_owned(),
            since: now_ms(),
        };
        let held = self.change_held(|held| {
            if !held.iter().any(|one| one.is(room_id, user_id)) {
                held.push(entry);
            }
        });
        if let Err(error) = held.await {
            tracing::warn!(message = %error.message, "the history's keys do not go by themselves");
        }
    }

    /// The room's history no longer waits for `user_id`: it went, or they are
    /// not to get it.
    pub(super) async fn let_history_go(&self, room_id: &RoomId, user_id: &UserId) {
        let gone = self.change_held(|held| held.retain(|one| !one.is(room_id, user_id)));
        if let Err(error) = gone.await {
            tracing::warn!(message = %error.message, "the history's keys may go once more");
        }
    }

    /// Shares the keys of the room's history with somebody. What waited for
    /// them and went by itself is not sent again: this says what became of it.
    pub(super) async fn share_history_now(
        &self,
        room_id: &RoomId,
        user_id: &UserId,
    ) -> Result<HistoryShare> {
        let _alone = self.held_history.sharing.lock().await;
        let key = (room_id.to_owned(), user_id.to_owned());
        let became = self.held_history.became.lock().unwrap().remove(&key);
        if let Some(became) = became {
            return Ok(became);
        }
        self.share_held(room_id, user_id).await
    }

    async fn share_held(&self, room_id: &RoomId, user_id: &UserId) -> Result<HistoryShare> {
        let shared = self
            .room(room_id.as_str())?
            .share_history_with(user_id)
            .await;
        match &shared {
            Err(matrix_sdk::Error::HistoryNotShared(HistoryNotShared::IdentityReplaced)) => {
                self.hold_history(room_id, user_id).await;
            }
            shared if !may_go_later(shared) => self.let_history_go(room_id, user_id).await,
            _ => {}
        }
        if let Err(error) = &shared {
            tracing::warn!(%error, "the room's history was not shared");
        }
        Ok(super::room::history_share(shared))
    }

    /// Whether somebody has another identity than the verified one, as this
    /// device knows it.
    async fn was_replaced(&self, user_id: &UserId) -> Result<bool> {
        let identity = self
            .client
            .encryption()
            .get_user_identity(user_id)
            .await
            .map_err(|e| BackendError::internal(format!("reading the user's identity: {e}")))?;
        Ok(identity.is_some_and(|one: UserIdentity| one.was_replaced_after_verification()))
    }

    /// Sends what waits for nobody's identity any more.
    async fn share_what_was_held(&self) {
        let held = match self.held_history().await {
            Ok(held) => held,
            Err(error) => {
                tracing::warn!(message = %error.message, "could not tell whose history keys wait");
                return;
            }
        };
        for Held {
            room_id,
            user_id,
            since,
        } in held
        {
            let joined = self
                .client
                .get_room(&room_id)
                .is_some_and(|room| room.state() == RoomState::Joined);
            if !joined || now_ms().saturating_sub(since) > PATIENCE_MS {
                self.let_history_go(&room_id, &user_id).await;
                continue;
            }
            match self.was_replaced(&user_id).await {
                Ok(false) => {}
                Ok(true) => continue,
                Err(error) => {
                    tracing::warn!(message = %error.message, "could not tell whom the history waits for");
                    continue;
                }
            }
            let _alone = self.held_history.sharing.lock().await;
            // The page may have asked meanwhile, or the invitation been taken
            // back.
            let waits = self.held_history().await.unwrap_or_default();
            let key = (room_id.clone(), user_id.clone());
            // One that failed is tried again at the next start, or by the
            // user, not at every news of somebody's identity.
            let failed = self.held_history.became.lock().unwrap().contains_key(&key);
            if failed || !waits.iter().any(|one| one.is(&room_id, &user_id)) {
                continue;
            }
            if let Ok(share) = self.share_held(&room_id, &user_id).await
                && !matches!(share, HistoryShare::IdentityReplaced)
            {
                let mut became = self.held_history.became.lock().unwrap();
                became.insert(key, share);
            }
        }
    }

    /// The `heldHistory` stream.
    pub(super) async fn held_history_stream(
        &self,
        params: RoomParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room_id = self.room(&params.room_id)?.room_id().to_owned();
        let mut identities = std::pin::pin!(self.identities().await?);
        let mut changed = self.held_history.changed.subscribe();
        let mut shown: Option<Vec<OwnedUserId>> = None;
        loop {
            let mut now = Vec::new();
            for held in self.held_history().await? {
                if held.room_id == room_id && self.was_replaced(&held.user_id).await? {
                    now.push(held.user_id);
                }
            }
            now.sort();
            if shown.as_ref() != Some(&now) {
                emitter.snap(&now);
                shown = Some(now);
            }
            tokio::select! {
                update = identities.next() => if update.is_none() {
                    return Ok(());
                },
                changed = changed.changed() => if changed.is_err() {
                    return Ok(());
                },
            }
        }
    }
}

impl Held {
    fn is(&self, room_id: &RoomId, user_id: &UserId) -> bool {
        self.room_id == room_id && self.user_id == user_id
    }
}

/// Sends what waited once it waits for nobody any more: at the start, and
/// whenever an identity changes. Runs for as long as the account is logged in.
pub(super) async fn share_held_history(active: Arc<Active>) {
    // Before the first look, so that no change is missed.
    let identities = match active.identities().await {
        Ok(identities) => identities,
        Err(error) => {
            tracing::warn!(message = %error.message, "held history keys wait for the next start");
            return;
        }
    };
    if active.queue_gate.released().await.is_err() {
        return;
    }
    active.share_what_was_held().await;
    let mut identities = std::pin::pin!(identities);
    while identities.next().await.is_some() {
        active.share_what_was_held().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What only the connection kept back is tried again; what the room or the
    /// person decides is not.
    #[test]
    fn only_what_can_change_waits_on() {
        use matrix_sdk::Error;
        let not_shared = |why| Err(Error::HistoryNotShared(why));
        assert!(may_go_later(&not_shared(
            HistoryNotShared::IdentityReplaced
        )));
        assert!(may_go_later(&Err(Error::UnknownError("offline".into()))));
        assert!(!may_go_later(&Ok(1)));
        assert!(!may_go_later(&Err(Error::HistoryRecipientNotInRoom)));
        for why in [
            HistoryNotShared::NoDevices,
            HistoryNotShared::NoKeys,
            HistoryNotShared::NotInRoom,
            HistoryNotShared::NotVisible,
        ] {
            assert!(!may_go_later(&not_shared(why)));
        }
    }
}
