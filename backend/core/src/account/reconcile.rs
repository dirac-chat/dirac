//! Keeps the SDK's set of joined rooms equal to the homeserver's.
//!
//! Sliding sync tells a client that it left a room by sending the room once
//! more with the leave event. That signal can be lost: some servers never
//! send it, and Synapse drops it when it resets a sliding sync session that
//! was offline for long. The SDK then lists rooms the account is no longer
//! in, forever. So the backend compares against `GET /joined_rooms` after
//! startup and from time to time, and marks the extras as left.

use std::{collections::BTreeSet, sync::Arc, time::Duration};

use matrix_sdk::{
    ruma::{OwnedRoomId, api::client::membership::joined_rooms},
    sleep::sleep,
};
use matrix_sdk_ui::room_list_service::RoomListLoadingState;

use super::Active;

/// How long after the room list loads the first comparison runs. Leaves that
/// the server does signal arrive within the first few sync responses.
const SETTLE: Duration = Duration::from_secs(20);
const INTERVAL: Duration = Duration::from_secs(30 * 60);

impl Active {
    /// Returns how many stale rooms were marked as left.
    pub(crate) async fn reconcile_joined_rooms(&self) -> Result<usize, matrix_sdk::Error> {
        let server: BTreeSet<OwnedRoomId> = self
            .client
            .send(joined_rooms::v3::Request::new())
            .await?
            .joined_rooms
            .into_iter()
            .collect();
        let stale: Vec<_> = self
            .client
            .joined_rooms()
            .into_iter()
            .filter(|room| !server.contains(room.room_id()))
            .collect();
        let mut fixed = 0;
        for room in &stale {
            // Asking to leave a room the account already left is refused or
            // ignored by the server; either way the SDK then records the
            // room as left.
            match room.leave().await {
                Ok(()) => fixed += 1,
                Err(error) => {
                    tracing::warn!(room = %room.room_id(), %error, "could not mark a stale room as left")
                }
            }
        }
        Ok(fixed)
    }
}

pub(super) async fn reconcile_task(active: Arc<Active>) {
    let mut loading = active.room_list.loading_state();
    while !matches!(loading.get(), RoomListLoadingState::Loaded { .. }) {
        if loading.next().await.is_none() {
            return;
        }
    }
    sleep(SETTLE).await;
    loop {
        match active.reconcile_joined_rooms().await {
            Ok(0) => {}
            Ok(fixed) => tracing::info!(fixed, "marked stale rooms as left"),
            Err(error) => {
                tracing::debug!(%error, "could not compare joined rooms with the homeserver")
            }
        }
        sleep(INTERVAL).await;
    }
}
