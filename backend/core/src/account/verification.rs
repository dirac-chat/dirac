//! Verifying this device with another device of the account.
//!
//! One device asks, the other accepts, both show the same seven emoji, and
//! the user says on both that they match. Only the account's own devices
//! are verified this way: a request from another user is left unanswered.

use std::sync::{Arc, Mutex};

use dirac_protocol::{
    BackendError,
    verification::{
        CancelVerificationParams, Verification, VerificationEmoji, VerificationParams,
        VerificationPhase,
    },
};
use futures_util::StreamExt;
use matrix_sdk::{
    Client,
    encryption::verification::{
        CancelInfo, SasState, SasVerification, VerificationRequest, VerificationRequestState,
    },
    executor::spawn,
    ruma::events::key::verification::request::ToDeviceKeyVerificationRequestEvent,
};
use tokio::sync::watch;

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
};

/// Names the device on the other side. The SDK's device type is not
/// exported under a name, so this takes what is read from it.
macro_rules! other_device {
    ($verification:expr, $device:expr) => {{
        let device = $device;
        $verification.other_device_id = Some(device.device_id().to_string());
        $verification.other_device_name = device.display_name().map(str::to_owned);
    }};
}

/// The SDK's handles on the verification under way.
struct Flow {
    request: VerificationRequest,
    sas: Option<SasVerification>,
}

impl Flow {
    /// Past the asking, and not over: the user is in the middle of it.
    fn engaged(&self) -> bool {
        !self.request.is_done()
            && !self.request.is_cancelled()
            && !matches!(
                self.request.state(),
                VerificationRequestState::Created { .. }
                    | VerificationRequestState::Requested { .. }
            )
    }

    fn over(&self) -> bool {
        self.request.is_done() || self.request.is_cancelled()
    }
}

/// The account's verification with another of its devices: what the UIs are
/// told about it, and the handles the commands act on.
pub(crate) struct Verifications {
    state: watch::Sender<Option<Verification>>,
    flow: Mutex<Option<Flow>>,
    /// Told when a verification went through: the device list changed.
    done: tokio::sync::broadcast::Sender<()>,
}

impl Verifications {
    pub fn new(done: tokio::sync::broadcast::Sender<()>) -> Arc<Self> {
        Arc::new(Self {
            state: watch::channel(None).0,
            flow: Mutex::new(None),
            done,
        })
    }

    /// Takes in the requests the account's other devices send.
    pub fn listen(self: &Arc<Self>, client: &Client) {
        let this = self.clone();
        client.add_event_handler(
            move |event: ToDeviceKeyVerificationRequestEvent, client: Client| {
                let this = this.clone();
                async move {
                    let request = client
                        .encryption()
                        .get_verification_request(&event.sender, &event.content.transaction_id)
                        .await;
                    match request {
                        Some(request) => this.follow(request, true),
                        // The SDK drops a request from a device whose keys it
                        // has not seen, and a device that just logged in can
                        // ask before the homeserver has said that it exists.
                        // With the account's keys fetched, asking again works.
                        None if client.user_id() == Some(&*event.sender) => {
                            spawn(async move {
                                if let Err(error) = client
                                    .encryption()
                                    .request_user_identity(&event.sender)
                                    .await
                                {
                                    tracing::debug!(%error, "could not fetch the account's keys");
                                }
                            });
                        }
                        None => {}
                    }
                }
            },
        );
    }

    /// Makes a request the account's verification and reports on it until
    /// it is over.
    fn follow(self: &Arc<Self>, request: VerificationRequest, incoming: bool) {
        if !request.is_self_verification() {
            return;
        }
        {
            let mut flow = self.flow.lock().unwrap();
            // A verification the user is in the middle of is not pushed
            // aside by another device asking.
            if incoming && flow.as_ref().is_some_and(Flow::engaged) {
                return;
            }
            *flow = Some(Flow {
                request: request.clone(),
                sas: None,
            });
        }
        self.state.send_replace(Some(Verification {
            flow_id: request.flow_id().to_owned(),
            incoming,
            other_device_id: None,
            other_device_name: None,
            phase: VerificationPhase::Requested,
            emojis: None,
            decimals: None,
            cancel_reason: None,
            cancelled_here: false,
        }));

        let this = self.clone();
        spawn(async move {
            // Subscribed before the state is read, so that no change between
            // the two is lost.
            let mut changes = request.changes();
            let mut state = request.state();
            loop {
                match state {
                    VerificationRequestState::Created { .. } => {}
                    VerificationRequestState::Requested {
                        other_device_data, ..
                    } => {
                        this.update(&request, |v| other_device!(v, &other_device_data));
                    }
                    VerificationRequestState::Ready {
                        other_device_data, ..
                    } => {
                        this.update(&request, |v| {
                            other_device!(v, &other_device_data);
                            v.phase = VerificationPhase::Ready;
                        });
                        // The device that asked is the one that starts the
                        // comparison; the other waits for it.
                        if request.we_started() {
                            match request.start_sas().await {
                                Ok(Some(sas)) => return this.follow_sas(&request, sas).await,
                                Ok(None) => {}
                                Err(error) => {
                                    tracing::warn!(%error, "could not start the comparison");
                                }
                            }
                        }
                    }
                    VerificationRequestState::Transitioned { verification } => {
                        match verification.sas() {
                            Some(sas) => return this.follow_sas(&request, sas).await,
                            // Nothing but the emoji comparison is offered.
                            None => {
                                let _ = request.cancel().await;
                            }
                        }
                    }
                    VerificationRequestState::Done => {
                        this.finish(&request);
                        return;
                    }
                    VerificationRequestState::Cancelled(info) => {
                        this.update(&request, |v| cancelled(v, &info));
                        return;
                    }
                }
                match changes.next().await {
                    Some(next) => state = next,
                    None => return,
                }
            }
        });
    }

    async fn follow_sas(self: &Arc<Self>, request: &VerificationRequest, sas: SasVerification) {
        if let Some(flow) = self.flow.lock().unwrap().as_mut()
            && flow.request.flow_id() == request.flow_id()
        {
            flow.sas = Some(sas.clone());
        }
        self.update(request, |v| {
            other_device!(v, sas.other_device());
            v.phase = VerificationPhase::Ready;
        });

        let mut changes = sas.changes();
        let mut state = sas.state();
        loop {
            match state {
                SasState::Created { .. } | SasState::Accepted { .. } => {}
                SasState::Started { .. } => {
                    // The other device started it: the user agreed to the
                    // verification already, by asking or by accepting.
                    if !sas.we_started()
                        && let Err(error) = sas.accept().await
                    {
                        tracing::warn!(%error, "could not accept the comparison");
                    }
                }
                SasState::KeysExchanged { emojis, decimals } => {
                    self.update(request, |v| {
                        v.phase = VerificationPhase::Compare;
                        v.emojis = emojis.map(|short| {
                            short
                                .emojis
                                .iter()
                                .map(|emoji| VerificationEmoji {
                                    symbol: emoji.symbol.to_owned(),
                                    description: emoji.description.to_owned(),
                                })
                                .collect()
                        });
                        v.decimals = Some(vec![decimals.0, decimals.1, decimals.2]);
                    });
                }
                SasState::Confirmed => {
                    self.update(request, |v| v.phase = VerificationPhase::Confirmed);
                }
                SasState::Done { .. } => {
                    self.finish(request);
                    return;
                }
                SasState::Cancelled(info) => {
                    self.update(request, |v| cancelled(v, &info));
                    return;
                }
            }
            match changes.next().await {
                Some(next) => state = next,
                None => return,
            }
        }
    }

    fn finish(&self, request: &VerificationRequest) {
        self.update(request, |v| v.phase = VerificationPhase::Done);
        let _ = self.done.send(());
    }

    /// Changes what the UIs are told, as long as it is still about this
    /// request.
    fn update(&self, request: &VerificationRequest, change: impl FnOnce(&mut Verification)) {
        self.state.send_if_modified(|state| match state {
            Some(verification) if verification.flow_id == request.flow_id() => {
                let before = verification.clone();
                change(verification);
                *verification != before
            }
            _ => false,
        });
    }

    fn request(&self, flow_id: &str) -> Result<(VerificationRequest, Option<SasVerification>)> {
        self.flow
            .lock()
            .unwrap()
            .as_ref()
            .filter(|flow| flow.request.flow_id() == flow_id)
            .map(|flow| (flow.request.clone(), flow.sas.clone()))
            .ok_or_else(|| BackendError::not_found("no such verification"))
    }
}

fn cancelled(verification: &mut Verification, info: &CancelInfo) {
    verification.phase = VerificationPhase::Cancelled;
    verification.cancel_reason = Some(info.reason().to_owned());
    verification.cancelled_here = info.cancelled_by_us();
}

impl Active {
    pub(super) async fn verification_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut state = self.verifications.state.subscribe();
        loop {
            let current = state.borrow_and_update().clone();
            emitter.snap(&current);
            if state.changed().await.is_err() {
                return Ok(());
            }
        }
    }

    /// Asks the account's other devices to verify this one.
    pub(super) async fn request_verification(&self) -> Result<()> {
        let identity = self
            .client
            .encryption()
            .get_user_identity(&self.user_id)
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading the account's identity: {error}"))
            })?
            .ok_or_else(|| BackendError::not_found("the account has no identity to verify with"))?;

        // Asking again gives up on what was asked before.
        let previous = self
            .verifications
            .flow
            .lock()
            .unwrap()
            .as_ref()
            .filter(|flow| !flow.over())
            .map(|flow| flow.request.clone());
        if let Some(previous) = previous {
            let _ = previous.cancel().await;
        }

        let request = identity.request_verification().await.map_err(|error| {
            BackendError::internal(format!("asking the other devices: {error}"))
        })?;
        self.verifications.follow(request, false);
        Ok(())
    }

    pub(super) async fn accept_verification(&self, params: VerificationParams) -> Result<()> {
        let (request, _) = self.verifications.request(&params.flow_id)?;
        request.accept().await.context("accepting the verification")
    }

    /// The user says that both devices show the same.
    pub(super) async fn confirm_verification(&self, params: VerificationParams) -> Result<()> {
        let (_, sas) = self.verifications.request(&params.flow_id)?;
        let sas = sas.ok_or_else(|| BackendError::bad_request("nothing to confirm yet"))?;
        sas.confirm().await.context("confirming the verification")
    }

    pub(super) async fn cancel_verification(&self, params: CancelVerificationParams) -> Result<()> {
        let (request, sas) = self.verifications.request(&params.flow_id)?;
        match sas {
            Some(sas) if params.mismatch => sas.mismatch().await,
            Some(sas) => sas.cancel().await,
            None => request.cancel().await,
        }
        .context("cancelling the verification")
    }
}
