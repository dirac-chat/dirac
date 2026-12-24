//! The keys of a room's history that were to go with an invitation, and wait
//! because the invitee has another identity than the one the user verified by
//! hand (`replaced`): the invitation itself went. They go by themselves once
//! the person is verified again or the user gives their verification up, also
//! after a restart, and are forgotten after a week, as a message is given up
//! on. A share that fails then is tried again, ever less often.
//!
//! The person's devices take them for a day after they joined the room
//! (`HISTORY_ACCEPTED_FOR`). Once that is over nothing waits any more, and the
//! page says for the rest of the week that it is too late.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use futures_util::StreamExt;
use matrix_sdk::{
    HISTORY_ACCEPTED_FOR, HistoryNotShared, Room, RoomState,
    encryption::identities::UserIdentity,
    ruma::{OwnedRoomId, OwnedUserId, RoomId, UserId, events::room::member::MembershipState},
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use dirac_protocol::{
    BackendError,
    rooms::{HeldHistory as Shown, HistoryShare, RoomParams},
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
/// How long after a failure it is tried again, twice as long after each more.
const FIRST_PAUSE: Duration = Duration::from_secs(60);
/// The longest such pause.
const LONGEST_PAUSE: Duration = Duration::from_secs(6 * 60 * 60);
/// How often what waits is looked at though nothing was heard: whether its time
/// is over. The look asks nobody.
const LOOK_EVERY: Duration = Duration::from_secs(60 * 60);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Held {
    room_id: OwnedRoomId,
    user_id: OwnedUserId,
    /// When the invitation went that it was to go with.
    since: u64,
    /// The person joined too long ago for the keys to reach them.
    #[serde(default)]
    too_late: bool,
}

/// A share that failed after the user decided.
struct Failed {
    share: HistoryShare,
    tries: u32,
    /// When it is tried again, in milliseconds since the epoch.
    again_at: u64,
}

type Key = (OwnedRoomId, OwnedUserId);

#[derive(Default)]
pub(crate) struct HeldHistory {
    /// The record as the store has it; None until it was read.
    held: tokio::sync::Mutex<Option<Vec<Held>>>,
    changed: watch::Sender<()>,
    /// One share of what waited at a time, so that nothing goes twice.
    sharing: tokio::sync::Mutex<()>,
    /// What became of what went by itself, until the page asks.
    became: Mutex<HashMap<Key, HistoryShare>>,
    failed: Mutex<HashMap<Key, Failed>>,
}

/// How long after `tries` failures the next try is.
fn pause(tries: u32) -> Duration {
    FIRST_PAUSE
        .saturating_mul(1 << tries.saturating_sub(1).min(16))
        .min(LONGEST_PAUSE)
}

/// Whether somebody joined the room longer ago than their devices take its
/// history, as the room's own state on this device has it, which may be old:
/// for showing it alone. The homeserver is asked before anything goes
/// (`Room::share_history_with`), and only its word is kept.
async fn joined_long_ago(room: &Room, user_id: &UserId) -> bool {
    let Ok(Some(member)) = room.get_member_no_sync(user_id).await else {
        return false;
    };
    *member.membership() == MembershipState::Join
        && member.event().timestamp().is_some_and(|joined_at| {
            let accepted_for = HISTORY_ACCEPTED_FOR.as_millis() as u64;
            now_ms().saturating_sub(joined_at.into()) >= accepted_for
        })
}

/// Whether trying again later can change what became of a share.
fn may_go_later(shared: &matrix_sdk::Result<usize>) -> bool {
    use matrix_sdk::Error;
    match shared {
        Ok(_) => false,
        // A device that was just set up may still have to be signed.
        Err(Error::HistoryNotShared(why)) => matches!(
            why,
            HistoryNotShared::IdentityReplaced | HistoryNotShared::NoDevices
        ),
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
        self.held_history.failed.lock().unwrap().remove(&key);
    }

    /// Records that the keys of the room's history wait for `user_id`.
    /// `invited`: for an invitation that just went, and not for an earlier one.
    pub(super) async fn hold_history(&self, room_id: &RoomId, user_id: &UserId, invited: bool) {
        self.forget_history_outcome(room_id, user_id);
        let entry = Held {
            room_id: room_id.to_owned(),
            user_id: user_id.to_owned(),
            since: now_ms(),
            too_late: false,
        };
        let held =
            self.change_held(
                |held| match held.iter_mut().find(|one| one.is(room_id, user_id)) {
                    Some(one) if invited => *one = entry,
                    Some(_) => {}
                    None => held.push(entry),
                },
            );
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

    /// The keys that wait for `user_id` can no longer reach them.
    async fn too_late(&self, room_id: &RoomId, user_id: &UserId) {
        let over = self.change_held(|held| {
            for one in held.iter_mut().filter(|one| one.is(room_id, user_id)) {
                one.too_late = true;
            }
        });
        if let Err(error) = over.await {
            tracing::warn!(message = %error.message, "the history's keys are still said to wait");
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
        if let Err(error) = &shared {
            tracing::warn!(%error, "the room's history was not shared");
        }
        let goes_later = may_go_later(&shared);
        let share = super::room::history_share(shared);
        let key = (room_id.to_owned(), user_id.to_owned());
        let failures = self.held_history.failed.lock().unwrap().remove(&key);
        match &share {
            HistoryShare::IdentityReplaced => self.hold_history(room_id, user_id, false).await,
            HistoryShare::TooLate => self.too_late(room_id, user_id).await,
            _ if !goes_later => self.let_history_go(room_id, user_id).await,
            _ => {
                let waits = self.held_history().await?;
                if waits.iter().any(|one| one.is(room_id, user_id)) {
                    let tries = failures.map_or(0, |failed| failed.tries) + 1;
                    let failed = Failed {
                        share: share.clone(),
                        tries,
                        again_at: now_ms().saturating_add(pause(tries).as_millis() as u64),
                    };
                    self.held_history.failed.lock().unwrap().insert(key, failed);
                    self.held_history.changed.send_replace(());
                }
            }
        }
        Ok(share)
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

    /// Sends what waits for nobody's identity any more. Says when to look
    /// again though nothing is heard, or `None` when nothing waits.
    async fn share_what_was_held(&self) -> Option<Duration> {
        let held = match self.held_history().await {
            Ok(held) => held,
            Err(error) => {
                tracing::warn!(message = %error.message, "could not tell whose history keys wait");
                return Some(LOOK_EVERY);
            }
        };
        let mut next = None;
        for Held {
            room_id,
            user_id,
            since,
            too_late,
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
            next.get_or_insert(LOOK_EVERY);
            if too_late {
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
            if !waits.iter().any(|one| one.is(&room_id, &user_id)) {
                continue;
            }
            let key = (room_id.clone(), user_id.clone());
            // One that failed has its pause, whatever is heard of identities.
            let pause = |active: &Self| {
                let failed = active.held_history.failed.lock().unwrap();
                let again_at = failed.get(&key).map(|failed| failed.again_at);
                again_at.map(|at| Duration::from_millis(at.saturating_sub(now_ms())))
            };
            if pause(self).is_none_or(|pause| pause.is_zero())
                && let Ok(share) = self.share_held(&room_id, &user_id).await
                && matches!(share, HistoryShare::Sent { .. } | HistoryShare::NoKeys)
            {
                let mut became = self.held_history.became.lock().unwrap();
                became.insert(key.clone(), share);
            }
            if let Some(pause) = pause(self) {
                next = next.map(|next: Duration| next.min(pause.max(Duration::from_secs(1))));
            }
        }
        next
    }

    /// The `heldHistory` stream.
    pub(super) async fn held_history_stream(
        &self,
        params: RoomParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let room = self.room(&params.room_id)?;
        let mut identities = std::pin::pin!(self.identities().await?);
        let mut changed = self.held_history.changed.subscribe();
        let mut shown: Option<Vec<Shown>> = None;
        loop {
            let mut now = Vec::new();
            for held in self.held_history().await? {
                if held.room_id != room.room_id() {
                    continue;
                }
                let share = if held.too_late {
                    HistoryShare::TooLate
                } else if self.was_replaced(&held.user_id).await? {
                    if joined_long_ago(&room, &held.user_id).await {
                        HistoryShare::TooLate
                    } else {
                        HistoryShare::IdentityReplaced
                    }
                } else {
                    let key = (held.room_id, held.user_id.clone());
                    let failed = self.held_history.failed.lock().unwrap();
                    let share = failed.get(&key).map(|failed| failed.share.clone());
                    // It goes now.
                    let Some(share) = share else { continue };
                    share
                };
                now.push(Shown {
                    user_id: held.user_id.to_string(),
                    share,
                });
            }
            now.sort_by(|one, other| one.user_id.cmp(&other.user_id));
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
                // It may have become too late.
                () = matrix_sdk::sleep::sleep(LOOK_EVERY) => {}
            }
        }
    }
}

impl Held {
    fn is(&self, room_id: &RoomId, user_id: &UserId) -> bool {
        self.room_id == room_id && self.user_id == user_id
    }
}

/// Sends what waited once it waits for nobody any more: at the start, whenever
/// an identity changes, and after a pause where it failed. Runs for as long as
/// the account is logged in.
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
    let mut identities = std::pin::pin!(identities);
    let mut changed = active.held_history.changed.subscribe();
    loop {
        changed.mark_unchanged();
        let next = active.share_what_was_held().await;
        let look_again = async {
            match next {
                Some(pause) => matrix_sdk::sleep::sleep(pause).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            update = identities.next() => if update.is_none() {
                return;
            },
            changed = changed.changed() => if changed.is_err() {
                return;
            },
            () = look_again => {}
        }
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
        assert!(may_go_later(&not_shared(HistoryNotShared::NoDevices)));
        assert!(may_go_later(&Err(Error::UnknownError("offline".into()))));
        assert!(!may_go_later(&Ok(1)));
        assert!(!may_go_later(&Err(Error::HistoryRecipientNotInRoom)));
        for why in [
            HistoryNotShared::JoinedLongAgo,
            HistoryNotShared::NoKeys,
            HistoryNotShared::NotInRoom,
            HistoryNotShared::NotVisible,
        ] {
            assert!(!may_go_later(&not_shared(why)));
        }
    }

    #[test]
    fn a_share_that_fails_is_tried_less_and_less_often() {
        assert_eq!(pause(1), FIRST_PAUSE);
        assert_eq!(pause(2), FIRST_PAUSE * 2);
        assert_eq!(pause(3), FIRST_PAUSE * 4);
        assert_eq!(pause(10), LONGEST_PAUSE);
        assert_eq!(pause(u32::MAX), LONGEST_PAUSE);
    }

    /// What was recorded before it could be too late is read as waiting.
    #[test]
    fn an_older_record_is_read() {
        let stored = r#"[{"room_id":"!r:example.org","user_id":"@dov:example.org","since":5}]"#;
        let held: Vec<Held> = serde_json::from_str(stored).unwrap();
        assert_eq!(held[0].since, 5);
        assert!(!held[0].too_late);
    }
}
