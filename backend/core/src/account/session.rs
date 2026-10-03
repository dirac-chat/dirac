//! The `session` stream, and the account's summary for the switcher.

use std::{sync::Arc, time::Duration};

use dirac_protocol::{
    accounts::UnreadTotals,
    session::{RecoveryState, Session, SyncState},
};
use futures_util::{StreamExt, stream::select_all};
use matrix_sdk::{
    RoomState,
    encryption::{VerificationState, recovery::RecoveryState as SdkRecoveryState},
    sleep::sleep,
};
use matrix_sdk_ui::{
    room_list_service::{RoomListLoadingState, State as RoomListState},
    sync_service::State,
};

use super::{Active, Inner};
use crate::{conn::Emitter, error::Result, util::boxed};

fn sync_state(state: &State) -> (SyncState, Option<String>) {
    match state {
        State::Idle | State::Terminated => (SyncState::Idle, None),
        State::Running => (SyncState::Running, None),
        State::Error(error) => (SyncState::Error, Some(error.to_string())),
        State::Offline => (SyncState::Offline, None),
    }
}

/// Whether the room list service has had a sync response in this run.
///
/// The service starts every run at `Init` and moves on only when a response
/// has been applied. An error or a stop names the state the failed request
/// was meant to reach: `SettingUp` while no response has come yet, a later
/// state after one has. (`RoomListLoadingState` cannot tell: it starts a run
/// at `Loaded` when the previous run stored the number of rooms.)
fn has_synced(state: &RoomListState) -> bool {
    match state {
        RoomListState::Init => false,
        RoomListState::SettingUp | RoomListState::Recovering | RoomListState::Running => true,
        RoomListState::Error { from } | RoomListState::Terminated { from } => {
            !matches!(**from, RoomListState::Init | RoomListState::SettingUp)
        }
    }
}

impl Active {
    /// Waits until the first sync response of this run has been applied,
    /// and with it everything the homeserver has that the store had not.
    /// Never returns while the homeserver cannot be reached.
    pub(super) async fn first_sync(&self) {
        let mut states = self.sync.room_list_service().state();
        loop {
            if has_synced(&states.get()) {
                return;
            }
            if states.next().await.is_none() {
                std::future::pending::<()>().await;
            }
        }
    }

    fn session(&self) -> Session {
        let (sync, sync_error) = sync_state(&self.sync.state().get());
        let (room_list_loaded, room_count) = match self.room_list.loading_state().get() {
            RoomListLoadingState::NotLoaded => (false, None),
            RoomListLoadingState::Loaded {
                maximum_number_of_rooms,
            } => (true, maximum_number_of_rooms),
        };
        let recovery = match self.client.encryption().recovery().state() {
            SdkRecoveryState::Unknown => RecoveryState::Unknown,
            SdkRecoveryState::Enabled => RecoveryState::Enabled,
            SdkRecoveryState::Disabled => RecoveryState::Disabled,
            SdkRecoveryState::Incomplete => RecoveryState::Incomplete,
        };
        Session {
            user_id: self.user_id.to_string(),
            device_id: self
                .client
                .device_id()
                .map(|d| d.to_string())
                .unwrap_or_default(),
            homeserver: self.client.homeserver().to_string(),
            sync,
            sync_error,
            room_list_loaded,
            room_count,
            recovery,
            verified: self.client.encryption().verification_state().get()
                == VerificationState::Verified,
        }
    }

    pub(super) async fn session_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut changes = select_all([
            boxed(self.sync.state().map(|_| ())),
            boxed(self.room_list.loading_state().map(|_| ())),
            boxed(
                self.client
                    .encryption()
                    .recovery()
                    .state_stream()
                    .map(|_| ()),
            ),
            boxed(self.client.encryption().verification_state().map(|_| ())),
        ]);
        let mut last = None;
        loop {
            let session = self.session();
            if last.as_ref() != Some(&session) {
                emitter.snap(&session);
                last = Some(session);
            }
            if changes.next().await.is_none() {
                return Ok(());
            }
        }
    }

    fn unread_totals(&self) -> UnreadTotals {
        let mut totals = UnreadTotals::default();
        for room in self.client.rooms() {
            if room.state() != RoomState::Joined {
                continue;
            }
            totals.notifications += room.num_unread_notifications().min(u32::MAX as u64) as u32;
            totals.mentions += room.num_unread_mentions().min(u32::MAX as u64) as u32;
        }
        totals
    }
}

/// Keeps the account's summary current for as long as it is logged in.
pub(super) async fn summary_task(inner: Arc<Inner>, active: Arc<Active>) {
    // The profile comes from the server once per run; the stored copy from
    // the last run is shown until then.
    let profile_inner = inner.clone();
    let profile_client = active.client.clone();
    let profile = async move {
        if let Ok(Some(url)) = profile_client.account().get_cached_avatar_url().await {
            profile_inner.update_summary(|s| s.avatar_url = Some(url.to_string()));
        }
        match profile_client.account().fetch_user_profile().await {
            Ok(profile) => {
                let display_name = profile
                    .get_static::<matrix_sdk::ruma::api::client::profile::DisplayName>()
                    .ok()
                    .flatten();
                let avatar_url = profile
                    .get_static::<matrix_sdk::ruma::api::client::profile::AvatarUrl>()
                    .ok()
                    .flatten();
                profile_inner.update_summary(|s| {
                    s.display_name = display_name;
                    s.avatar_url = avatar_url.map(|u| u.to_string());
                });
            }
            Err(error) => tracing::debug!(%error, "could not fetch the account's profile"),
        }
    };

    let mut sync_states = active.sync.state();
    let mut rooms = active.client.room_info_notable_update_receiver();
    let updates = async {
        loop {
            let (sync, _) = sync_state(&sync_states.get());
            let unread = active.unread_totals();
            inner.update_summary(|s| {
                s.sync = sync;
                s.unread = unread;
            });
            tokio::select! {
                state = sync_states.next() => {
                    if state.is_none() {
                        return;
                    }
                }
                update = rooms.recv() => {
                    if matches!(update, Err(tokio::sync::broadcast::error::RecvError::Closed)) {
                        return;
                    }
                    // Room updates come in bursts; one recount covers a burst.
                    sleep(Duration::from_millis(250)).await;
                    rooms = rooms.resubscribe();
                }
            }
        }
    };
    futures_util::join!(profile, updates);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_response_counts_as_synced() {
        use RoomListState::*;
        let failed = |from: RoomListState| Error {
            from: Box::new(from),
        };
        let stopped = |from: RoomListState| Terminated {
            from: Box::new(from),
        };
        assert!(!has_synced(&Init));
        assert!(!has_synced(&failed(SettingUp)));
        assert!(!has_synced(&stopped(SettingUp)));
        assert!(has_synced(&SettingUp));
        assert!(has_synced(&Running));
        assert!(has_synced(&Recovering));
        assert!(has_synced(&failed(Running)));
        assert!(has_synced(&stopped(Recovering)));
    }
}
