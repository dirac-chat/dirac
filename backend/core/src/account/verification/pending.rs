//! The request to this device that the user has not answered yet, kept on the
//! device until they do.
//!
//! The homeserver hands a request sent from device to device over once, and a
//! room's sync is not repeated either: without this, one taken in by a run of
//! the app that ended before the user saw it (the app was closed, or Android
//! woke it only for a push) was lost, and the device that asked waited for
//! nothing. The next run takes it up again here.
//!
//! A request from another device of the account that ran out before it was
//! answered is kept too, for `OFFERED`: the user is told that it ran out and
//! can ask that device in turn, unless it was verified or signed out since.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use dirac_protocol::verification::{Verification, VerificationPhase};
use matrix_sdk::ruma::UserId;
use matrix_sdk::{
    Client,
    executor::spawn,
    ruma::{
        MilliSecondsSinceUnixEpoch, OwnedEventId, OwnedRoomId,
        events::key::verification::{
            VerificationMethod,
            cancel::{CancelCode, ToDeviceKeyVerificationCancelEvent},
            request::{
                ToDeviceKeyVerificationRequestEvent, ToDeviceKeyVerificationRequestEventContent,
            },
        },
    },
    sleep::sleep,
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::{Flow, Verifications, expiry, now};

const KEY: &[u8] = b"dirac.verification.request";

/// How long after it was sent a request that ran out is still told, in
/// milliseconds.
const OFFERED: u64 = 24 * 60 * 60 * 1000;

/// A request kept until it is answered.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum Pending {
    /// Sent to this device by another one of the account.
    #[serde(rename_all = "camelCase")]
    Device {
        from_device: String,
        transaction_id: String,
        methods: Vec<String>,
        sent: u64,
    },
    /// Sent in a room by another user.
    #[serde(rename_all = "camelCase")]
    Room {
        room_id: OwnedRoomId,
        event_id: OwnedEventId,
        sent: u64,
    },
}

impl Pending {
    pub fn from_device(content: &ToDeviceKeyVerificationRequestEventContent) -> Self {
        Self::Device {
            from_device: content.from_device.to_string(),
            transaction_id: content.transaction_id.to_string(),
            methods: content.methods.iter().map(ToString::to_string).collect(),
            sent: content.timestamp.get().into(),
        }
    }

    /// The flow ID of the verification it asks for.
    pub fn flow_id(&self) -> &str {
        match self {
            Self::Device { transaction_id, .. } => transaction_id,
            Self::Room { event_id, .. } => event_id.as_str(),
        }
    }

    fn sent(&self) -> u64 {
        match self {
            Self::Device { sent, .. } | Self::Room { sent, .. } => *sent,
        }
    }

    /// Whether it can be answered still.
    fn open(&self) -> bool {
        stamp(self.sent()).is_some_and(|sent| expiry(sent) > now())
    }

    /// Whether it ran out, and the user is told so still.
    fn told(&self) -> bool {
        matches!(self, Self::Device { .. }) && self.sent() + OFFERED > now()
    }
}

fn stamp(at: u64) -> Option<MilliSecondsSinceUnixEpoch> {
    at.try_into().ok().map(MilliSecondsSinceUnixEpoch)
}

impl Verifications {
    /// Keeps the request until the user answered it, in place of an earlier
    /// one.
    pub(super) async fn keep_request(&self, client: &Client, request: Pending) {
        *self.pending.lock().unwrap() = Some(request.clone());
        let bytes = serde_json::to_vec(&request).unwrap_or_default();
        if let Err(error) = client.state_store().set_custom_value(KEY, bytes).await {
            tracing::warn!(%error, "could not keep a verification request");
        }
    }

    /// The request with the given flow ID needs no answer any more.
    pub(super) async fn settle_request(&self, client: &Client, flow_id: &str) {
        {
            let mut pending = self.pending.lock().unwrap();
            if pending.as_ref().is_none_or(|p| p.flow_id() != flow_id) {
                return;
            }
            *pending = None;
        }
        if let Err(error) = client.state_store().remove_custom_value(KEY).await {
            tracing::warn!(%error, "could not forget a verification request");
        }
        // One that came meanwhile is written again over the removal.
        let newer = self.pending.lock().unwrap().clone();
        if let Some(newer) = newer {
            self.keep_request(client, newer).await;
        }
    }

    /// As `settle_request`, for whichever request is kept, from where nothing
    /// can wait.
    pub(super) fn settle_any(self: &Arc<Self>) {
        let kept = self.pending.lock().unwrap().clone();
        if let Some(kept) = kept {
            self.settle_soon(kept.flow_id());
        }
    }

    /// As `settle_request`, from where nothing can wait.
    pub(super) fn settle_soon(self: &Arc<Self>, flow_id: &str) {
        let Some(active) = self.active.get().and_then(Weak::upgrade) else {
            // Unit tests drive a `Verifications` no account was attached to.
            #[cfg(test)]
            self.pending
                .lock()
                .unwrap()
                .take_if(|kept| kept.flow_id() == flow_id);
            return;
        };
        let this = self.clone();
        let flow_id = flow_id.to_owned();
        self.keep(spawn(async move {
            this.settle_request(&active.client, &flow_id).await
        }));
    }

    /// Keeps a request another device of the account sent to this one, as
    /// the sync hands it over.
    pub(super) async fn take_device_request(
        self: &Arc<Self>,
        client: &Client,
        content: &ToDeviceKeyVerificationRequestEventContent,
    ) {
        let request = Pending::from_device(content);
        if !request.open() && !request.told() {
            return;
        }
        self.keep_request(client, request.clone()).await;
        self.watch_expiry(client, request);
    }

    /// Tells the user once a request ran out that was never asked, because
    /// the keys of the device that sent it did not come, or the app was not
    /// running. One that is asked ends with its verification.
    fn watch_expiry(self: &Arc<Self>, client: &Client, request: Pending) {
        let this = self.clone();
        let client = client.clone();
        self.keep(spawn(async move {
            let ends = request.sent() + super::REQUEST_LIFETIME;
            sleep(Duration::from_millis(ends.saturating_sub(now()))).await;
            this.tell_expired(&client).await;
        }));
    }

    /// The device that asked gave up, went on with another device, or ran
    /// out of time, also when the request could not be asked here.
    pub(super) async fn device_request_cancelled(
        self: &Arc<Self>,
        client: &Client,
        event: &ToDeviceKeyVerificationCancelEvent,
    ) {
        let flow_id = event.content.transaction_id.as_str();
        if client.user_id() != Some(&*event.sender) {
            return;
        }
        if event.content.code != CancelCode::Timeout {
            self.settle_request(client, flow_id).await;
            return;
        }
        let kept = {
            let pending = self.pending.lock().unwrap();
            pending.as_ref().is_some_and(|p| p.flow_id() == flow_id)
        };
        // One on display says so itself, see `cancelled_with`.
        if kept {
            self.offer_expired(client).await;
        }
    }

    /// Takes up the request the last run of the app left unanswered.
    pub(super) async fn resume_request(self: &Arc<Self>, client: &Client) {
        let stored = match client.state_store().get_custom_value(KEY).await {
            Ok(Some(bytes)) => crate::util::from_json_slice::<Pending>(&bytes).ok(),
            Ok(None) => None,
            Err(error) => {
                tracing::warn!(%error, "could not read the verification request kept");
                None
            }
        };
        let Some(request) = stored else { return };
        {
            // One the sync brought meanwhile is the newer one.
            let mut pending = self.pending.lock().unwrap();
            if pending.is_some() {
                return;
            }
            *pending = Some(request.clone());
        }
        if !request.open() {
            if request.told() {
                self.offer_expired(client).await;
            } else {
                self.settle_request(client, request.flow_id()).await;
            }
            return;
        }
        match &request {
            Pending::Device {
                from_device,
                transaction_id,
                methods,
                sent,
            } => {
                let (Some(own), Some(sent)) = (client.user_id(), stamp(*sent)) else {
                    return;
                };
                let content = ToDeviceKeyVerificationRequestEventContent::new(
                    from_device.as_str().into(),
                    transaction_id.as_str().into(),
                    methods
                        .iter()
                        .map(|method| VerificationMethod::from(method.as_str()))
                        .collect(),
                    sent,
                );
                let event = ToDeviceKeyVerificationRequestEvent::new(own.to_owned(), content);
                let encryption = client.encryption();
                if let Err(error) = encryption
                    .receive_to_device_verification_request(event)
                    .await
                {
                    tracing::debug!(%error, "could not take up a verification request again");
                }
                // Else it waits for the keys of its device, see
                // `follow_announced`.
                if let Some(request) = encryption
                    .get_verification_request(own, transaction_id)
                    .await
                {
                    self.follow(request, true, false);
                }
                self.watch_expiry(client, request.clone());
            }
            Pending::Room {
                room_id, event_id, ..
            } => {
                let Some(room) = client.get_room(room_id) else {
                    return;
                };
                match room.event(event_id, None).await {
                    Ok(event) => {
                        let joined = || room.state() == matrix_sdk::RoomState::Joined;
                        self.take_in_history(client, &room, &[event], &joined).await;
                    }
                    Err(error) => {
                        tracing::debug!(%error, "could not read a verification request again");
                    }
                }
            }
        }
    }

    /// Whether a request of another device of the account is kept that can be
    /// answered still, shown or not.
    pub(crate) fn keeps_open_request(&self) -> bool {
        self.pending
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|kept| matches!(kept, Pending::Device { .. }) && kept.open())
    }

    /// The flow ID of the request another device of the account, whose user
    /// is `own`, waits for an answer to, as the UIs show it. A request of
    /// another user is none of these, though it can come from device to
    /// device too.
    pub(crate) fn asked_by_own_device(&self, own: &UserId) -> Option<String> {
        self.state
            .borrow()
            .as_ref()
            .filter(|shown| {
                shown.incoming
                    && shown.other_user_id == own.as_str()
                    && shown.room_id.is_none()
                    && shown.phase == VerificationPhase::Requested
            })
            .map(|shown| shown.flow_id.clone())
    }

    /// Told of each change of what the UIs are shown.
    pub(crate) fn changes(&self) -> watch::Receiver<Option<Verification>> {
        self.state.subscribe()
    }

    /// Tells the user of the request kept, if it ran out.
    pub(super) async fn tell_expired(self: &Arc<Self>, client: &Client) {
        let expired = {
            let pending = self.pending.lock().unwrap();
            pending.as_ref().is_some_and(|p| !p.open())
        };
        if expired {
            self.offer_expired(client).await;
        }
    }

    /// Shows that the request kept ran out before it was answered, so that
    /// the user can ask the device that sent it in turn. Nothing is said of
    /// a device that was verified or signed out since, nor while another
    /// verification is under way. What is said already is taken back once
    /// the device was.
    async fn offer_expired(self: &Arc<Self>, client: &Client) {
        let Some(request) = self.pending.lock().unwrap().clone() else {
            return;
        };
        let Pending::Device {
            from_device,
            transaction_id,
            ..
        } = &request
        else {
            return self.settle_request(client, request.flow_id()).await;
        };
        if !request.told() {
            self.take_back_expired(transaction_id);
            return self.settle_request(client, transaction_id).await;
        }
        let Some(own) = client.user_id() else { return };
        let encryption = client.encryption();
        // As the homeserver has the device now, not as this device last did.
        if let Err(error) = encryption.request_user_identity(own).await {
            tracing::debug!(%error, "could not fetch the account's keys");
            return;
        }
        let device = match encryption
            .get_device(own, from_device.as_str().into())
            .await
        {
            Ok(device) => device.filter(|device| !device.is_verified()),
            Err(error) => {
                tracing::debug!(%error, "could not read the device that asked");
                return;
            }
        };
        let Some(device) = device else {
            self.take_back_expired(transaction_id);
            return self.settle_request(client, transaction_id).await;
        };
        let mut flow = self.flow.lock().unwrap();
        let same = |flow: &Flow| flow.request.flow_id() == transaction_id;
        if flow.as_ref().is_some_and(|flow| !flow.over()) || flow.as_ref().is_some_and(same) {
            return;
        }
        // Answered or replaced while the keys were fetched.
        if self.pending.lock().unwrap().as_ref() != Some(&request) {
            return;
        }
        *flow = None;
        self.state.send_if_modified(|state| {
            let expired = Verification {
                flow_id: transaction_id.clone(),
                incoming: true,
                other_user_id: own.to_string(),
                room_id: None,
                other_device_id: Some(from_device.clone()),
                other_device_name: device.display_name().map(str::to_owned),
                other_device_key: device.ed25519_key().map(|key| key.to_base64()),
                phase: VerificationPhase::Cancelled,
                qr_code: None,
                can_scan: false,
                scanned: None,
                emojis: None,
                decimals: None,
                cancel_reason: None,
                cancelled_here: false,
                keys_mismatched: false,
                device_only: None,
                device_verified: false,
                ended_elsewhere: None,
                crossed: false,
                asked_device: None,
                answer_failed: None,
                expired: true,
                expires_at: None,
            };
            let changed = state.as_ref() != Some(&expired);
            *state = Some(expired);
            changed
        });
    }

    /// Stops telling that the request with the given flow ID ran out. Says
    /// whether that was told.
    pub(super) fn take_back_expired(&self, flow_id: &str) -> bool {
        let mut flow = self.flow.lock().unwrap();
        if flow
            .as_ref()
            .is_some_and(|flow| !flow.over() || flow.request.flow_id() != flow_id)
        {
            return false;
        }
        let taken = self.state.send_if_modified(|state| {
            let told = state
                .as_ref()
                .is_some_and(|shown| shown.expired && shown.flow_id == flow_id);
            if told {
                *state = None;
            }
            told
        });
        if taken {
            *flow = None;
        }
        taken
    }

    /// Whether the UIs are told that the request with the given flow ID ran
    /// out.
    pub(super) fn tells_expired(&self, flow_id: &str) -> bool {
        self.state
            .borrow()
            .as_ref()
            .is_some_and(|shown| shown.expired && shown.flow_id == flow_id)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use matrix_sdk::{
        cross_process_lock::CrossProcessLockConfig,
        ruma::{device_id, user_id},
    };
    use matrix_sdk_base::crypto::{Account, DeviceData};
    use serde_json::{Value, json};

    use super::*;
    use crate::account::{
        Active,
        auth::tests::{restarted, signed_in},
    };

    const MINUTE: u64 = 60 * 1000;

    /// The keys of the account's other device, as the homeserver lists them.
    fn other_device() -> Value {
        let device = Account::with_device_id(user_id!("@me:example.org"), device_id!("NEWLOGIN"));
        let mut keys =
            serde_json::to_value(DeviceData::from_account(&device).as_device_keys()).unwrap();
        keys["unsigned"] = json!({ "device_display_name": "Dirac Web" });
        keys
    }

    /// An account whose last run was asked by `NEWLOGIN`, `ago` in the past,
    /// and left it unanswered, with that device still there or not.
    async fn left_unanswered(ago: u64, there: bool) -> (Arc<Active>, impl Sized) {
        left_unanswered_over(ago, there, false).await
    }

    /// Like `left_unanswered`. With `handing_over`, the last run still holds
    /// the encryption store when the next one starts, as when a page is
    /// loaded again, and lets go of it while the homeserver is asked for the
    /// account's keys.
    async fn left_unanswered_over(
        ago: u64,
        there: bool,
        handing_over: bool,
    ) -> (Arc<Active>, impl Sized) {
        let keys = other_device();
        let again = Arc::new(AtomicBool::new(false));
        let next_run = again.clone();
        let (account, active, dir, log) = signed_in(move |request| {
            (request.path == "/_matrix/client/v3/keys/query").then(|| {
                if handing_over && again.load(Ordering::SeqCst) {
                    std::thread::sleep(Duration::from_millis(300));
                }
                let devices = if there {
                    json!({ "NEWLOGIN": keys })
                } else {
                    json!({})
                };
                (
                    200,
                    json!({ "device_keys": { "@me:example.org": devices } }),
                )
            })
        })
        .await;
        let request = Pending::Device {
            from_device: "NEWLOGIN".into(),
            transaction_id: "flow".into(),
            methods: vec!["m.sas.v1".into()],
            sent: now() - ago,
        };
        // The last run knew the account's devices.
        let own = active.client.user_id().unwrap();
        let encryption = active.client.encryption();
        encryption.request_user_identity(own).await.unwrap();
        let bytes = serde_json::to_vec(&request).unwrap();
        let store = active.client.state_store();
        store.set_custom_value(KEY, bytes).await.unwrap();
        let machine = active.client.olm_machine_for_testing().await.clone();
        drop(active);
        let held = match machine.filter(|_| handing_over) {
            Some(machine) => {
                account.shutdown().await;
                let last_run = CrossProcessLockConfig::multi_process("last run");
                let lock = machine
                    .store()
                    .create_store_lock("cross_process_lock".into(), last_run);
                Some(lock.spin_lock(None).await.unwrap().unwrap())
            }
            None => None,
        };
        next_run.store(true, Ordering::SeqCst);
        // The next run takes the request up by itself.
        let (account, active) = restarted(account, &dir).await;
        drop(held);
        (active, (account, dir, log))
    }

    async fn kept(active: &Active) -> bool {
        let store = active.client.state_store();
        store.get_custom_value(KEY).await.unwrap().is_some()
    }

    async fn shown(active: &Active, what: &str, is: impl Fn(Option<&Verification>) -> bool) {
        let mut state = active.verifications.state.subscribe();
        let waited = tokio::time::timeout(
            Duration::from_secs(20),
            state.wait_for(|state| is(state.as_ref())),
        );
        if waited.await.is_err() {
            panic!("{what}: {:?}", active.verifications.state.borrow());
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_left_unanswered_is_asked_by_the_next_run() {
        let (active, _keep) = left_unanswered(MINUTE, true).await;
        shown(&active, "the request to be asked", |state| {
            state.is_some_and(|v| {
                v.flow_id == "flow"
                    && v.incoming
                    && v.phase == VerificationPhase::Requested
                    && v.other_device_id.as_deref() == Some("NEWLOGIN")
            })
        })
        .await;
        assert!(kept(&active).await, "until it is answered");

        // Turned down, it is not asked again, whether or not that got
        // through.
        let turned_down = dirac_protocol::verification::CancelVerificationParams {
            flow_id: "flow".into(),
            mismatch: false,
        };
        let _ = active.cancel_verification(turned_down).await;
        assert!(!kept(&active).await);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_that_ran_out_unanswered_is_told_until_it_is_closed() {
        let (active, _keep) = left_unanswered(11 * MINUTE, true).await;
        let expired = |state: Option<&Verification>| {
            state.is_some_and(|v| {
                v.flow_id == "flow"
                    && v.expired
                    && v.phase == VerificationPhase::Cancelled
                    && v.other_device_id.as_deref() == Some("NEWLOGIN")
                    && v.other_device_name.as_deref() == Some("Dirac Web")
            })
        };
        shown(&active, "that it ran out", expired).await;
        assert!(kept(&active).await, "the next run tells it too");

        let closed = dirac_protocol::verification::CancelVerificationParams {
            flow_id: "flow".into(),
            mismatch: false,
        };
        active.cancel_verification(closed).await.unwrap();
        assert!(active.verifications.state.borrow().is_none());
        assert!(!kept(&active).await);
    }

    /// The next run reads the encryption store anew once the last one let go
    /// of it. A fetch of the account's keys that was out meanwhile waited for
    /// good, and all that encrypts or decrypts with it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_that_ran_out_is_told_though_the_store_is_handed_over_meanwhile() {
        let (active, _keep) = left_unanswered_over(11 * MINUTE, true, true).await;
        shown(&active, "that it ran out", |state| {
            state.is_some_and(|v| v.flow_id == "flow" && v.expired)
        })
        .await;
    }

    /// Waits until the request kept is forgotten, which the account does on
    /// its own once it has looked at it.
    async fn forgotten(active: &Active, why: &str) {
        for _ in 0..200 {
            if !kept(active).await {
                return;
            }
            sleep(Duration::from_millis(100)).await;
        }
        panic!("still kept: {why}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nothing_is_told_of_a_device_that_is_gone_or_of_an_old_request() {
        let (active, _keep) = left_unanswered(11 * MINUTE, false).await;
        forgotten(&active, "the device signed out since").await;
        assert!(active.verifications.state.borrow().is_none());

        let (active, _keep) = left_unanswered(OFFERED + MINUTE, true).await;
        forgotten(&active, "it was sent more than a day ago").await;
        assert!(active.verifications.state.borrow().is_none());
    }
}
