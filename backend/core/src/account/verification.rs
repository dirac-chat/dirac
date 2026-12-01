//! Verifying this device with another device of the account, or the account
//! with another user.
//!
//! One side asks, the other accepts, and then either both show the same
//! seven emoji and the user says on both that they match, or one side scans
//! the QR code the other shows and the user says on the shown side that the
//! scan worked. The account's own devices ask each other from device to
//! device; another user is asked in a direct chat, and may ask either way.

use std::{
    collections::HashSet,
    pin::pin,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::Duration,
};

use dirac_protocol::{
    BackendError,
    rooms::UserParams,
    timeline::Focus,
    verification::{
        AcceptVerificationParams, CancelVerificationParams, QrCode, QrScanned,
        RequestUserVerificationParams, RequestVerificationParams, ScanVerificationParams,
        UserVerification, Verification, VerificationEmoji, VerificationParams, VerificationPhase,
    },
};
use futures_util::{StreamExt, future, stream};
use matrix_sdk::{
    Client, Room,
    encryption::verification::{
        CancelInfo, QrVerification, QrVerificationData, QrVerificationState, SasState,
        SasVerification, VerificationRequest, VerificationRequestState,
    },
    executor::spawn,
    room::MessagesOptions,
    ruma::{
        OwnedEventId, OwnedUserId,
        events::{
            AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
            key::verification::{
                VerificationMethod, cancel::CancelCode,
                request::ToDeviceKeyVerificationRequestEvent,
            },
            room::{
                member::{MembershipChange, OriginalSyncRoomMemberEvent},
                message::{MessageType, OriginalSyncRoomMessageEvent},
            },
        },
    },
    sleep::sleep,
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

/// How many of the latest events of a room just joined are looked through
/// for a request to the account. A request is answered within minutes, so
/// it is among the last few.
const LOOK_BACK: u16 = 20;
/// How long a request found that way waits at most for the next sync.
const SETTLE: Duration = Duration::from_secs(3);

/// Whether the event is a request to verify the account, sent by another
/// user.
fn is_request_to(client: &Client, event: &OriginalSyncRoomMessageEvent) -> bool {
    let MessageType::VerificationRequest(content) = &event.content.msgtype else {
        return false;
    };
    let own = client.user_id();
    own != Some(&*event.sender) && own == Some(&*content.to)
}

/// The ways to verify this device offers: comparing emoji, showing a QR
/// code and answering the scan of one, and scanning one when the UI can.
fn methods(can_scan: bool) -> Vec<VerificationMethod> {
    let mut methods = vec![
        VerificationMethod::SasV1,
        VerificationMethod::QrCodeShowV1,
        VerificationMethod::ReciprocateV1,
    ];
    if can_scan {
        methods.push(VerificationMethod::QrCodeScanV1);
    }
    methods
}

/// The modules of the QR code a verification shows.
fn qr_code(qr: &QrVerification) -> Option<QrCode> {
    let code = qr
        .to_qr_code()
        .inspect_err(|error| tracing::warn!(%error, "could not make the QR code"))
        .ok()?;
    Some(QrCode {
        width: code.width() as u32,
        modules: code
            .to_colors()
            .iter()
            .map(|color| color.select('1', '0'))
            .collect(),
    })
}

/// The SDK's handles on the verification under way.
struct Flow {
    request: VerificationRequest,
    sas: Option<SasVerification>,
    /// The verification by QR code under way, with its code's content to
    /// tell it apart: the code this device shows, or the other side's once
    /// this device scanned it.
    qr: Option<(Vec<u8>, QrVerification)>,
    /// Whether the UI can scan the other side's code.
    can_scan: bool,
    /// The live timeline of the room a verification goes through, held while
    /// it runs: a built timeline is a subscribed room, whose events all come
    /// down with the sync instead of the newest one only.
    room: Option<Arc<matrix_sdk_ui::Timeline>>,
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
    /// The account, once it is running, for the rooms verifications go
    /// through.
    active: OnceLock<Weak<Active>>,
    /// The joins of the account whose room was looked through already: the
    /// sync can bring the same join event more than once.
    joins_looked_at: Mutex<HashSet<OwnedEventId>>,
}

impl Verifications {
    pub fn new(done: tokio::sync::broadcast::Sender<()>) -> Arc<Self> {
        Arc::new(Self {
            state: watch::channel(None).0,
            flow: Mutex::new(None),
            done,
            active: OnceLock::new(),
            joins_looked_at: Mutex::new(HashSet::new()),
        })
    }

    pub fn attach(&self, active: &Arc<Active>) {
        let _ = self.active.set(Arc::downgrade(active));
    }

    /// Takes in the requests the account's other devices and other users
    /// send.
    pub fn listen(self: &Arc<Self>, client: &Client) {
        // Another user asks in a room, addressed to the account.
        let this = self.clone();
        client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, client: Client| {
            let this = this.clone();
            async move {
                if is_request_to(&client, &event) {
                    this.take_room_request(&client, &event).await;
                }
            }
        });

        // The sync gives a room that was just joined only its latest event,
        // the join, so a request sent to the room before it never comes that
        // way. It is looked for among the room's latest events.
        let this = self.clone();
        client.add_event_handler(
            move |event: OriginalSyncRoomMemberEvent, room: Room, client: Client| {
                let this = this.clone();
                async move {
                    let joined = client.user_id() == Some(&*event.state_key)
                        && matches!(
                            event.membership_change(),
                            MembershipChange::Joined
                                | MembershipChange::InvitationAccepted
                                | MembershipChange::KnockAccepted
                        );
                    let new = joined
                        && this
                            .joins_looked_at
                            .lock()
                            .unwrap()
                            .insert(event.event_id.clone());
                    if new {
                        spawn(async move { this.look_back_for_requests(&client, &room).await });
                    }
                }
            },
        );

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
                        Some(request) => this.follow(request, true, false),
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

    /// Follows a request another user sent in a room.
    async fn take_room_request(
        self: &Arc<Self>,
        client: &Client,
        event: &OriginalSyncRoomMessageEvent,
    ) {
        let encryption = client.encryption();
        let mut request = encryption
            .get_verification_request(&event.sender, &event.event_id)
            .await;
        if request.is_none() {
            // In a room just joined, the request can come before the keys of
            // the device that sent it. Our SDK fork sets it aside and takes
            // it in once they are fetched.
            if let Err(error) = encryption.request_user_identity(&event.sender).await {
                tracing::debug!(%error, "could not fetch the keys of the user who asks");
            }
            request = encryption
                .get_verification_request(&event.sender, &event.event_id)
                .await;
        }
        // A request the sync brings again, long after it was answered or gave
        // up, is not asked anew.
        if let Some(request) = request.filter(|r| !r.is_done() && !r.is_cancelled()) {
            self.follow(request, true, false);
        }
    }

    /// Takes in the requests to the account among the latest events of a
    /// room that was just joined.
    async fn look_back_for_requests(self: &Arc<Self>, client: &Client, room: &Room) {
        let mut options = MessagesOptions::backward();
        options.limit = LOOK_BACK.into();
        let messages = match room.messages(options).await {
            Ok(messages) => messages,
            Err(error) => {
                tracing::debug!(%error, "could not read the latest events of a joined room");
                return;
            }
        };
        for event in messages.chunk {
            let Ok(AnySyncTimelineEvent::MessageLike(event)) = event.raw().deserialize() else {
                continue;
            };
            let AnySyncMessageLikeEvent::RoomMessage(SyncMessageLikeEvent::Original(message)) =
                &event
            else {
                continue;
            };
            if !is_request_to(client, message) {
                continue;
            }
            let mut synced = client.subscribe_to_all_room_updates();
            let taken = client
                .encryption()
                .receive_room_verification_event(room.room_id(), &event)
                .await;
            if let Err(error) = taken {
                tracing::debug!(%error, "could not take in a request");
                continue;
            }
            // Answered before the sync that brought the join is through, the
            // replies wait for the account's own keys to be fetched again,
            // five seconds each. Where the sync brings the request too, it
            // is followed from there.
            let next_sync = pin!(synced.recv());
            let at_most = pin!(sleep(SETTLE));
            future::select(next_sync, at_most).await;
            self.take_room_request(client, message).await;
        }
    }

    /// Makes a request the account's verification and reports on it until
    /// it is over.
    fn follow(self: &Arc<Self>, request: VerificationRequest, incoming: bool, can_scan: bool) {
        {
            let mut flow = self.flow.lock().unwrap();
            // A verification the user is in the middle of is not pushed
            // aside by another device, or another user, asking.
            if incoming && flow.as_ref().is_some_and(Flow::engaged) {
                return;
            }
            // The sync and the look through a joined room's latest events
            // can both bring the same request; it is followed once.
            if incoming
                && flow
                    .as_ref()
                    .is_some_and(|flow| flow.request.flow_id() == request.flow_id())
            {
                return;
            }
            *flow = Some(Flow {
                request: request.clone(),
                sas: None,
                qr: None,
                can_scan,
                room: None,
            });
        }
        if let Some(room_id) = request.room_id() {
            self.hold_room(&request, room_id.to_string());
        }
        self.state.send_replace(Some(Verification {
            flow_id: request.flow_id().to_owned(),
            incoming,
            other_user_id: request.other_user_id().to_string(),
            room_id: request.room_id().map(ToString::to_string),
            other_device_id: None,
            other_device_name: None,
            phase: VerificationPhase::Requested,
            qr_code: None,
            can_scan: false,
            scanned: None,
            emojis: None,
            decimals: None,
            cancel_reason: None,
            cancelled_here: false,
            keys_mismatched: false,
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
                        // With a QR code to show or to scan, the user picks
                        // how to verify. Otherwise the device that asked
                        // starts comparing emoji, and the other waits for it.
                        if !this.offer_qr(&request).await && request.we_started() {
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
                        if let Some(sas) = verification.clone().sas() {
                            return this.follow_sas(&request, sas).await;
                        }
                        match verification.qr() {
                            // Followed alongside the request, which turns to
                            // comparing emoji if either side asks for it.
                            Some(qr) => this.follow_qr(&request, qr),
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
                        this.release_room(&request);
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

    /// Builds the live timeline of the room a verification goes through and
    /// keeps it while the verification is the account's.
    fn hold_room(self: &Arc<Self>, request: &VerificationRequest, room_id: String) {
        let Some(active) = self.active.get().and_then(Weak::upgrade) else {
            return;
        };
        let this = self.clone();
        let flow_id = request.flow_id().to_owned();
        spawn(async move {
            match active.timeline(&room_id, &Focus::Live, None).await {
                Ok(timeline) => {
                    if let Some(flow) = this.flow.lock().unwrap().as_mut()
                        && flow.request.flow_id() == flow_id
                        && !flow.over()
                    {
                        flow.room = Some(timeline);
                    }
                }
                Err(error) => {
                    tracing::debug!(%error.message, "could not subscribe to the verification's room");
                }
            }
        });
    }

    /// Shows this device's QR code when the other side can scan it, and
    /// tells the UI whether it can scan the other side's. Says whether
    /// either is possible.
    async fn offer_qr(&self, request: &VerificationRequest) -> bool {
        let can_scan = self
            .flow
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|flow| flow.request.flow_id() == request.flow_id() && flow.can_scan);
        let theirs = request.their_supported_methods().unwrap_or_default();
        let scan = can_scan && theirs.contains(&VerificationMethod::QrCodeShowV1);
        self.update(request, |v| v.can_scan = scan);
        if !theirs.contains(&VerificationMethod::QrCodeScanV1) {
            return scan;
        }
        // The request moves on to the code, which `follow_qr` shows.
        match request.generate_qr_code().await {
            Ok(Some(_)) => true,
            Ok(None) => scan,
            Err(error) => {
                tracing::warn!(%error, "could not make a QR code");
                scan
            }
        }
    }

    /// Reports on a verification by QR code while it is the request's.
    fn follow_qr(self: &Arc<Self>, request: &VerificationRequest, qr: QrVerification) {
        let Ok(key) = qr.to_bytes() else { return };
        {
            let mut flow = self.flow.lock().unwrap();
            let Some(flow) = flow
                .as_mut()
                .filter(|f| f.request.flow_id() == request.flow_id())
            else {
                return;
            };
            if flow.qr.as_ref().is_some_and(|(known, _)| *known == key) {
                return;
            }
            flow.qr = Some((key.clone(), qr.clone()));
        }

        let this = self.clone();
        let request = request.clone();
        spawn(async move {
            // Woken by the request too, which drops the code when the
            // verification turns to emoji, ends, or scans another code.
            let mut changes =
                stream::select(qr.changes().map(|_| ()), request.changes().map(|_| ()));
            loop {
                if !this.current_qr(&request, &key) {
                    return;
                }
                // Each change is shown only while the code is still the one
                // the verification goes by, checked under the lock that
                // turning to emoji takes, so a comparison that starts
                // meanwhile is not overwritten with a stale code.
                let change: Box<dyn FnOnce(&mut Verification) + '_> = match qr.state() {
                    QrVerificationState::Started => {
                        let code = qr_code(&qr);
                        Box::new(|v| {
                            other_device!(v, qr.other_device());
                            v.phase = VerificationPhase::Ready;
                            v.qr_code = code;
                        })
                    }
                    QrVerificationState::Scanned => Box::new(|v| {
                        v.phase = VerificationPhase::Compare;
                        v.scanned = Some(QrScanned::Ours);
                        v.qr_code = None;
                        v.can_scan = false;
                    }),
                    QrVerificationState::Confirmed => Box::new(|v| {
                        v.phase = VerificationPhase::Confirmed;
                        v.scanned = Some(QrScanned::Ours);
                    }),
                    QrVerificationState::Reciprocated => Box::new(|v| {
                        other_device!(v, qr.other_device());
                        v.phase = VerificationPhase::Confirmed;
                        v.scanned = Some(QrScanned::Theirs);
                        v.qr_code = None;
                        v.can_scan = false;
                    }),
                    QrVerificationState::Done { .. } => {
                        this.finish(&request);
                        return;
                    }
                    QrVerificationState::Cancelled(info) => {
                        if this.while_current_qr(&request, &key, || {
                            this.update(&request, |v| cancelled(v, &info));
                        }) {
                            this.release_room(&request);
                        }
                        return;
                    }
                };
                if !this.while_current_qr(&request, &key, || {
                    this.update(&request, change);
                }) {
                    return;
                }
                if changes.next().await.is_none() {
                    return;
                }
            }
        });
    }

    /// Whether a QR code is still the one the verification goes by.
    fn current_qr(&self, request: &VerificationRequest, key: &[u8]) -> bool {
        self.while_current_qr(request, key, || {})
    }

    /// Runs `then` if a QR code is still the one the verification goes by,
    /// holding the lock that a change of method takes, and says whether it
    /// was.
    fn while_current_qr(
        &self,
        request: &VerificationRequest,
        key: &[u8],
        then: impl FnOnce(),
    ) -> bool {
        let flow = self.flow.lock().unwrap();
        let current = flow.as_ref().is_some_and(|flow| {
            flow.request.flow_id() == request.flow_id()
                && flow.sas.is_none()
                && flow.qr.as_ref().is_some_and(|(known, _)| known == key)
        });
        if current {
            then();
        }
        current
    }

    async fn follow_sas(self: &Arc<Self>, request: &VerificationRequest, sas: SasVerification) {
        {
            // The code goes under the lock that showing it takes.
            let mut flow = self.flow.lock().unwrap();
            if let Some(flow) = flow.as_mut()
                && flow.request.flow_id() == request.flow_id()
            {
                flow.sas = Some(sas.clone());
                flow.qr = None;
            }
            self.update(request, |v| {
                other_device!(v, sas.other_device());
                v.phase = VerificationPhase::Ready;
                v.qr_code = None;
                v.can_scan = false;
                v.scanned = None;
            });
        }

        let mut changes = sas.changes();
        let mut state = sas.state();
        loop {
            match state {
                SasState::Created { .. } | SasState::Accepted { .. } => {}
                SasState::Started { .. } => {
                    // The other device started it (a comparison this device
                    // starts is `Created`): the user agreed to the
                    // verification already, by asking or by accepting. Which
                    // side asked doesn't matter: either may pick emoji over a
                    // QR code. (`we_started` says who asked.)
                    if let Err(error) = sas.accept().await {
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
                    self.release_room(request);
                    return;
                }
            }
            match changes.next().await {
                Some(next) => state = next,
                None => return,
            }
        }
    }

    /// Reports a verification done, once, and only when a method it went by
    /// says so: the request, the comparison and the QR code each call this
    /// when they end, but only a method knows that what it verified is
    /// stored, so a method's word alone decides.
    fn finish(&self, request: &VerificationRequest) {
        let verified = self
            .flow
            .lock()
            .unwrap()
            .as_ref()
            .filter(|flow| flow.request.flow_id() == request.flow_id())
            .is_some_and(|flow| {
                flow.sas.as_ref().is_some_and(|sas| sas.is_done())
                    || flow.qr.as_ref().is_some_and(|(_, qr)| qr.is_done())
            });
        if !verified {
            return;
        }
        let finished = self.update(request, |v| {
            v.phase = VerificationPhase::Done;
            v.qr_code = None;
            v.can_scan = false;
        });
        self.release_room(request);
        if finished {
            let _ = self.done.send(());
        }
    }

    /// Lets the room a verification went through go, once it is over.
    fn release_room(&self, request: &VerificationRequest) {
        if let Some(flow) = self.flow.lock().unwrap().as_mut()
            && flow.request.flow_id() == request.flow_id()
        {
            flow.room = None;
        }
    }

    /// Changes what the UIs are told, as long as it is still about this
    /// request. Says whether that changed anything.
    fn update(
        &self,
        request: &VerificationRequest,
        change: impl FnOnce(&mut Verification),
    ) -> bool {
        self.state.send_if_modified(|state| match state {
            Some(verification) if verification.flow_id == request.flow_id() => {
                let before = verification.clone();
                change(verification);
                *verification != before
            }
            _ => false,
        })
    }

    /// The handles of a verification, read under the lock, with a change to
    /// it made there too.
    fn request_with(&self, flow_id: &str, change: impl FnOnce(&mut Flow)) -> Result<Handles> {
        self.flow
            .lock()
            .unwrap()
            .as_mut()
            .filter(|flow| flow.request.flow_id() == flow_id)
            .map(|flow| {
                change(flow);
                Handles {
                    request: flow.request.clone(),
                    sas: flow.sas.clone(),
                    qr: flow.qr.as_ref().map(|(_, qr)| qr.clone()),
                }
            })
            .ok_or_else(|| BackendError::not_found("no such verification"))
    }

    fn request(&self, flow_id: &str) -> Result<Handles> {
        self.request_with(flow_id, |_| {})
    }
}

/// What the commands act on.
struct Handles {
    request: VerificationRequest,
    sas: Option<SasVerification>,
    qr: Option<QrVerification>,
}

fn cancelled(verification: &mut Verification, info: &CancelInfo) {
    verification.phase = VerificationPhase::Cancelled;
    verification.cancel_reason = Some(info.reason().to_owned());
    verification.cancelled_here = info.cancelled_by_us();
    verification.keys_mismatched = *info.cancel_code() == CancelCode::KeyMismatch;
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
    pub(super) async fn request_verification(
        &self,
        params: RequestVerificationParams,
    ) -> Result<()> {
        let identity = self
            .client
            .encryption()
            .get_user_identity(&self.user_id)
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading the account's identity: {error}"))
            })?
            .ok_or_else(|| BackendError::not_found("the account has no identity to verify with"))?;

        self.give_up_verification().await;
        let request = identity
            .request_verification_with_methods(methods(params.can_scan))
            .await
            .map_err(|error| {
                BackendError::internal(format!("asking the other devices: {error}"))
            })?;
        self.verifications.follow(request, false, params.can_scan);
        Ok(())
    }

    /// Asking again gives up on what was asked before.
    async fn give_up_verification(&self) {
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
    }

    fn other_user(&self, user_id: &str) -> Result<OwnedUserId> {
        OwnedUserId::try_from(user_id)
            .map_err(|error| BackendError::bad_request(format!("user ID: {error}")))
    }

    /// Asks another user to verify the account with theirs.
    pub(super) async fn request_user_verification(
        &self,
        params: RequestUserVerificationParams,
    ) -> Result<()> {
        let user_id = self.other_user(&params.user_id)?;
        if user_id == self.user_id {
            return self
                .request_verification(RequestVerificationParams {
                    can_scan: params.can_scan,
                })
                .await;
        }
        let identity = self
            .client
            .encryption()
            .request_user_identity(&user_id)
            .await
            .context("fetching the user's keys")?
            .ok_or_else(|| BackendError::not_found("the user has no identity to verify"))?;
        self.give_up_verification().await;
        let request = identity
            .request_verification_with_methods(methods(params.can_scan))
            .await
            .map_err(|error| BackendError::internal(format!("asking the user: {error}")))?;
        self.verifications.follow(request, false, params.can_scan);
        Ok(())
    }

    /// Whether the account vouches for a user's identity.
    pub(super) async fn user_verification(&self, params: UserParams) -> Result<UserVerification> {
        let user_id = self.other_user(&params.user_id)?;
        let encryption = self.client.encryption();
        let known = encryption
            .get_user_identity(&user_id)
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading the user's identity: {error}"))
            })?;
        // The signature a verification puts on the user's identity is read
        // back from the homeserver: until then the identity looks unverified.
        let identity = match known {
            Some(identity) if identity.is_verified() => Some(identity),
            _ => encryption
                .request_user_identity(&user_id)
                .await
                .context("fetching the user's keys")?,
        };
        Ok(UserVerification {
            has_identity: identity.is_some(),
            verified: identity.is_some_and(|identity| identity.is_verified()),
        })
    }

    pub(super) async fn accept_verification(&self, params: AcceptVerificationParams) -> Result<()> {
        let handles = self
            .verifications
            .request_with(&params.flow_id, |flow| flow.can_scan = params.can_scan)?;
        handles
            .request
            .accept_with_methods(methods(params.can_scan))
            .await
            .context("accepting the verification")
    }

    /// Compares emoji instead of scanning a QR code.
    pub(super) async fn start_sas_verification(&self, params: VerificationParams) -> Result<()> {
        let handles = self.verifications.request(&params.flow_id)?;
        // The request moves on to the comparison, which `follow` reports on.
        handles
            .request
            .start_sas()
            .await
            .context("starting the comparison")?
            .map(|_| ())
            .ok_or_else(|| BackendError::bad_request("the verification cannot compare emoji now"))
    }

    /// Takes the QR code the other side shows.
    pub(super) async fn scan_verification(&self, params: ScanVerificationParams) -> Result<()> {
        let handles = self.verifications.request(&params.flow_id)?;
        let data = QrVerificationData::from_bytes(&params.data).map_err(|error| {
            BackendError::bad_request(format!("not a verification code: {error}"))
        })?;
        // The request moves on to the scanned code, which `follow` reports on.
        match handles.request.scan_qr_code(data).await {
            Ok(Some(_)) => Ok(()),
            Ok(None) => Err(BackendError::bad_request(
                "the verification cannot scan a code now",
            )),
            Err(matrix_sdk::Error::QrCodeScanError(error)) => Err(BackendError::bad_request(
                format!("not this verification's code: {error}"),
            )),
            Err(error) => Err(BackendError::internal(format!(
                "answering the code: {error}"
            ))),
        }
    }

    /// The user says that both devices show the same, or that the other side
    /// shows that it scanned this device's code.
    pub(super) async fn confirm_verification(&self, params: VerificationParams) -> Result<()> {
        let handles = self.verifications.request(&params.flow_id)?;
        match (handles.sas, handles.qr) {
            (Some(sas), _) => sas.confirm().await,
            (None, Some(qr)) if qr.has_been_scanned() => qr.confirm().await,
            _ => return Err(BackendError::bad_request("nothing to confirm yet")),
        }
        .context("confirming the verification")
    }

    pub(super) async fn cancel_verification(&self, params: CancelVerificationParams) -> Result<()> {
        let handles = self.verifications.request(&params.flow_id)?;
        match (handles.sas, handles.qr) {
            (Some(sas), _) if params.mismatch => sas.mismatch().await,
            (Some(sas), _) => sas.cancel().await,
            (None, Some(qr)) if !qr.is_done() && !qr.is_cancelled() => qr.cancel().await,
            _ => handles.request.cancel().await,
        }
        .context("cancelling the verification")
    }
}
