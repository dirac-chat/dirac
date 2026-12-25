//! The `session` stream, and the account's summary for the switcher.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode, Json,
    accounts::UnreadTotals,
    session::{RecoveryState, Session, SyncState},
};
use futures_util::{StreamExt, stream::select_all};
use matrix_sdk::{
    Room, RoomState,
    encryption::{CryptoStoreError, recovery::RecoveryState as SdkRecoveryState},
    ruma::{
        OwnedMxcUri, OwnedRoomId, RoomId,
        api::client::profile::{AvatarUrl, DisplayName},
        events::room::member::{MembershipState, SyncRoomMemberEvent},
    },
    sleep::sleep,
};
use matrix_sdk_ui::{
    room_list_service::{RoomListLoadingState, State as RoomListState},
    sync_service::State,
};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, watch};

use super::{
    Active, Inner, ledger,
    stall::Reach,
    unread::{Rules, Touch},
};
use crate::{conn::Emitter, error::Result, util::boxed};

/// The sync's state as the session shows it. `ended`: the homeserver ended
/// the session, and the sync was stopped for it; the SDK may still name the
/// answer that ended it as an error. Otherwise by how well the homeserver is
/// reached ([`super::stall`]) rather than by what the SDK's sync does: it
/// stops for a moment and starts again on failures nobody is to hear of.
fn sync_state(state: &State, ended: bool, reach: Reach) -> SyncState {
    match state {
        _ if ended => SyncState::Idle,
        State::Idle | State::Terminated => SyncState::Idle,
        _ if reach == Reach::Lost => SyncState::Offline,
        // One that stopped on an error is started again.
        State::Running | State::Error(_) | State::Offline => SyncState::Running,
    }
}

/// Whether the room list service has had a sync response in this run.
///
/// The service starts every run at `Init` and moves on only when a response
/// has been applied. An error or a stop names the state the failed request
/// was meant to reach: `SettingUp` while no response has come yet, a later
/// state after one has. (`RoomListLoadingState` cannot tell: it starts a run
/// at `Loaded` when the previous run stored the number of rooms.)
pub(super) fn has_synced(state: &RoomListState) -> bool {
    match state {
        RoomListState::Init => false,
        RoomListState::SettingUp | RoomListState::Recovering | RoomListState::Running => true,
        RoomListState::Error { from } | RoomListState::Terminated { from } => {
            !matches!(**from, RoomListState::Init | RoomListState::SettingUp)
        }
    }
}

/// Whether the events of the sync response being taken in now are news to
/// announce (`notifications::live_updates`): the state is the one the
/// response before it left. v1.9.3 announced only while its sync ran on
/// (`SYNCING`), and took in the first response of a run, and the first
/// after a request failed, before it said so: neither was announced. Here
/// the first response of a run comes in `Init`, and the first after a
/// failed request in `Error` (or `Terminated`, a stopped sync started
/// again); the second after it, in `Recovering`, is news again.
pub(super) fn announces(state: &RoomListState) -> bool {
    matches!(
        state,
        RoomListState::SettingUp | RoomListState::Recovering | RoomListState::Running
    )
}

impl Active {
    /// Whether what the sync brings now is news (`announces`), and for the
    /// sync to tell: in the background, the pushes tell it.
    pub(super) fn announcing(&self) -> bool {
        announces(&self.sync.room_list_service().state().get()) && !*self.background_now.borrow()
    }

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

    /// Waits until this run's syncs have brought every room, with the app in
    /// front: what is asked of the homeserver or written to it then is not
    /// for a sync that runs briefly in the background (`brief`), which ends
    /// at any moment and shows nobody the user as active.
    pub(super) async fn whole_list(&self) {
        use matrix_sdk_ui::room_list_service::State;
        let service = self.sync.room_list_service();
        // It starts over with its first rooms after an absence, and is whole
        // for a moment then.
        loop {
            self.until_in_front().await;
            let mut states = service.state();
            while !matches!(states.get(), State::Running) {
                if states.next().await.is_none() {
                    return;
                }
            }
            service.wait_until_all_rooms_fully_loaded().await;
            if matches!(service.state().get(), State::Running) && !*self.background_now.borrow() {
                return;
            }
        }
    }

    /// Whether this device is verified now, as the `session` stream says:
    /// `None` while that is unknown or could not be read. Every decision
    /// that rests on this device's verification reads it here, at the point
    /// where it is used.
    pub(super) async fn own_device_verified(&self) -> Option<bool> {
        self.own_device_verification().await.ok().flatten()
    }

    /// Reads the stored identity and its signature independently of the
    /// SDK's verification observable, which can wait for secret storage over
    /// HTTP.
    /// What the latest answer of the homeserver about the account's keys
    /// says of this device's own keys as the store has them now: `None`
    /// while there is no answer yet, `Some(false)` when it contradicts them,
    /// see `devices::contradicts_own_keys()`. Read against the store each
    /// time, so that the SDK taking in what the answer served settles it at
    /// once; a store that cannot be read is an error, never agreement.
    pub(super) async fn own_keys_agree(
        &self,
    ) -> std::result::Result<Option<bool>, CryptoStoreError> {
        let Some(served) = self.served_own_keys.lock().unwrap().answer.clone() else {
            return Ok(None);
        };
        let Some(device_id) = self.client.device_id() else {
            return Ok(None);
        };
        let encryption = self.client.encryption();
        let Some(device) = encryption.get_own_device().await? else {
            return Ok(Some(false));
        };
        let identity = encryption.get_user_identity(&self.user_id).await?;
        Ok(Some(!super::devices::contradicts_own_keys(
            &served,
            device_id.as_str(),
            device.as_device_keys(),
            identity.as_ref(),
            device.is_cross_signed_by_owner(),
        )))
    }

    async fn own_device_verification(&self) -> std::result::Result<Option<bool>, TrustUnread> {
        let proof = self.own_device_proof().await.map_err(TrustUnread::Store)?;
        if proof != Some(true) {
            return Ok(proof);
        }
        // A positive needs a current answer that agrees: none yet (as after
        // a restart, before the first answer) is unknown, and one that
        // contradicts the store withdraws it at once.
        match self.own_keys_agree().await.map_err(TrustUnread::Store)? {
            Some(true) => Ok(Some(true)),
            Some(false) => Err(TrustUnread::Contradicted),
            None => Ok(None),
        }
    }

    async fn own_device_proof(&self) -> std::result::Result<Option<bool>, CryptoStoreError> {
        if self.identity_damaged.get() {
            return Ok(Some(false));
        }
        let encryption = self.client.encryption();
        let device = encryption.get_own_device().await?;
        if self.identity_damaged.get() {
            return Ok(Some(false));
        }
        let Some(device) = device.filter(|device| !device.is_deleted()) else {
            return Ok(None);
        };
        let signed = device.is_cross_signed_by_owner();
        if self.identity_missing.get() {
            return Ok((!signed).then_some(false));
        }
        // Signed by the identity, and the identity is one this device
        // verified itself. Whoever holds a replacement identity's keys (the
        // user's other device, a homeserver that made it up) can sign this
        // device with it; that leaves the user to verify this device again.
        if device.is_verified_with_cross_signing() {
            return Ok(Some(true));
        }
        if signed {
            return Ok(Some(false));
        }
        // Until the identity is known, the lack of a signature proves nothing.
        Ok(encryption
            .get_user_identity(&self.user_id)
            .await?
            .map(|_| false))
    }

    /// Whether the syncs are answered ([`Reach::Well`]): as it is now, then at
    /// each change. Also false through troubles the session does not show,
    /// and in the background: what waits for it is for the open app.
    pub(super) fn reached(&self) -> crate::util::BoxStream<bool> {
        let sync = self.sync.clone();
        let (ended, reach) = (self.ended.clone(), self.reach.clone());
        let background = self.background_now.clone();
        let came_or_went = futures_util::stream::unfold(background.clone(), async |mut away| {
            away.changed().await.ok().map(|()| ((), away))
        });
        let changes = select_all([
            boxed(sync.state().map(|_| ())),
            boxed(ended.subscribe().map(|_| ())),
            boxed(reach.subscribe().map(|_| ())),
            boxed(came_or_went),
        ]);
        boxed(
            futures_util::stream::once(std::future::ready(()))
                .chain(changes)
                .map(move |()| {
                    matches!(sync.state().get(), State::Running)
                        && !*background.borrow()
                        && !ended.get()
                        && reach.get() == Reach::Well
                }),
        )
    }

    pub(super) fn session(&self, trust: SessionTrust, verification_checking: bool) -> Session {
        let SessionTrust {
            verified,
            error: verification_error,
        } = trust;
        let reach = self.reach.get();
        let sync = sync_state(&self.sync.state().get(), self.ended.get(), reach);
        let reset = self.reset.get();
        let (room_list_loaded, room_count) = match self.room_list.loading_state().get() {
            RoomListLoadingState::NotLoaded => (false, None),
            RoomListLoadingState::Loaded {
                maximum_number_of_rooms,
            } => (true, maximum_number_of_rooms),
        };
        let recovery = match self.client.encryption().recovery().state() {
            // The recovery the SDK sees is the old identity's.
            _ if self.reset_unfinished.get() => RecoveryState::Disabled,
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
            unreachable: (sync == SyncState::Offline)
                .then(|| self.unreachable.get())
                .flatten(),
            refused: sync == SyncState::Running && reach == Reach::Busy,
            room_list_loaded,
            room_count,
            recovery,
            verified,
            verification_error,
            verification_checking,
            reset_progress: reset.map(|(progress, _)| progress),
            reset_id: reset.map(|(_, id)| id),
            identity_replaced: self.identity_replaced.get(),
            identity_damaged: self.identity_damaged.get(),
            identity_missing: self.identity_missing.get(),
            dropped: self.dropped.get(),
        }
    }

    pub(super) async fn device_trust_changes(&self) -> crate::util::BoxStream<()> {
        let encryption = self.client.encryption();
        // Subscribe before reading the initial proof. A keys query may
        // change only the identity, with no entry for our device.
        let identities = encryption.user_identities_stream().await.ok();
        let devices = encryption.devices_stream().await.ok();
        let user = self.user_id.clone();
        let own = self.client.device_id().map(ToOwned::to_owned);
        let devices_user = user.clone();
        boxed(select_all([
            boxed(
                futures_util::stream::iter(identities)
                    .flatten()
                    .filter_map(move |updates| {
                        let changed =
                            updates.new.contains_key(&user) || updates.changed.contains_key(&user);
                        async move { changed.then_some(()) }
                    }),
            ),
            boxed(
                futures_util::stream::iter(devices)
                    .flatten()
                    .filter_map(move |updates| {
                        let changed = (updates.new.is_empty() && updates.changed.is_empty())
                            || own.as_ref().is_some_and(|current| {
                                [
                                    updates.new.get(&devices_user),
                                    updates.changed.get(&devices_user),
                                ]
                                .into_iter()
                                .flatten()
                                .any(|devices| devices.contains_key(current))
                            });
                        async move { changed.then_some(()) }
                    }),
            ),
            boxed(self.identity_damaged.subscribe().map(|_| ())),
            boxed(self.identity_missing.subscribe().map(|_| ())),
        ]))
    }

    pub(super) async fn session_stream(&self, emitter: &Emitter) -> Result<()> {
        self.session_stream_with(emitter, || self.own_device_verification())
            .await
    }

    async fn session_stream_with<F>(
        &self,
        emitter: &Emitter,
        read_trust: impl Fn() -> F + matrix_sdk::SendOutsideWasm,
    ) -> Result<()>
    where
        F: std::future::Future<Output = std::result::Result<Option<bool>, TrustUnread>>
            + matrix_sdk::SendOutsideWasm,
    {
        let mut changes = select_all([
            boxed(self.sync.state().map(|_| false)),
            boxed(self.room_list.loading_state().map(|_| false)),
            boxed(self.client.encryption().verification_state().map(|_| false)),
            boxed(
                self.client
                    .encryption()
                    .recovery()
                    .state_stream()
                    .map(|_| false),
            ),
            boxed(self.ended.subscribe().map(|_| false)),
            boxed(self.reset_unfinished.subscribe().map(|_| false)),
            boxed(self.reset.subscribe().map(|_| false)),
            boxed(self.identity_replaced.subscribe().map(|_| false)),
            boxed(self.unreachable.subscribe().map(|_| false)),
            boxed(self.reach.subscribe().map(|_| false)),
            boxed(self.dropped.subscribe().map(|_| false)),
            boxed(self.served_own_keys_answers.subscribe().map(|_| true)),
        ]);
        // Opening the client only needs the session and room list. Neither
        // their first snapshot nor their updates should wait for crypto.
        // Until this subscription's own read answers, it shows the last
        // read of this sign-in, marked as being checked again: a new
        // subscription (a reconnect, a lost message) never blanks what the
        // user was shown. What acts on it waits for `verification_checking`
        // to clear, and the backend's own decisions read the proof anew
        // (`own_device_verified()`).
        // A read that does not answer within `RECHECK_BOUND` is shown as one
        // that failed ("Could not check…"), and asked again: the last read
        // is never shown as being checked for ever.
        let kept = || *self.session_trust.lock().unwrap();
        let unchecked = SessionTrust {
            verified: None,
            error: true,
        };
        let checking_until = matrix_sdk::ruma::time::Instant::now() + RECHECK_BOUND;
        let overdue =
            || checking_until.saturating_duration_since(matrix_sdk::ruma::time::Instant::now());
        let mut last = self.session(kept(), true);
        emitter.snap(&last);
        let trust_changes = self.device_trust_changes();
        tokio::pin!(trust_changes);
        let trust_changes = loop {
            tokio::select! {
                trust = &mut trust_changes => break trust,
                change = changes.next() => {
                    if change.is_none() {
                        return Ok(());
                    }
                    let session = if last.verification_checking {
                        self.session(kept(), true)
                    } else {
                        self.session(unchecked, false)
                    };
                    if last != session {
                        emitter.snap(&session);
                        last = session;
                    }
                }
                () = sleep(overdue()), if last.verification_checking => {
                    tracing::warn!("this device's verification waits for the crypto store's changes");
                    last = self.session(unchecked, false);
                    emitter.snap(&last);
                }
            }
        };
        let mut changes = select_all([boxed(changes), boxed(trust_changes.map(|_| true))]);
        loop {
            let change = tokio::select! {
                biased;
                change = changes.next() => change,
                trust = read_trust() => {
                    if let Err(error) = &trust {
                        tracing::debug!(%error, "could not read this device's verification");
                        // Told once, and without the store's own words.
                        if !last.verification_error {
                            let contradicted = matches!(error, TrustUnread::Contradicted);
                            tracing::warn!(contradicted, "this device's verification is unread");
                        }
                    }
                    let trust = self.keep_trust(verification_read(trust));
                    let session = self.session(trust, false);
                    if last != session {
                        emitter.snap(&session);
                        last = session;
                    }
                    tokio::select! {
                        change = changes.next() => change,
                        () = sleep(Duration::from_secs(5)), if trust.error => Some(false),
                    }
                }
                // The read did not answer in time: shown as failed, and
                // asked again (every five seconds while it fails).
                () = sleep(if last.verification_checking {
                    overdue()
                } else {
                    Duration::from_secs(5)
                }), if last.verification_checking || last.verification_error => {
                    if last.verification_checking {
                        tracing::warn!("reading this device's verification got no answer");
                        let session = self.session(unchecked, false);
                        emitter.snap(&session);
                        last = session;
                    }
                    Some(false)
                }
            };
            let Some(changed_trust) = change else {
                return Ok(());
            };
            // A change that may move the proof has it read again before the
            // session is published: published unknown in between, it turned
            // what depends on this device being verified off and on again.
            let session = if changed_trust {
                let trust = self.keep_trust(verification_read(read_trust().await));
                self.session(trust, false)
            } else {
                let trust = SessionTrust {
                    verified: last.verified,
                    error: last.verification_error,
                };
                self.session(trust, last.verification_checking)
            };
            if last != session {
                emitter.snap(&session);
                last = session;
            }
        }
    }

    /// What one room adds to the account's totals: its counts after the
    /// rules, as the room list shows them.
    async fn room_totals(&self, room_id: &RoomId, rules: &Arc<Rules>) -> Option<UnreadTotals> {
        let room = self.client.get_room(room_id)?;
        if room.state() != RoomState::Joined || room.is_space() {
            return None;
        }
        let unread = ledger::as_unread(rules, &room, &self.book.shown(&room, rules).await);
        Some(UnreadTotals {
            notifications: unread.notifications,
            mentions: unread.mentions,
        })
    }
}

/// Why this device's verification could not be read.
#[derive(Debug)]
pub(super) enum TrustUnread {
    /// The crypto store could not be read.
    Store(CryptoStoreError),
    /// The homeserver's latest answer about the account's keys contradicts
    /// what the store holds of this device.
    Contradicted,
}

impl std::fmt::Display for TrustUnread {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Store(error) => error.fmt(f),
            Self::Contradicted => f.write_str("the homeserver's answer contradicts our keys"),
        }
    }
}

fn verification_read<E>(proof: std::result::Result<Option<bool>, E>) -> SessionTrust {
    match proof {
        Ok(verified) => SessionTrust {
            verified,
            error: false,
        },
        Err(_) => SessionTrust {
            verified: None,
            error: true,
        },
    }
}

/// How long a subscription shows the last read of this device's
/// verification as being checked again before it says it could not check.
#[cfg(not(test))]
const RECHECK_BOUND: Duration = Duration::from_secs(30);
#[cfg(test)]
const RECHECK_BOUND: Duration = Duration::from_secs(2);

/// A read of this device's verification, as the `session` stream publishes
/// it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct SessionTrust {
    pub verified: Option<bool>,
    /// The read failed.
    pub error: bool,
}

impl Active {
    /// Keeps a read of this device's verification as the last one of this
    /// sign-in, for the next subscription to show until it reads its own.
    fn keep_trust(&self, trust: SessionTrust) -> SessionTrust {
        *self.session_trust.lock().unwrap() = trust;
        trust
    }
}

/// The asks for the account's own profile (`profile.refresh`), and what came
/// of the fetches that answer them. A fetch answers every ask made before it
/// started, the backend's own fetches of the profile included: an ask made
/// while one is under way waits for the next.
pub(crate) struct ProfileAsks {
    /// How many asks were made.
    asked: watch::Sender<u64>,
    /// How many asks the last fetch answered, and the whole profile, if it
    /// got it.
    answered: watch::Sender<(u64, Option<Json>)>,
    /// How many times the profile shown changed other than by a fetch: the
    /// user changed it here, or a sync said it changed.
    revision: std::sync::atomic::AtomicU64,
    /// What is stored follows the newest profile, also when a settings
    /// command and the background fetch both write it.
    storing: tokio::sync::Mutex<()>,
}

impl Default for ProfileAsks {
    fn default() -> Self {
        Self {
            asked: watch::channel(0).0,
            answered: watch::channel((0, None)).0,
            revision: Default::default(),
            storing: Default::default(),
        }
    }
}

impl ProfileAsks {
    /// The profile shown changed other than by a fetch: a fetch under way
    /// does not replace it.
    pub(super) fn changed(&self) {
        self.revision
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    }

    fn revision(&self) -> u64 {
        self.revision.load(std::sync::atomic::Ordering::SeqCst)
    }
}

// The state store is already scoped to this sign-in and cleared with it.
const PROFILE_KEY: &[u8] = b"dirac.ownProfile.v1";

#[derive(Deserialize, Serialize)]
struct StoredProfile {
    display_name: Option<String>,
    avatar_url: Option<String>,
}

impl Active {
    /// Shows the account's name and picture as the last run stored them: before
    /// the account says that it is ready, or a page that shows them already
    /// (another backend's account, or a list kept of it) would lose them for a
    /// moment.
    pub(super) async fn show_stored_profile(&self, inner: &Inner) {
        let store = self.client.state_store();
        let saved = store.get_custom_value(PROFILE_KEY).await.ok().flatten();
        let saved =
            saved.and_then(|bytes| crate::util::from_json_slice::<StoredProfile>(&bytes).ok());
        if let Some(saved) = saved {
            inner.update_summary(|s| {
                s.display_name = saved.display_name;
                s.avatar_url = saved.avatar_url;
            });
        } else if let Ok(Some(url)) = self.client.account().get_cached_avatar_url().await {
            inner.update_summary(|s| s.avatar_url = Some(url.to_string()));
        }
    }

    pub(super) async fn keep_profile(&self, inner: &Inner) {
        let _turn = self.profile_asks.storing.lock().await;
        let summary = inner.summary.get();
        let stored = StoredProfile {
            display_name: summary.display_name,
            avatar_url: summary.avatar_url,
        };
        let Ok(bytes) = serde_json::to_vec(&stored) else {
            return;
        };
        if let Err(error) = self
            .client
            .state_store()
            .set_custom_value(PROFILE_KEY, bytes)
            .await
        {
            tracing::debug!(%error, "could not keep the account's profile");
        }
    }

    /// `profile.refresh`: asks the homeserver for the account's profile,
    /// whose name and picture the account's summary then shows, and answers
    /// all of it once a fetch that started after the ask is through.
    pub(super) async fn refresh_profile(&self) -> Result<Json> {
        let asks = &self.profile_asks;
        let mut answered = asks.answered.subscribe();
        let mut ask = 0;
        asks.asked.send_modify(|asked| {
            *asked += 1;
            ask = *asked;
        });
        let got = answered
            .wait_for(|(covered, _)| *covered >= ask)
            .await
            .map(|answer| answer.1.clone())
            .map_err(|_| BackendError::new(ErrorCode::Cancelled, "the account stopped"))?;
        got.ok_or_else(|| {
            BackendError::new(
                ErrorCode::Network,
                "could not read the account's profile from the homeserver",
            )
        })
    }
}

/// What a room's member event says of the account: its name and picture.
type Said = (Option<String>, Option<String>);

/// When to ask the homeserver for the account's profile again.
#[derive(Default)]
struct ProfileRefresh {
    /// What each room last said of the account, so that a room repeating
    /// itself asks for nothing.
    seen: HashMap<OwnedRoomId, Said>,
    /// Fetches that failed in a row. While there are any, the profile shown
    /// may be stale, and any burst asks again.
    failures: u32,
}

impl ProfileRefresh {
    /// Tries after a failed fetch before waiting for the next burst.
    const RETRIES: u32 = 5;

    /// Whether a burst of the account's member events calls for a fetch: a
    /// room's value changed, a room first seen names the account otherwise
    /// than `shown`, or the last fetch failed.
    fn burst(
        &mut self,
        events: impl IntoIterator<Item = (OwnedRoomId, Said)>,
        shown: &Said,
    ) -> bool {
        let mut ask = self.failures > 0;
        for (room_id, said) in events {
            let before = self.seen.insert(room_id, said.clone());
            ask |= match before {
                Some(before) => before != said,
                None => &said != shown,
            };
        }
        ask
    }

    /// Records how a fetch went; on a failure, how long to wait before the
    /// next try, until the tries run out.
    fn fetched(&mut self, ok: bool) -> Option<Duration> {
        if ok {
            self.failures = 0;
            return None;
        }
        self.failures += 1;
        (self.failures <= Self::RETRIES).then(|| Duration::from_secs(5 << (self.failures - 1)))
    }
}

/// Keeps the account's summary current for as long as it is logged in.
pub(super) async fn summary_task(inner: Arc<Inner>, active: Arc<Active>) {
    // The profile comes from the server at the start of each run, and again
    // whenever the syncs say it changed; the stored copy from the last run is
    // shown until then (`show_stored_profile`).
    let profile_inner = inner.clone();
    let profile_client = active.client.clone();
    let profile_active = active.clone();
    let profile = async move {
        let asks = &profile_active.profile_asks;
        let mut asked = asks.asked.subscribe();
        // Listened to before the fetch, so that no change is missed.
        let changes = profile_client.subscribe_to_own_profile().ok();
        // A change of the profile, made here or on another device, reaches
        // every joined room as a new member event of the account. Homeservers
        // that do not send profiles with the sync (MSC4262) say it that way.
        let (member_events, mut member_changes) = mpsc::unbounded_channel();
        let own = profile_client.user_id().map(ToOwned::to_owned);
        let handle =
            profile_client.add_event_handler(move |event: SyncRoomMemberEvent, room: Room| {
                if let Some(event) = event.as_original()
                    && own.as_ref() == Some(&event.state_key)
                    && event.content.membership == MembershipState::Join
                {
                    let _ = member_events.send((
                        room.room_id().to_owned(),
                        (
                            event.content.displayname.clone(),
                            event.content.avatar_url.as_ref().map(|url| url.to_string()),
                        ),
                    ));
                }
                std::future::ready(())
            });
        let _guard = profile_client.event_handler_drop_guard(handle);
        let show = async |display_name: Option<String>, avatar_url: Option<OwnedMxcUri>| {
            profile_inner.update_summary(|s| {
                s.display_name = display_name;
                s.avatar_url = avatar_url.map(|u| u.to_string());
            });
            profile_active.keep_profile(&profile_inner).await;
        };
        // Every change the syncs bring. The first value of the profile stream
        // is the stored one, which the first fetch replaces.
        let changes = futures_util::stream::iter(changes)
            .flatten()
            .skip(1)
            .map(Some)
            .chain(futures_util::stream::pending());
        futures_util::pin_mut!(changes);
        // A fetch. A change the syncs bring meanwhile is shown at once, and
        // what the fetch got only if nothing changed the profile while it was
        // under way (that change, or the user's own): an answer that left the
        // homeserver before it is older.
        macro_rules! fetch {
            () => {{
                // The asks made by now are answered by this fetch.
                let covered = *asks.asked.borrow();
                let revision = asks.revision();
                let account = profile_client.account();
                let get = account.fetch_user_profile();
                futures_util::pin_mut!(get);
                let got = loop {
                    tokio::select! {
                        got = &mut get => break got,
                        Some(Some(profile)) = changes.next() => {
                            asks.changed();
                            show(
                                profile.get_static::<DisplayName>().ok().flatten(),
                                profile.get_static::<AvatarUrl>().ok().flatten(),
                            ).await;
                        }
                    }
                };
                let got = match got {
                    Ok(profile) => {
                        if asks.revision() == revision {
                            show(
                                profile.get_static::<DisplayName>().ok().flatten(),
                                profile.get_static::<AvatarUrl>().ok().flatten(),
                            ).await;
                        } else {
                            tracing::debug!("the profile changed while it was fetched");
                        }
                        let fields = profile.iter().map(|(name, value)| (name.clone(), value.clone()));
                        Some(Json::Object(fields.collect()))
                    }
                    Err(error) => {
                        tracing::debug!(%error, "could not fetch the account's profile");
                        None
                    }
                };
                let is_read = got.is_some();
                asks.answered.send_replace((covered, got));
                is_read
            }};
        }
        let mut refresh = ProfileRefresh::default();
        let mut retry = refresh.fetched(fetch!());
        loop {
            let wait = retry;
            tokio::select! {
                Some(Some(profile)) = changes.next() => {
                    asks.changed();
                    show(
                        profile.get_static::<DisplayName>().ok().flatten(),
                        profile.get_static::<AvatarUrl>().ok().flatten(),
                    ).await;
                }
                Some(first) = member_changes.recv() => {
                    // One change comes as a burst, one event per room: one
                    // fetch covers it. It asks when a room's member event
                    // changed, or when a room first seen names the account
                    // otherwise than the app shows it; a room where the
                    // account goes by a name of its own asks once.
                    sleep(Duration::from_millis(500)).await;
                    let shown = profile_inner.summary.get();
                    let shown = (shown.display_name.clone(), shown.avatar_url.clone());
                    // Every event of the burst is taken, so that it asks once.
                    let burst = std::iter::once(first)
                        .chain(std::iter::from_fn(|| member_changes.try_recv().ok()));
                    if refresh.burst(burst, &shown) {
                        retry = refresh.fetched(fetch!());
                    }
                }
                // Asked for (`profile.refresh`), unless a fetch that started
                // since answered it already.
                Ok(()) = asked.changed() => {
                    let wanted = *asked.borrow_and_update();
                    if wanted > asks.answered.borrow().0 {
                        retry = refresh.fetched(fetch!());
                    }
                }
                // A fetch that failed is tried again, a few times.
                _ = async {
                    match wait {
                        Some(delay) => sleep(delay).await,
                        None => std::future::pending().await,
                    }
                } => retry = refresh.fetched(fetch!()),
                else => return,
            }
        }
    };

    // While the sync is offline or failing, the homeserver is asked why,
    // as the SDK's client would meet it, at once and then every minute: a
    // refused certificate is said as such instead of "reconnecting". Not
    // for a sync in the background, whose failure nobody sees.
    #[cfg(not(target_family = "wasm"))]
    let diagnosis = {
        let active = active.clone();
        async move {
            let mut states = active.sync.state();
            loop {
                let state = states.get();
                if matches!(state, State::Offline | State::Error(_))
                    && !active.ended.get()
                    && !*active.background_now.borrow()
                {
                    let base = active.client.homeserver().to_string();
                    let why = crate::transport::why_unreachable(
                        &active.client.http_client().raw(),
                        &base,
                    )
                    .await;
                    active.unreachable.set_if_not_eq(why);
                    tokio::select! {
                        next = states.next() => if next.is_none() { return },
                        () = sleep(Duration::from_secs(60)) => {}
                    }
                } else {
                    active.unreachable.set_if_not_eq(None);
                    if states.next().await.is_none() {
                        return;
                    }
                }
            }
        }
    };
    #[cfg(target_family = "wasm")]
    let diagnosis = async {};

    let mut sync_states = active.sync.state();
    let mut ended = active.ended.subscribe();
    let mut reach = active.reach.subscribe();
    let touches = active.touches();
    futures_util::pin_mut!(touches);
    let updates = async {
        // Each room's share, so that a change recounts only the rooms it
        // touched.
        let mut shares: HashMap<OwnedRoomId, UnreadTotals> = HashMap::new();
        let mut recount: Option<HashSet<OwnedRoomId>> = None;
        loop {
            let rules = active.rules();
            match recount.take() {
                None => {
                    shares.clear();
                    for room in active.client.joined_rooms() {
                        let room_id = room.room_id().to_owned();
                        if let Some(share) = active.room_totals(&room_id, &rules).await {
                            shares.insert(room_id, share);
                        }
                    }
                }
                Some(rooms) => {
                    for room_id in rooms {
                        match active.room_totals(&room_id, &rules).await {
                            Some(share) => shares.insert(room_id, share),
                            None => shares.remove(&room_id),
                        };
                    }
                }
            }
            let unread = shares
                .values()
                .fold(UnreadTotals::default(), |sum, share| UnreadTotals {
                    notifications: sum.notifications.saturating_add(share.notifications),
                    mentions: sum.mentions.saturating_add(share.mentions),
                });
            let sync = sync_state(&sync_states.get(), active.ended.get(), active.reach.get());
            inner.update_summary(|s| {
                s.sync = sync;
                s.unread = unread;
            });
            tokio::select! {
                state = sync_states.next() => {
                    if state.is_none() {
                        return;
                    }
                    recount = Some(HashSet::new());
                }
                Some(_) = ended.next() => recount = Some(HashSet::new()),
                Some(_) = reach.next() => recount = Some(HashSet::new()),
                touch = touches.next() => {
                    let Some(touch) = touch else {
                        return;
                    };
                    // Room updates come in bursts; one recount covers a burst.
                    sleep(Duration::from_millis(250)).await;
                    let mut rooms = HashSet::new();
                    let mut all = false;
                    for touch in std::iter::once(touch).chain(std::iter::from_fn(|| {
                        futures_util::FutureExt::now_or_never(touches.next()).flatten()
                    })) {
                        match touch {
                            Touch::Room(room_id) => {
                                rooms.insert(room_id);
                            }
                            Touch::All => all = true,
                        }
                    }
                    recount = (!all).then_some(rooms);
                }
            }
        }
    };
    // The rules read the account's own display name in rooms where it has
    // none of its own.
    let names = async {
        let mut summary = inner.summary.subscribe();
        let matcher = &active.book.matcher;
        matcher.set_global_name(summary.get().display_name);
        while let Some(current) = summary.next().await {
            matcher.set_global_name(current.display_name);
        }
    };
    tokio::select! {
        _ = async { futures_util::join!(profile, updates, diagnosis) } => {}
        _ = names => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_session_does_not_wait_for_device_trust() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let (sender, mut snapshots) = mpsc::unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let stream = tokio::spawn({
            let active = active.clone();
            async move {
                let emitter = Emitter::new(connection, 1);
                active
                    .session_stream_with(&emitter, std::future::pending)
                    .await
            }
        });
        let mut next = async |replaced| {
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(message) = snapshots.recv().await {
                    if let dirac_protocol::Down::Snap { data, .. } = message {
                        let got: Session =
                            serde_json::from_value(data).expect("a session snapshot");
                        if got.identity_replaced == replaced {
                            assert!(!got.homeserver.is_empty());
                            assert_eq!(got.verified, None);
                            return;
                        }
                    }
                }
                panic!("the session stream ended")
            })
            .await
            .expect("session details are published without waiting for trust");
        };
        next(false).await;
        active.identity_replaced.set(true);
        next(true).await;
        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A new subscription (a reconnect, a lost message) shows the last read
    /// of this device's verification, marked as being checked again, until
    /// its own read answers: never unknown in between.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_new_subscription_shows_the_last_verification_while_it_rechecks() {
        use dirac_protocol::Down;

        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let subscribe = |read: Option<bool>| {
            let (sender, snapshots) = mpsc::unbounded_channel();
            let connection = crate::conn::Connection::new(Arc::new(move |message| {
                let _ = sender.send(message);
            }));
            let active = active.clone();
            let stream = tokio::spawn(async move {
                let emitter = Emitter::new(connection, 1);
                match read {
                    Some(proof) => {
                        active
                            .session_stream_with(&emitter, || std::future::ready(Ok(Some(proof))))
                            .await
                    }
                    None => {
                        active
                            .session_stream_with(&emitter, std::future::pending)
                            .await
                    }
                }
            });
            (stream, snapshots)
        };
        let next = async |snapshots: &mut mpsc::UnboundedReceiver<Down>,
                          done: &dyn Fn(&Session) -> bool| {
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(message) = snapshots.recv().await {
                    if let Down::Snap { data, .. } = message {
                        let got: Session =
                            serde_json::from_value(data).expect("a session snapshot");
                        if done(&got) {
                            return got;
                        }
                    }
                }
                panic!("the session stream ended")
            })
            .await
            .expect("a session snapshot in time")
        };
        // First ever: nothing known, being checked.
        let (first, mut snapshots) = subscribe(Some(true));
        let unknown = next(&mut snapshots, &|_| true).await;
        assert_eq!(unknown.verified, None);
        assert!(unknown.verification_checking);
        let read = next(&mut snapshots, &|got| !got.verification_checking).await;
        assert_eq!(read.verified, Some(true));
        first.abort();
        // Subscribed again, with a read that has not answered: the last one.
        let (second, mut snapshots) = subscribe(None);
        let kept = next(&mut snapshots, &|_| true).await;
        assert_eq!(kept.verified, Some(true));
        assert!(kept.verification_checking);
        active.identity_replaced.set(true);
        let changed = next(&mut snapshots, &|got| got.identity_replaced).await;
        assert_eq!(changed.verified, Some(true));
        assert!(changed.verification_checking);
        // The read never answers: past the bound it is shown as one that
        // failed, never as the last read checked for ever.
        let unchecked = next(&mut snapshots, &|got| !got.verification_checking).await;
        assert_eq!(unchecked.verified, None);
        assert!(unchecked.verification_error);
        second.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lost_proof_is_withdrawn_from_the_open_session_stream() {
        use std::sync::atomic::{AtomicBool, Ordering};

        use dirac_protocol::Down;

        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let (sender, mut snapshots) = mpsc::unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let proof = Arc::new(AtomicBool::new(true));
        let stream = tokio::spawn({
            let active = active.clone();
            let proof = proof.clone();
            async move {
                let emitter = Emitter::new(connection, 1);
                active
                    .session_stream_with(&emitter, || {
                        std::future::ready(Ok(proof.load(Ordering::SeqCst).then_some(true)))
                    })
                    .await
            }
        });
        let mut wait_for = async |expected: Option<bool>| {
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(message) = snapshots.recv().await {
                    if let Down::Snap { data, .. } = message {
                        let got: Session =
                            serde_json::from_value(data).expect("a session snapshot");
                        if got.verified == expected {
                            assert!(!got.verification_error);
                            return;
                        }
                    }
                }
                panic!("the session stream ended")
            })
            .await
            .expect("the session stream published the current proof");
        };
        wait_for(Some(true)).await;
        proof.store(false, Ordering::SeqCst);
        // A refresh unrelated to the identity flags must read the proof again.
        active.reset_unfinished.set_if_not_eq(true);
        wait_for(None).await;
        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A new answer about the account's keys, or any other change that may
    /// move this device's verification, is published with the proof read
    /// again, never as a session whose verification is unknown in between:
    /// that turned the Message Keys warning off and on again.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_change_of_trust_never_publishes_the_session_without_its_proof() {
        use dirac_protocol::Down;

        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let (sender, mut snapshots) = mpsc::unbounded_channel();
        let connection = crate::conn::Connection::new(Arc::new(move |message| {
            let _ = sender.send(message);
        }));
        let stream = tokio::spawn({
            let active = active.clone();
            async move {
                let emitter = Emitter::new(connection, 1);
                active
                    .session_stream_with(&emitter, || std::future::ready(Ok(Some(true))))
                    .await
            }
        });
        let mut verified = async || {
            tokio::time::timeout(Duration::from_secs(5), async {
                while let Some(message) = snapshots.recv().await {
                    if let Down::Snap { data, .. } = message {
                        let got: Session =
                            serde_json::from_value(data).expect("a session snapshot");
                        if got.verified == Some(true) {
                            return;
                        }
                    }
                }
                panic!("the session stream ended")
            })
            .await
            .expect("the session stream published the proof");
        };
        verified().await;
        for answer in 1..=3 {
            active.served_own_keys_answers.set(answer);
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        while let Ok(message) = snapshots.try_recv() {
            if let Down::Snap { data, .. } = message {
                let got: Session = serde_json::from_value(data).expect("a session snapshot");
                assert_eq!(
                    got.verified,
                    Some(true),
                    "a session published without its proof after a change of trust"
                );
            }
        }
        stream.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A fetch of the profile that was under way when the user changed the
    /// name here does not put the older name back.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_fetch_under_way_does_not_undo_a_name_changed_here() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        use serde_json::json;

        let slow = Arc::new(AtomicBool::new(false));
        let held = slow.clone();
        // Reads that reached the homeserver while it is slow.
        let slow_reads = Arc::new(AtomicUsize::new(0));
        let reads = slow_reads.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |r| {
            if !r.path.starts_with("/_matrix/client/v3/profile/") {
                return None;
            }
            match r.method.as_str() {
                "GET" => {
                    if held.load(Ordering::SeqCst) {
                        reads.fetch_add(1, Ordering::SeqCst);
                        // Under way while the name changes.
                        std::thread::sleep(Duration::from_millis(250));
                    }
                    Some((200, json!({ "displayname": "Ann" })))
                }
                "PUT" => Some((200, json!({}))),
                _ => None,
            }
        })
        .await;
        let shown = || account.inner.summary.get().display_name;
        // The start's own fetch shows Ann.
        tokio::time::timeout(Duration::from_secs(20), async {
            while shown().as_deref() != Some("Ann") {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the start's fetch");
        slow.store(true, Ordering::SeqCst);
        let asking = {
            let active = active.clone();
            tokio::spawn(async move { active.refresh_profile().await })
        };
        // The read must be under way before the name changes; under load
        // a fixed pause can end before it was even sent.
        tokio::time::timeout(Duration::from_secs(20), async {
            while slow_reads.load(Ordering::SeqCst) == 0 {
                sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the read reached the homeserver");
        // The user's change, as `profile.setDisplayName` makes it.
        let name = active
            .set_display_name(dirac_protocol::profile::SetDisplayNameParams {
                display_name: "Bea".to_owned(),
            })
            .await
            .expect("the name changed");
        account.inner.update_summary(|s| s.display_name = name);
        assert_eq!(shown().as_deref(), Some("Bea"));

        let read = asking.await.unwrap().expect("the profile was read");
        assert_eq!(read, json!({ "displayname": "Ann" }), "all of it, as read");
        assert_eq!(shown().as_deref(), Some("Bea"), "the older name came back");

        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn said(name: &str) -> Said {
        (Some(name.to_owned()), None)
    }

    #[test]
    fn a_room_repeating_itself_asks_once() {
        let room: OwnedRoomId = "!deck:example.org".try_into().unwrap();
        let mut refresh = ProfileRefresh::default();
        let shown = said("Ann");
        // First seen naming the account as shown: nothing to ask.
        assert!(!refresh.burst([(room.clone(), said("Ann"))], &shown));
        // A new name: ask, then never again for the same value.
        assert!(refresh.burst([(room.clone(), said("Bea"))], &shown));
        assert_eq!(refresh.fetched(true), None);
        assert!(!refresh.burst([(room.clone(), said("Bea"))], &said("Bea")));
        // A room where the account has its own nickname asks once.
        let other: OwnedRoomId = "!nook:example.org".try_into().unwrap();
        assert!(refresh.burst([(other.clone(), said("Captain"))], &said("Bea")));
        assert!(!refresh.burst([(other, said("Captain"))], &said("Bea")));
    }

    #[test]
    fn a_failed_fetch_stays_pending_with_a_bounded_retry() {
        let room: OwnedRoomId = "!deck:example.org".try_into().unwrap();
        let mut refresh = ProfileRefresh::default();
        assert!(refresh.burst([(room.clone(), said("Bea"))], &said("Ann")));
        // Each failure waits longer, and the tries run out.
        let delays: Vec<_> = (0..7).map(|_| refresh.fetched(false)).collect();
        assert_eq!(
            delays,
            [5, 10, 20, 40, 80]
                .map(|s| Some(Duration::from_secs(s)))
                .into_iter()
                .chain([None, None])
                .collect::<Vec<_>>()
        );
        // The same member event, brought again by a sync, still asks.
        assert!(refresh.burst([(room.clone(), said("Bea"))], &said("Ann")));
        // Once a fetch went through, it does not.
        assert_eq!(refresh.fetched(true), None);
        assert!(!refresh.burst([(room, said("Bea"))], &said("Bea")));
    }

    #[test]
    fn an_ended_session_shows_its_sync_stopped() {
        let failed = State::Error(Arc::new(matrix_sdk_ui::sync_service::Error::Supervisor));
        // The SDK can leave its sync failed by the answer that ended the
        // session; the session shows it stopped.
        for reach in [Reach::Well, Reach::Busy, Reach::Lost] {
            assert_eq!(sync_state(&failed, true, reach), SyncState::Idle);
            assert_eq!(sync_state(&State::Running, true, reach), SyncState::Idle);
            assert_eq!(sync_state(&State::Idle, false, reach), SyncState::Idle);
        }
    }

    #[test]
    fn only_a_lost_connection_shows_the_sync_offline() {
        let failed = State::Error(Arc::new(matrix_sdk_ui::sync_service::Error::Supervisor));
        for state in [&State::Running, &State::Offline, &failed] {
            for reach in [Reach::Well, Reach::Troubled, Reach::Busy] {
                assert_eq!(sync_state(state, false, reach), SyncState::Running);
            }
            assert_eq!(sync_state(state, false, Reach::Lost), SyncState::Offline);
        }
    }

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

    /// The first response after a failed request brings what happened while
    /// the connection was down: v1.9.3 took it in before it was syncing
    /// again, and announced none of it. The one after it is news again.
    #[test]
    fn the_first_response_after_a_failure_announces_nothing() {
        use RoomListState::*;
        let failed = |from: RoomListState| Error {
            from: Box::new(from),
        };
        let stopped = |from: RoomListState| Terminated {
            from: Box::new(from),
        };
        assert!(!announces(&Init));
        assert!(announces(&SettingUp));
        assert!(announces(&Running));
        assert!(announces(&Recovering));
        assert!(!announces(&failed(Running)));
        assert!(!announces(&failed(Recovering)));
        assert!(!announces(&failed(SettingUp)));
        assert!(!announces(&stopped(Running)));
    }
}
