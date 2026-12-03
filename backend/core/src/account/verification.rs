//! Verifying this device with another device of the account, or the account
//! with another user.
//!
//! One side asks, the other accepts, and then either both show the same
//! seven emoji and the user says on both that they match, or one side scans
//! the QR code the other shows and the user says on the shown side that the
//! scan worked. The account's own devices ask each other from device to
//! device; another user is asked in a direct chat, and may ask either way.

use std::{
    collections::{HashMap, HashSet},
    pin::pin,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::Duration,
};

use dirac_protocol::{
    BackendError,
    rooms::UserParams,
    timeline::Focus,
    verification::{
        AcceptVerificationParams, CancelVerificationParams, DeviceOnly, EndedElsewhere, QrCode,
        QrScanned, RequestUserVerificationParams, RequestVerificationParams,
        ScanVerificationParams, UserVerification, Verification, VerificationEmoji,
        VerificationParams, VerificationPhase,
    },
};
use futures_util::{StreamExt, future, stream};
use matrix_sdk::{
    Client, Room, SendOutsideWasm, SyncOutsideWasm,
    deserialized_responses::{EncryptionInfo, TimelineEvent, VerificationLevel, VerificationState},
    encryption::verification::{
        CancelInfo, QrVerification, QrVerificationData, QrVerificationState, SasState,
        SasVerification, VerificationRequest, VerificationRequestState,
    },
    executor::{JoinHandle, spawn},
    room::{IncludeRelations, MessagesOptions, RelationsOptions},
    ruma::{
        DeviceId, EventId, MilliSecondsSinceUnixEpoch, OwnedDeviceId, OwnedEventId, OwnedRoomId,
        OwnedUserId, RoomId, UserId,
        api::Direction,
        events::{
            AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
            key::verification::{
                VerificationMethod,
                cancel::{CancelCode, OriginalSyncKeyVerificationCancelEvent},
                done::OriginalSyncKeyVerificationDoneEvent,
                ready::OriginalSyncKeyVerificationReadyEvent,
                request::ToDeviceKeyVerificationRequestEvent,
                start::OriginalSyncKeyVerificationStartEvent,
            },
            relation::RelationType,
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
    util::boxed,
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
/// How many answers to a request are read at a time, and in how many reads
/// at most, see `look_at_answers`. A request has a handful.
const ANSWERS_PAGE: u16 = 50;
const ANSWERS_PAGES: usize = 4;
/// How long a request found that way waits at most for the next sync.
const SETTLE: Duration = Duration::from_secs(3);
/// How long a request the SDK announces waits before it is followed, by
/// when what came after it with the same sync or history is taken in too.
const ANNOUNCED_SETTLE: Duration = Duration::from_secs(1);
/// The waits before each reading back of an identity this account just
/// signed, about 30 seconds in all.
const READ_BACK: [Duration; 7] = [
    Duration::from_millis(250),
    Duration::from_millis(500),
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(15),
];
/// How long a request can be answered, in milliseconds: the SDK refuses one
/// sent longer ago, as the specification has it.
const REQUEST_LIFETIME: u64 = 10 * 60 * 1000;
/// The most joins, requests and rooms remembered for looking through.
const REMEMBERED: usize = 256;

fn now() -> u64 {
    MilliSecondsSinceUnixEpoch::now().get().into()
}

/// When a request sent at `sent` can no longer be answered.
fn expiry(sent: MilliSecondsSinceUnixEpoch) -> u64 {
    u64::from(sent.get()) + REQUEST_LIFETIME
}

/// Keys remembered until a time, in milliseconds since the epoch, at most
/// `REMEMBERED` of them: the oldest go first.
struct Remembered<K>(HashMap<K, u64>);

impl<K: std::hash::Hash + Eq + Clone> Remembered<K> {
    fn new() -> Self {
        Self(HashMap::new())
    }

    /// Remembers the key until `until`. False if it is remembered already.
    fn insert(&mut self, key: K, until: u64) -> bool {
        let now = now();
        self.0.retain(|_, deadline| *deadline > now);
        if self.0.contains_key(&key) {
            return false;
        }
        if self.0.len() >= REMEMBERED
            && let Some(oldest) = self
                .0
                .iter()
                .min_by_key(|(_, deadline)| **deadline)
                .map(|(key, _)| key.clone())
        {
            self.0.remove(&oldest);
        }
        self.0.insert(key, until);
        true
    }

    fn remove(&mut self, key: &K) {
        self.0.remove(key);
    }

    /// Whether the key is remembered still.
    fn contains(&mut self, key: &K) -> bool {
        let now = now();
        self.0.retain(|_, deadline| *deadline > now);
        self.0.contains_key(key)
    }

    /// The keys remembered still.
    fn current(&mut self) -> Vec<K> {
        let now = now();
        self.0.retain(|_, deadline| *deadline > now);
        self.0.keys().cloned().collect()
    }
}

/// A request another user sent in a room, as far as another device of the
/// account answering it is concerned: the SDK's request, which does not learn
/// of that by itself, see `VerificationRequest::answered_elsewhere()`.
trait EndsElsewhere: SendOutsideWasm + SyncOutsideWasm {
    /// Ends the request, sending nothing, as one another device of the
    /// account took up. Says whether it ended.
    fn answered_elsewhere(&self, device: &DeviceId) -> bool;
    /// Whether the request can still be answered here.
    fn is_open(&self) -> bool;
}

impl EndsElsewhere for VerificationRequest {
    fn answered_elsewhere(&self, device: &DeviceId) -> bool {
        VerificationRequest::answered_elsewhere(self, device)
    }

    fn is_open(&self) -> bool {
        !self.is_done() && !self.is_cancelled()
    }
}

/// A request in `TakenIn`.
struct Taken {
    request: Arc<dyn EndsElsewhere>,
    /// The user who asked.
    requester: OwnedUserId,
    /// When it can no longer be answered.
    until: u64,
}

/// The requests other users sent in a room that the SDK took in, by room and
/// event ID, until they could no longer be answered, shown here or not: one
/// set aside while the user was busy with another verification, or not
/// shown for another reason, is still the SDK's, and would be canceled with
/// the next request from the same user, sending that cancel into the room.
/// At most `REMEMBERED` of them: the oldest go first.
struct TakenIn(HashMap<(OwnedRoomId, OwnedEventId), Taken>);

impl TakenIn {
    /// Remembers a request until `taken.until`.
    fn insert(&mut self, key: (OwnedRoomId, OwnedEventId), taken: Taken) {
        let now = now();
        self.0.retain(|_, taken| taken.until > now);
        if !self.0.contains_key(&key)
            && self.0.len() >= REMEMBERED
            && let Some(oldest) = self
                .0
                .iter()
                .min_by_key(|(_, taken)| taken.until)
                .map(|(key, _)| key.clone())
        {
            self.0.remove(&oldest);
        }
        self.0.insert(key, taken);
    }

    /// The request with the given key, if it is remembered still.
    fn get(&mut self, key: &(OwnedRoomId, OwnedEventId)) -> Option<Arc<dyn EndsElsewhere>> {
        let now = now();
        self.0.retain(|_, taken| taken.until > now);
        self.0.get(key).map(|taken| taken.request.clone())
    }

    /// The requests remembered still that can be answered here, with the
    /// user who asked each.
    fn open(&mut self) -> Vec<(OwnedRoomId, OwnedEventId, OwnedUserId)> {
        let now = now();
        self.0.retain(|_, taken| taken.until > now);
        self.0
            .iter()
            .filter(|(_, taken)| taken.request.is_open())
            .map(|((room_id, event_id), taken)| {
                (room_id.clone(), event_id.clone(), taken.requester.clone())
            })
            .collect()
    }
}

/// The requests from other users and devices this device has shown, by the
/// user who asked and the request's flow ID, for as long as they could be
/// answered: whatever replaced or ended them since, they are never shown
/// again.
struct Shown(Remembered<(OwnedUserId, String)>);

impl Shown {
    /// Whether an incoming request may be shown, and if it may, remembers it
    /// as shown. One shown before never is. One the SDK announced, which can
    /// come late, because its room key or the keys of its device came only
    /// later, is shown only if it is not older than the request on display,
    /// `displayed`: when each was sent, in milliseconds since the epoch, as
    /// far as their events say.
    fn admit(
        &mut self,
        key: (OwnedUserId, String),
        sent: Option<u64>,
        announced: bool,
        displayed: Option<u64>,
    ) -> bool {
        if self.0.contains(&key) {
            return false;
        }
        if announced
            && let (Some(sent), Some(displayed)) = (sent, displayed)
            && sent < displayed
        {
            return false;
        }
        self.0
            .insert(key, sent.unwrap_or_else(now) + REQUEST_LIFETIME)
    }
}

/// When a request was sent, in milliseconds since the epoch, if its event
/// says.
fn sent_at(request: &VerificationRequest) -> Option<u64> {
    request.sent_at().map(|at| at.get().into())
}

/// Whether the event cancels or ends the verification the request with the
/// given event ID started.
fn ends(event: &AnySyncMessageLikeEvent, request: &EventId) -> bool {
    match event {
        AnySyncMessageLikeEvent::KeyVerificationCancel(SyncMessageLikeEvent::Original(e)) => {
            e.content.relates_to.event_id == request
        }
        AnySyncMessageLikeEvent::KeyVerificationDone(SyncMessageLikeEvent::Original(e)) => {
            e.content.relates_to.event_id == request
        }
        _ => false,
    }
}

/// Whether the event, later in a room's history than the request with the
/// given event ID, means the request can no longer be answered here: a
/// cancel or done from either side, the user who asked, `requester`, or the
/// account, `own`, or an answer from another device of the account. The SDK
/// takes a request's room events only from the user who asked, so it misses
/// the last two. Anyone else in the room's history, such as a member who has
/// left since, settles nothing.
fn settles(
    event: &AnySyncMessageLikeEvent,
    request: &EventId,
    requester: &UserId,
    own: &UserId,
) -> bool {
    let sender = event.sender();
    if ends(event, request) {
        return sender == requester || sender == own;
    }
    if sender != own {
        return false;
    }
    match event {
        AnySyncMessageLikeEvent::KeyVerificationReady(SyncMessageLikeEvent::Original(e)) => {
            e.content.relates_to.event_id == request
        }
        AnySyncMessageLikeEvent::KeyVerificationStart(SyncMessageLikeEvent::Original(e)) => {
            e.content.relates_to.event_id == request
        }
        _ => false,
    }
}

/// What a room event of a verification that settles a request says another
/// device of the account did with it, see `settles`, with the device the event
/// names, if any.
fn ended_how(event: &AnySyncMessageLikeEvent) -> Option<(EndedElsewhere, Option<&DeviceId>)> {
    match event {
        AnySyncMessageLikeEvent::KeyVerificationReady(SyncMessageLikeEvent::Original(e)) => {
            Some((EndedElsewhere::Answered, Some(&e.content.from_device)))
        }
        AnySyncMessageLikeEvent::KeyVerificationStart(SyncMessageLikeEvent::Original(e)) => {
            Some((EndedElsewhere::Answered, Some(&e.content.from_device)))
        }
        AnySyncMessageLikeEvent::KeyVerificationCancel(SyncMessageLikeEvent::Original(_)) => {
            Some((EndedElsewhere::Canceled, None))
        }
        AnySyncMessageLikeEvent::KeyVerificationDone(SyncMessageLikeEvent::Original(_)) => {
            Some((EndedElsewhere::Verified, None))
        }
        _ => None,
    }
}

/// Who sent a room event that settles a request, as far as it can be told.
enum SentBy {
    /// The user who asked.
    Requester,
    /// Another device of the account, see [`from_own_device_in`].
    OtherOwnDevice(OwnedDeviceId),
    /// This device, see [`from_this_device`].
    ThisDevice,
    /// The account, as far as the homeserver says: a plaintext event in an
    /// encrypted room, or one this device cannot tie to a device of the
    /// account.
    NotTold,
}

/// What the events later in a room's history than a request, and settling it
/// by `settles`, oldest first, do with it.
#[derive(Debug, Default, PartialEq)]
struct Settled {
    /// Nothing is left to ask.
    settled: bool,
    /// This device answered before any other device of the account.
    answered_here: bool,
    /// The latest of what another device of the account did.
    elsewhere: Option<(EndedElsewhere, OwnedDeviceId)>,
}

/// See [`Settled`]. An event in the account's name counts as it does when the
/// sync brings it: the homeserver could make up a plaintext one to keep a
/// request from being shown.
fn settled_by<'a>(
    later: impl IntoIterator<Item = (&'a AnySyncMessageLikeEvent, SentBy)>,
) -> Settled {
    let mut settled = Settled::default();
    for (event, sent_by) in later {
        let Some((how, _)) = ended_how(event) else {
            continue;
        };
        match sent_by {
            SentBy::Requester => settled.settled = true,
            SentBy::OtherOwnDevice(device) => {
                settled.settled = true;
                settled.elsewhere = Some((how, device));
            }
            SentBy::ThisDevice => {
                settled.settled = true;
                settled.answered_here |=
                    how == EndedElsewhere::Answered && settled.elsewhere.is_none();
            }
            SentBy::NotTold => {}
        }
    }
    settled
}

/// A room event as `settles` reads it, with how it was encrypted, if it was.
fn message_like(
    event: &TimelineEvent,
) -> Option<(AnySyncMessageLikeEvent, Option<Arc<EncryptionInfo>>)> {
    match event.raw().deserialize() {
        Ok(AnySyncTimelineEvent::MessageLike(raw)) => Some((raw, event.encryption_info().cloned())),
        _ => None,
    }
}

/// What the events later in a room's history than the request with the
/// given event ID from `requester`, oldest first, do with it, see
/// `settled_by`. An event in the account's name, `own`, counts as it does
/// when the sync brings it, see `from_own_device_in`: the homeserver could
/// make up a plaintext one to keep a request from being shown.
async fn settled_in(
    client: &Client,
    room: &Room,
    request: &EventId,
    requester: &UserId,
    own: &UserId,
    later: &[(AnySyncMessageLikeEvent, Option<Arc<EncryptionInfo>>)],
) -> Settled {
    let mut settling = Vec::new();
    for (event, info) in later {
        if !settles(event, request, requester, own) {
            continue;
        }
        let sent_by = if event.sender() != own {
            SentBy::Requester
        } else {
            let named = ended_how(event).and_then(|(_, named)| named);
            let info = info.as_deref();
            if let Some(device) = from_own_device_in(client, room, own, named, info).await {
                SentBy::OtherOwnDevice(device)
            } else if from_this_device(client, room, own, named, info).await {
                SentBy::ThisDevice
            } else {
                SentBy::NotTold
            }
        };
        settling.push((event, sent_by));
    }
    settled_by(settling)
}

/// Whether a room event of a verification comes from another device of the
/// account: sent by the account, and, where the event says which device sent
/// it, not by this one.
fn from_other_own_device(client: &Client, sender: &UserId, device: Option<&DeviceId>) -> bool {
    client.user_id() == Some(sender)
        && device.is_none_or(|device| client.device_id() != Some(device))
}

/// The device of the account that sent a room event of a verification, in
/// the given room, if it comes from another device of the account as far as
/// it can be told, see [`from_other_own_device`]; empty for a plaintext event
/// that does not name it. In an encrypted room, only an event that was
/// decrypted counts, with a room key from a device of the account this device
/// knows, which the event names if it names one: the homeserver could make up
/// a plaintext event in the account's name. A plaintext event counts only in
/// a room known not to be encrypted. The SDK itself takes a request's room
/// events, plaintext or not, by their sender alone, and only from the user who
/// asked.
async fn from_own_device_in(
    client: &Client,
    room: &Room,
    sender: &UserId,
    device: Option<&DeviceId>,
    info: Option<&EncryptionInfo>,
) -> Option<OwnedDeviceId> {
    if !from_other_own_device(client, sender, device) {
        return None;
    }
    let Some(info) = info else {
        let plain = matches!(
            room.latest_encryption_state().await,
            Ok(state) if !state.is_encrypted() && !state.is_unknown()
        );
        return plain.then(|| device.map_or_else(|| "".into(), ToOwned::to_owned));
    };
    let sent_by = info.sender_device.as_deref()?;
    if *info.sender != *sender
        || device.is_some_and(|device| device != sent_by)
        || client.device_id() == Some(sent_by)
        || matches!(
            info.verification_state,
            VerificationState::Unverified(
                VerificationLevel::None(_) | VerificationLevel::MismatchedSender
            )
        )
    {
        return None;
    }
    matches!(
        client.encryption().get_device(sender, sent_by).await,
        Ok(Some(_))
    )
    .then(|| sent_by.to_owned())
}

/// Whether a room event of a verification is this device's own, as the sync
/// brings it back, naming this device if it names one: in an encrypted room,
/// only one this device encrypted.
async fn from_this_device(
    client: &Client,
    room: &Room,
    sender: &UserId,
    device: Option<&DeviceId>,
    info: Option<&EncryptionInfo>,
) -> bool {
    let Some(this) = client.device_id() else {
        return false;
    };
    if client.user_id() != Some(sender) || device.is_some_and(|device| device != this) {
        return false;
    }
    match info {
        Some(info) => *info.sender == *sender && info.sender_device.as_deref() == Some(this),
        None => matches!(
            room.latest_encryption_state().await,
            Ok(state) if !state.is_encrypted() && !state.is_unknown()
        ),
    }
}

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

/// Changes what the UIs are told of a verification, unless they were told it
/// ended: a late change of its method never takes an end back.
fn unless_ended(v: &mut Verification, change: impl FnOnce(&mut Verification)) {
    if !matches!(
        v.phase,
        VerificationPhase::Cancelled | VerificationPhase::Done | VerificationPhase::DeviceOnly
    ) {
        change(v);
    }
}

/// Whether what this device knows of a user's verification is shown before
/// the homeserver is asked: when it takes back a "verified" that is shown.
fn shows_at_once(last: Option<&UserVerification>, known: &UserVerification) -> bool {
    !known.verified && last.is_some_and(|last| last.verified)
}

/// What is shown of a user's verification once the homeserver was asked:
/// its answer, or what this device knows when it could not be asked, so that
/// a failed refresh never leaves "verified" standing.
fn after_refresh(known: UserVerification, fetched: Result<UserVerification>) -> UserVerification {
    match fetched {
        Ok(fetched) => fetched,
        Err(error) => {
            tracing::debug!(error = %error.message, "could not fetch the user's keys");
            known
        }
    }
}

/// Whether the account vouches for a user it just verified, read back from
/// the homeserver: the SDK uploads its signature on their identity but keeps
/// its copy of the identity as it was until the next key query, which nothing
/// may prompt. Once the copy changes, whatever follows the identity, as
/// `userVerification` does, sees it verified. `None` when it vouches, or why
/// it does not.
async fn vouches_for(
    active: Weak<Active>,
    user_id: &UserId,
    verified: Option<&str>,
) -> Option<DeviceOnly> {
    let Some(client) = active.upgrade().map(|active| active.client.clone()) else {
        return Some(DeviceOnly::NotSigned);
    };
    let encryption = client.encryption();
    // The identity the verification compared, and no other the user has
    // since.
    let read_back = || async {
        match encryption.request_user_identity(user_id).await {
            Ok(identity) => identity.is_some_and(|identity| {
                identity.is_verified() && master_key(&identity).as_deref() == verified
            }),
            Err(error) => {
                tracing::debug!(%error, "could not read the identity back");
                false
            }
        }
    };
    // The account may have vouched for them already, from another device.
    if read_back().await {
        return None;
    }
    // This device signs other users only with the account's key for it, and
    // only once it trusts the account's identity: keys it made itself that
    // never became the account's sign nothing.
    let Some(own) = client.user_id() else {
        return Some(DeviceOnly::NoUserSigningKey);
    };
    let trusted = matches!(
        encryption.get_user_identity(own).await,
        Ok(Some(identity)) if identity.is_verified()
    );
    let has_key = encryption
        .cross_signing_status()
        .await
        .is_some_and(|status| status.has_user_signing);
    if !trusted || !has_key {
        return Some(DeviceOnly::NoUserSigningKey);
    }
    for wait in READ_BACK {
        sleep(wait).await;
        if read_back().await {
            return None;
        }
    }
    Some(DeviceOnly::NotSigned)
}

/// The master key of a user's identity, unpadded base64.
fn master_key(identity: &matrix_sdk::encryption::identities::UserIdentity) -> Option<String> {
    identity
        .master_key()
        .get_first_key()
        .map(|key| key.to_base64())
}

/// What a method that went through verified of the other user: their device,
/// and the master key of their identity.
#[derive(Debug, PartialEq, Eq)]
struct Verified {
    device: bool,
    identity: Option<String>,
}

impl Verified {
    /// From the users of the devices a method verified, and the users and
    /// master keys of the identities.
    fn of<'a>(
        user_id: &UserId,
        mut devices: impl Iterator<Item = &'a UserId>,
        mut identities: impl Iterator<Item = (&'a UserId, Option<String>)>,
    ) -> Self {
        Self {
            device: devices.any(|of| of == user_id),
            identity: identities
                .find(|(of, _)| *of == user_id)
                .and_then(|(_, key)| key),
        }
    }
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
    /// Whether it went through, and what follows was taken up.
    vouching: bool,
    /// The live timeline of the room a verification goes through, held while
    /// it runs: a built timeline is a subscribed room, whose events all come
    /// down with the sync instead of the newest one only.
    room: Option<Arc<matrix_sdk_ui::Timeline>>,
}

impl Flow {
    /// What the method that went through verified of `user_id`, once one
    /// did.
    fn verified(&self, user_id: &UserId) -> Option<Verified> {
        let (devices, identities) = if let Some(sas) = self.sas.as_ref().filter(|sas| sas.is_done())
            && let SasState::Done {
                verified_devices,
                verified_identities,
            } = sas.state()
        {
            (verified_devices, verified_identities)
        } else if let Some((_, qr)) = self.qr.as_ref().filter(|(_, qr)| qr.is_done())
            && let QrVerificationState::Done {
                verified_devices,
                verified_identities,
            } = qr.state()
        {
            (verified_devices, verified_identities)
        } else {
            return None;
        };
        Some(Verified::of(
            user_id,
            devices.iter().map(|device| device.user_id()),
            identities.iter().map(|identity| {
                let key = identity.master_key().get_first_key();
                (identity.user_id(), key.map(|key| key.to_base64()))
            }),
        ))
    }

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
    /// The joins of the account whose room was looked through already, for
    /// as long as a request found there could be answered: the sync can
    /// bring the same join event more than once.
    joins_looked_at: Mutex<Remembered<OwnedEventId>>,
    /// The requests read from a room's history and handed to the SDK, until
    /// they could no longer be answered: each is handed once, however often
    /// the room is looked through.
    requests_handed: Mutex<Remembered<OwnedEventId>>,
    /// Rooms just joined whose history held a request that could not be
    /// taken yet, or an event that could not be read yet: they are looked
    /// through again when room keys or device keys arrive.
    look_again: Mutex<Remembered<OwnedRoomId>>,
    /// The requests from others shown so far, see `Shown`.
    shown: Mutex<Shown>,
    /// The requests, by room and event ID, that another device of the
    /// account took up or ended, until they could no longer be answered: one
    /// shown only later asks nothing, see `ended_on_another_device`.
    ended_elsewhere: Mutex<Remembered<(OwnedRoomId, OwnedEventId)>>,
    /// The requests, by room and event ID, that this device answered before
    /// any other device of the account did, as the room's events show:
    /// another device's answer after it is the spare one, see
    /// `ended_on_another_device`.
    answered_here: Mutex<Remembered<(OwnedRoomId, OwnedEventId)>>,
    /// The in-room requests from other users the SDK took in, see `TakenIn`.
    taken_in: Mutex<TakenIn>,
}

impl Verifications {
    pub fn new(done: tokio::sync::broadcast::Sender<()>) -> Arc<Self> {
        Arc::new(Self {
            state: watch::channel(None).0,
            flow: Mutex::new(None),
            done,
            active: OnceLock::new(),
            joins_looked_at: Mutex::new(Remembered::new()),
            requests_handed: Mutex::new(Remembered::new()),
            look_again: Mutex::new(Remembered::new()),
            shown: Mutex::new(Shown(Remembered::new())),
            ended_elsewhere: Mutex::new(Remembered::new()),
            answered_here: Mutex::new(Remembered::new()),
            taken_in: Mutex::new(TakenIn(HashMap::new())),
        })
    }

    pub fn attach(self: &Arc<Self>, active: &Arc<Active>) {
        let _ = self.active.set(Arc::downgrade(active));
        let this = self.clone();
        let client = active.client.clone();
        active.keep(spawn(async move { this.look_again_on_keys(&client).await }));
        let this = self.clone();
        let client = active.client.clone();
        active.keep(spawn(
            async move { this.look_again_on_devices(&client).await },
        ));
        let this = self.clone();
        let client = active.client.clone();
        active.keep(spawn(async move { this.follow_announced(&client).await }));
    }

    /// Follows the requests the SDK announces as it takes them in. The
    /// handlers below see a request that comes readable with a sync, and the
    /// history of a room just joined; one decrypted only when its room key
    /// came, or set aside until the keys of the device that sent it came,
    /// arrives only this way. It is followed after a moment, so that a
    /// cancel or done that came with it ends it first and it is not asked.
    async fn follow_announced(self: &Arc<Self>, client: &Client) {
        let Some(requests) = client.encryption().incoming_verification_requests().await else {
            return;
        };
        let mut requests = pin!(requests);
        while let Some(request) = requests.next().await {
            let this = self.clone();
            self.keep(spawn(async move {
                sleep(ANNOUNCED_SETTLE).await;
                if !request.we_started() {
                    this.follow_announced_request(request);
                }
            }));
        }
    }

    /// Looks through the rooms in `look_again` again once keys of theirs
    /// arrive, which may make a request there readable.
    async fn look_again_on_keys(self: &Arc<Self>, client: &Client) {
        let Some(keys) = client.encryption().room_keys_received_stream().await else {
            return;
        };
        let mut keys = pin!(keys);
        while let Some(received) = keys.next().await {
            // Keys missed while lagging behind may be of any room.
            let rooms: Option<HashSet<OwnedRoomId>> = received
                .ok()
                .map(|keys| keys.into_iter().map(|key| key.room_id).collect());
            self.look_again(client, |room_id| {
                rooms.as_ref().is_none_or(|rooms| rooms.contains(room_id))
            });
        }
    }

    /// Looks through the rooms in `look_again` again once new devices are
    /// known, which may be the one a request there came from.
    async fn look_again_on_devices(self: &Arc<Self>, client: &Client) {
        let Ok(devices) = client.encryption().devices_stream().await else {
            return;
        };
        let mut devices = pin!(devices);
        while let Some(update) = devices.next().await {
            if !update.new.is_empty() || !update.changed.is_empty() {
                self.look_again(client, |_| true);
            }
        }
    }

    fn look_again(self: &Arc<Self>, client: &Client, which: impl Fn(&RoomId) -> bool) {
        let rooms = self.look_again.lock().unwrap().current();
        for room_id in rooms.into_iter().filter(|room_id| which(room_id)) {
            if let Some(room) = client.get_room(&room_id) {
                let this = self.clone();
                let client = client.clone();
                self.keep(spawn(async move {
                    this.look_back_for_requests(&client, &room).await
                }));
            }
        }
        self.look_at_answers_again(client, which);
    }

    /// Reads the answers to the requests from other users the SDK took in,
    /// in the rooms `which` names, that can still be answered here, shown or
    /// not: another device's answer may be readable only once its room key
    /// arrives, or tied to a device of the account only once that device is
    /// known, and the SDK, which takes it then, does not pass it on.
    fn look_at_answers_again(self: &Arc<Self>, client: &Client, which: impl Fn(&RoomId) -> bool) {
        let open = self.taken_in.lock().unwrap().open();
        for (room_id, request, requester) in open {
            if !which(&room_id) {
                continue;
            }
            if let Some(room) = client.get_room(&room_id) {
                let this = self.clone();
                let client = client.clone();
                self.keep(spawn(async move {
                    this.look_at_answers(&client, &room, &request, &requester)
                        .await
                }));
            }
        }
    }

    /// Reads the answers to a request from `requester` in the room, from the
    /// homeserver's relations of the request event, wherever in the room's
    /// history they are, and ends the request here if another device of the
    /// account took it up or ended it, see `settled_in`.
    async fn look_at_answers(
        self: &Arc<Self>,
        client: &Client,
        room: &Room,
        request: &EventId,
        requester: &UserId,
    ) {
        let Some(own) = client.user_id() else {
            return;
        };
        let mut options = RelationsOptions {
            dir: Direction::Forward,
            limit: Some(ANSWERS_PAGE.into()),
            include_relations: IncludeRelations::RelationsOfType(RelationType::Reference),
            ..Default::default()
        };
        // Oldest first, as the room's history has them.
        let mut answers = Vec::new();
        for _ in 0..ANSWERS_PAGES {
            let relations = match room.relations(request.to_owned(), options.clone()).await {
                Ok(relations) => relations,
                Err(error) => {
                    tracing::debug!(%error, "could not read the answers to a request");
                    return;
                }
            };
            answers.extend(relations.chunk.iter().filter_map(message_like));
            let Some(next) = relations.next_batch_token else {
                break;
            };
            options.from = Some(next);
        }
        let settled = settled_in(client, room, request, requester, own, &answers).await;
        self.take_settled(room.room_id(), request, &settled);
    }

    /// Takes in what another device of the account, or this one, did with a
    /// request, as the events after it in the room's history say.
    fn take_settled(&self, room_id: &RoomId, request: &EventId, settled: &Settled) {
        if settled.answered_here {
            self.answered_here_first(room_id, request);
        }
        // What another device of the account did closes the request here
        // should it be shown already, and is remembered for one the SDK hands
        // over only later.
        if let Some((how, device)) = &settled.elsewhere {
            self.ended_on_another_device(room_id, request, *how, device);
        }
    }

    /// Takes in the requests the account's other devices and other users
    /// send.
    ///
    /// The client holds its handlers for as long as it lives, and what is
    /// followed here holds the client: the handlers hold this weakly, or
    /// the client, and the stores it keeps open, would outlive the account.
    pub fn listen(self: &Arc<Self>, client: &Client) {
        // Another user asks in a room, addressed to the account.
        let this = Arc::downgrade(self);
        client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, client: Client| {
            let this = this.upgrade();
            async move {
                if let Some(this) = this
                    && is_request_to(&client, &event)
                {
                    this.take_room_request(&client, &event).await;
                }
            }
        });

        // The sync gives a room that was just joined only its latest event,
        // the join, so a request sent to the room before it never comes that
        // way. It is looked for among the room's latest events.
        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: OriginalSyncRoomMemberEvent, room: Room, client: Client| {
                let this = this.upgrade();
                async move {
                    let Some(this) = this else { return };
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
                            .insert(event.event_id.clone(), now() + REQUEST_LIFETIME);
                    if new {
                        let looking = this.clone();
                        this.keep(spawn(async move {
                            looking.look_back_for_requests(&client, &room).await
                        }));
                    }
                }
            },
        );

        // Another device of the account answered or ended, in a room, a
        // request shown here. The SDK takes a request's room events only from
        // the user who asked, so this device would keep asking.
        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: OriginalSyncKeyVerificationReadyEvent,
                  room: Room,
                  info: Option<EncryptionInfo>,
                  client: Client| {
                let this = this.upgrade();
                async move {
                    let Some(this) = this else { return };
                    // This device's own answer, before any other's: it is
                    // the one the user who asked takes up.
                    if from_this_device(
                        &client,
                        &room,
                        &event.sender,
                        Some(&event.content.from_device),
                        info.as_ref(),
                    )
                    .await
                    {
                        this.answered_here_first(
                            room.room_id(),
                            &event.content.relates_to.event_id,
                        );
                        return;
                    }
                    let ours = from_own_device_in(
                        &client,
                        &room,
                        &event.sender,
                        Some(&event.content.from_device),
                        info.as_ref(),
                    )
                    .await;
                    if let Some(device) = ours {
                        this.ended_on_another_device(
                            room.room_id(),
                            &event.content.relates_to.event_id,
                            EndedElsewhere::Answered,
                            &device,
                        );
                    }
                }
            },
        );
        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: OriginalSyncKeyVerificationCancelEvent,
                  room: Room,
                  info: Option<EncryptionInfo>,
                  client: Client| {
                let this = this.upgrade();
                async move {
                    let Some(this) = this else { return };
                    let ours =
                        from_own_device_in(&client, &room, &event.sender, None, info.as_ref())
                            .await;
                    if let Some(device) = ours {
                        this.ended_on_another_device(
                            room.room_id(),
                            &event.content.relates_to.event_id,
                            EndedElsewhere::Canceled,
                            &device,
                        );
                    }
                }
            },
        );
        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: OriginalSyncKeyVerificationDoneEvent,
                  room: Room,
                  info: Option<EncryptionInfo>,
                  client: Client| {
                let this = this.upgrade();
                async move {
                    let Some(this) = this else { return };
                    let ours =
                        from_own_device_in(&client, &room, &event.sender, None, info.as_ref())
                            .await;
                    if let Some(device) = ours {
                        this.ended_on_another_device(
                            room.room_id(),
                            &event.content.relates_to.event_id,
                            EndedElsewhere::Verified,
                            &device,
                        );
                    }
                }
            },
        );
        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: OriginalSyncKeyVerificationStartEvent,
                  room: Room,
                  info: Option<EncryptionInfo>,
                  client: Client| {
                let this = this.upgrade();
                async move {
                    let Some(this) = this else { return };
                    let ours = from_own_device_in(
                        &client,
                        &room,
                        &event.sender,
                        Some(&event.content.from_device),
                        info.as_ref(),
                    )
                    .await;
                    if let Some(device) = ours {
                        this.ended_on_another_device(
                            room.room_id(),
                            &event.content.relates_to.event_id,
                            EndedElsewhere::Answered,
                            &device,
                        );
                    }
                }
            },
        );

        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: ToDeviceKeyVerificationRequestEvent, client: Client| {
                let this = this.upgrade();
                async move {
                    let Some(this) = this else { return };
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
                            this.keep(spawn(async move {
                                if let Err(error) = client
                                    .encryption()
                                    .request_user_identity(&event.sender)
                                    .await
                                {
                                    tracing::debug!(%error, "could not fetch the account's keys");
                                }
                            }));
                        }
                        None => {}
                    }
                }
            },
        );
    }

    /// Follows a request another user sent in a room. False when the SDK
    /// does not know it: the keys of the device that sent it are not known
    /// yet.
    async fn take_room_request(
        self: &Arc<Self>,
        client: &Client,
        event: &OriginalSyncRoomMessageEvent,
    ) -> bool {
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
        let Some(request) = request else {
            return false;
        };
        // A request the sync brings again, long after it was answered or gave
        // up, is not asked anew.
        if !request.is_done() && !request.is_cancelled() {
            self.follow(request, true, false);
        }
        true
    }

    /// Takes in the requests to the account among the latest events of a
    /// room that was just joined. The SDK takes them only from a direct
    /// chat, from its other member, with the checks of a request the sync
    /// brings. A request that a cancel or done later in the same history
    /// ended, or that another device of the account answered there, is not
    /// asked. A room whose history held a request that could
    /// not be taken yet, or an event that could not be read yet, is looked
    /// through again when keys arrive.
    async fn look_back_for_requests(self: &Arc<Self>, client: &Client, room: &Room) {
        // Only a direct chat is read, see above.
        if room.active_members_count() > 2 {
            return;
        }
        let mut options = MessagesOptions::backward();
        options.limit = LOOK_BACK.into();
        let messages = match room.messages(options).await {
            Ok(messages) => messages,
            Err(error) => {
                tracing::debug!(%error, "could not read the latest events of a joined room");
                return;
            }
        };
        // Oldest first, so that a cancel or done comes after its request.
        let events: Vec<_> = messages
            .chunk
            .iter()
            .rev()
            .filter_map(message_like)
            .collect();
        let mut unfinished = false;
        for (index, (event, _)) in events.iter().enumerate() {
            // A request may be among the events that cannot be read yet,
            // unless it is too old to be answered anyway.
            if matches!(event, AnySyncMessageLikeEvent::RoomEncrypted(_)) {
                unfinished |= expiry(event.origin_server_ts()) > now();
                continue;
            }
            let AnySyncMessageLikeEvent::RoomMessage(SyncMessageLikeEvent::Original(message)) =
                event
            else {
                continue;
            };
            if !is_request_to(client, message) {
                continue;
            }
            let expires = expiry(message.origin_server_ts);
            if expires <= now() {
                continue;
            }
            // Ended, or answered on another device of the account, later in
            // the same history: there is nothing left to ask.
            let Some(own) = client.user_id() else {
                continue;
            };
            let later = &events[index + 1..];
            let settled =
                settled_in(client, room, &message.event_id, &message.sender, own, later).await;
            if settled.settled {
                self.take_settled(room.room_id(), &message.event_id, &settled);
                self.requests_handed
                    .lock()
                    .unwrap()
                    .insert(message.event_id.clone(), expires);
                continue;
            }
            if !self
                .requests_handed
                .lock()
                .unwrap()
                .insert(message.event_id.clone(), expires)
            {
                continue;
            }
            let mut synced = client.subscribe_to_room_updates(room.room_id());
            let taken = client
                .encryption()
                .receive_room_verification_event(room.room_id(), event)
                .await;
            if let Err(error) = taken {
                tracing::debug!(%error, "could not take in a request");
                self.requests_handed
                    .lock()
                    .unwrap()
                    .remove(&message.event_id);
                unfinished = true;
                continue;
            }
            // Answered before the sync that brought the join is through, the
            // replies wait for the account's own keys to be fetched again,
            // five seconds each. Where the sync of this room brings the
            // request too, it is followed from there.
            let next_sync = pin!(synced.recv());
            let at_most = pin!(sleep(SETTLE));
            future::select(next_sync, at_most).await;
            if !self.take_room_request(client, message).await {
                // Handed again once the keys of its device are known.
                self.requests_handed
                    .lock()
                    .unwrap()
                    .remove(&message.event_id);
                unfinished = true;
            }
        }
        let mut look_again = self.look_again.lock().unwrap();
        if unfinished {
            look_again.insert(room.room_id().to_owned(), now() + REQUEST_LIFETIME);
        } else {
            look_again.remove(&room.room_id().to_owned());
        }
    }

    /// Makes a request the account's verification and reports on it until
    /// it is over.
    fn follow(self: &Arc<Self>, request: VerificationRequest, incoming: bool, can_scan: bool) {
        self.follow_from(request, incoming, can_scan, false);
    }

    /// `follow` for a request the SDK announced, see `Shown::admit`.
    fn follow_announced_request(self: &Arc<Self>, request: VerificationRequest) {
        self.follow_from(request, true, false, true);
    }

    fn follow_from(
        self: &Arc<Self>,
        request: VerificationRequest,
        incoming: bool,
        can_scan: bool,
        announced: bool,
    ) {
        // Another device of the account may answer it later, which ends it
        // whether it is shown here or not. One another device answered or
        // ended before asks nothing, and ends now, also while the user is
        // busy with another verification.
        if incoming
            && let Some(room_id) = request.room_id()
            && let Ok(event_id) = EventId::parse(request.flow_id())
        {
            let until = sent_at(&request).unwrap_or_else(now) + REQUEST_LIFETIME;
            self.taken_in.lock().unwrap().insert(
                (room_id.to_owned(), event_id),
                Taken {
                    request: Arc::new(request.clone()),
                    requester: request.other_user_id().to_owned(),
                    until,
                },
            );
            if self.ended_on_another_device_before(room_id, request.flow_id()) {
                request.answered_elsewhere("".into());
                return;
            }
        }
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
            if incoming {
                // One cancelled or done before it could be shown asks
                // nothing, nor one another device of the account took up or
                // ended before, which the SDK does not know of.
                if request.is_cancelled() || request.is_done() {
                    return;
                }
                let key = (
                    request.other_user_id().to_owned(),
                    request.flow_id().to_owned(),
                );
                let displayed = flow.as_ref().and_then(|flow| sent_at(&flow.request));
                let admitted =
                    self.shown
                        .lock()
                        .unwrap()
                        .admit(key, sent_at(&request), announced, displayed);
                if !admitted {
                    return;
                }
            }
            // A request it replaces, ours waiting for an answer or an older
            // one asked of us, is cancelled, so that the other side does not
            // wait for it.
            let replaced = flow
                .as_ref()
                .filter(|old| incoming && !old.over())
                .map(|old| old.request.clone());
            if let Some(replaced) = replaced {
                self.keep(spawn(async move {
                    if let Err(error) = replaced.cancel().await {
                        tracing::debug!(%error, "could not cancel a request a new one replaced");
                    }
                }));
            }
            *flow = Some(Flow {
                request: request.clone(),
                sas: None,
                qr: None,
                can_scan,
                vouching: false,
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
            device_only: None,
            device_verified: false,
            ended_elsewhere: None,
        }));

        let this = self.clone();
        self.keep(spawn(async move {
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
                        this.update_unless_ended(request.flow_id(), |v| {
                            other_device!(v, &other_device_data)
                        });
                    }
                    VerificationRequestState::Ready {
                        other_device_data, ..
                    } => {
                        this.update_unless_ended(request.flow_id(), |v| {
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
                        this.request_cancelled(
                            request.flow_id(),
                            info.reason(),
                            info.cancel_code(),
                            info.cancelled_by_us(),
                        );
                        this.release_room(&request);
                        return;
                    }
                }
                match changes.next().await {
                    Some(next) => state = next,
                    None => return,
                }
            }
        }));
    }

    /// Has the account's end stop `task`, which holds what a verification
    /// holds (and with it the client): a request, a code or the account. A
    /// task started once the account is gone stops at once.
    fn keep(&self, task: JoinHandle<()>) {
        // Unit tests drive a `Verifications` no account was attached to: its
        // tasks run on their own there.
        #[cfg(test)]
        if self.active.get().is_none() {
            return;
        }
        match self.active.get().and_then(Weak::upgrade) {
            Some(active) => active.keep(task),
            None => task.abort(),
        }
    }

    /// Builds the live timeline of the room a verification goes through and
    /// keeps it while the verification is the account's.
    fn hold_room(self: &Arc<Self>, request: &VerificationRequest, room_id: String) {
        let Some(active) = self.active.get().and_then(Weak::upgrade) else {
            return;
        };
        let this = self.clone();
        let flow_id = request.flow_id().to_owned();
        self.keep(spawn(async move {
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
        }));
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
        self.update_unless_ended(request.flow_id(), |v| v.can_scan = scan);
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
        self.keep(spawn(async move {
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
                // A request that ended stays ended: a code this device shows
                // is still started when a code it scanned ended the request.
                // Checked under the lock the UIs' state changes under, so that
                // an end published since cannot be overwritten.
                if !this.while_current_qr(&request, &key, || {
                    this.update(&request, |v| {
                        if !request.is_cancelled() && !request.is_done() {
                            unless_ended(v, change);
                        }
                    });
                }) {
                    return;
                }
                if changes.next().await.is_none() {
                    return;
                }
            }
        }));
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
        let verified = {
            let mut flow = self.flow.lock().unwrap();
            match flow
                .as_mut()
                .filter(|flow| flow.request.flow_id() == request.flow_id())
            {
                Some(flow) if !flow.vouching => {
                    let verified = flow.verified(request.other_user_id());
                    flow.vouching = verified.is_some();
                    verified
                }
                _ => None,
            }
        };
        let Some(verified) = verified else {
            return;
        };
        let Some(active) = self.active.get().and_then(Weak::upgrade) else {
            return;
        };
        self.release_room(request);
        // The flow is over: what it verified is in `verified`.
        let _ = self.done.send(());
        if active.client.user_id() == Some(request.other_user_id()) {
            self.update(request, |v| {
                v.phase = VerificationPhase::Done;
                v.qr_code = None;
                v.can_scan = false;
            });
            return;
        }
        // The SDK counts a verification with another user as done once it
        // verified what its method verifies (their device and identity by
        // emoji, their identity alone by QR code), also when the account
        // could not sign their identity: this device lacks the key for it, or
        // their identity is not the one compared. Done is said only once the
        // signature on the identity compared is read back.
        self.update(request, |v| {
            v.phase = VerificationPhase::Confirmed;
            v.qr_code = None;
            v.can_scan = false;
        });
        let request = request.clone();
        let weak = Arc::downgrade(&active);
        active.keep(spawn(async move {
            let outcome = match &verified.identity {
                Some(identity) => {
                    vouches_for(weak.clone(), request.other_user_id(), Some(identity)).await
                }
                // Their identity was not compared: nothing to vouch for.
                None => Some(DeviceOnly::NotSigned),
            };
            let Some(active) = weak.upgrade() else {
                return;
            };
            active.verifications.update(&request, |v| match outcome {
                None => v.phase = VerificationPhase::Done,
                Some(reason) => {
                    v.phase = VerificationPhase::DeviceOnly;
                    v.device_only = Some(reason);
                    v.device_verified = verified.device;
                }
            });
        }));
    }

    /// Another device of the account took up or ended, in the given room,
    /// the request with the given event ID, which the caller made sure of.
    /// It is remembered until the request can no longer be answered, so that
    /// one shown only later asks nothing; one shown here ends, saying so,
    /// also one this device accepted whose answer came after the other's.
    /// What it says is published first: the SDK's request, which does not
    /// learn of it by itself, then ends too, sending nothing, also when it
    /// would have timed out, and the SDK's end says nothing else.
    ///
    /// An answer from another device after this device's own is the spare
    /// one, and changes nothing here.
    fn ended_on_another_device(
        &self,
        room_id: &RoomId,
        event_id: &EventId,
        how: EndedElsewhere,
        device: &DeviceId,
    ) {
        let key = (room_id.to_owned(), event_id.to_owned());
        if how == EndedElsewhere::Answered && self.answered_here.lock().unwrap().contains(&key) {
            return;
        }
        self.ended_elsewhere
            .lock()
            .unwrap()
            .insert(key.clone(), now() + REQUEST_LIFETIME);
        self.taken_elsewhere(room_id, event_id.as_str(), how);
        if let Some(flow) = self.flow.lock().unwrap().as_ref()
            && flow.request.flow_id() == event_id.as_str()
            && flow.request.room_id() == Some(room_id)
        {
            flow.request.answered_elsewhere(device);
        }
        // Also one the SDK took in that is not shown here.
        let taken = self.taken_in.lock().unwrap().get(&key);
        if let Some(request) = taken {
            request.answered_elsewhere(device);
        }
    }

    /// This device's answer to the request with the given event ID, in the
    /// given room, came before any other device's, see
    /// `ended_on_another_device`.
    fn answered_here_first(&self, room_id: &RoomId, event_id: &EventId) {
        let key = (room_id.to_owned(), event_id.to_owned());
        if !self.ended_elsewhere.lock().unwrap().contains(&key) {
            self.answered_here
                .lock()
                .unwrap()
                .insert(key, now() + REQUEST_LIFETIME);
        }
    }

    /// Whether another device of the account took up or ended the request,
    /// see `ended_on_another_device`.
    fn ended_on_another_device_before(&self, room_id: &RoomId, flow_id: &str) -> bool {
        let Ok(event_id) = EventId::parse(flow_id) else {
            return false;
        };
        self.ended_elsewhere
            .lock()
            .unwrap()
            .contains(&(room_id.to_owned(), event_id))
    }

    /// Ends the request with the given flow ID, sent in the given room, while
    /// this device shows it unanswered, or accepted and not taken up yet,
    /// saying what another device of the account did with it: nothing is
    /// sent. A request the verification went on with here, or one from
    /// another room, is left alone. Says whether it ended one.
    fn taken_elsewhere(&self, room_id: &RoomId, flow_id: &str, how: EndedElsewhere) -> bool {
        let ended = self.state.send_if_modified(|state| match state {
            Some(verification)
                if verification.flow_id == flow_id
                    && verification.room_id.as_deref() == Some(room_id.as_str())
                    && verification.incoming
                    && matches!(
                        verification.phase,
                        VerificationPhase::Requested | VerificationPhase::Ready
                    ) =>
            {
                verification.phase = VerificationPhase::Cancelled;
                verification.ended_elsewhere = Some(how);
                true
            }
            _ => false,
        });
        if ended
            && let Some(flow) = self.flow.lock().unwrap().as_mut()
            && flow.request.flow_id() == flow_id
        {
            flow.room = None;
        }
        ended
    }

    /// Says that the SDK cancelled the request, unless it ended here already:
    /// another device of the account took it up, and the SDK, which does not
    /// know that, gives up on it later or hears the other user cancel it.
    fn request_cancelled(
        &self,
        flow_id: &str,
        reason: &str,
        code: &CancelCode,
        by_us: bool,
    ) -> bool {
        self.update_flow(flow_id, |v| {
            unless_ended(v, |v| cancelled_with(v, reason, code, by_us))
        })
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
        self.update_flow(request.flow_id(), change)
    }

    /// The same as `update`, by flow ID, unless the UIs were told that the
    /// verification ended: a state of the request read before an end said
    /// here, such as another device of the account taking it up, is shown
    /// only after it, and never takes the end back.
    fn update_unless_ended(&self, flow_id: &str, change: impl FnOnce(&mut Verification)) -> bool {
        self.update_flow(flow_id, |v| unless_ended(v, change))
    }

    /// The same as `update`, by flow ID.
    fn update_flow(&self, flow_id: &str, change: impl FnOnce(&mut Verification)) -> bool {
        self.state.send_if_modified(|state| match state {
            Some(verification) if verification.flow_id == flow_id => {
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
    cancelled_with(
        verification,
        info.reason(),
        info.cancel_code(),
        info.cancelled_by_us(),
    );
}

fn cancelled_with(verification: &mut Verification, reason: &str, code: &CancelCode, by_us: bool) {
    verification.phase = VerificationPhase::Cancelled;
    verification.cancel_reason = Some(reason.to_owned());
    verification.cancelled_here = by_us;
    verification.keys_mismatched = *code == CancelCode::KeyMismatch;
    // The device that asked tells the others that one of them took it up.
    if *code == CancelCode::Accepted && !by_us {
        verification.ended_elsewhere = Some(EndedElsewhere::Answered);
    }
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

    /// Whether the account vouches for a user's identity, read again
    /// whenever the user's identity or the account's own changes, and when a
    /// verification is done: the signature it puts on the identity may come
    /// back from the homeserver after that.
    pub(super) async fn user_verification_stream(
        &self,
        params: UserParams,
        emitter: &Emitter,
    ) -> Result<()> {
        let user_id = self.other_user(&params.user_id)?;
        let own = self.user_id.clone();
        let followed = user_id.clone();
        let identities = self
            .client
            .encryption()
            .user_identities_stream()
            .await
            .map_err(|error| {
                BackendError::internal(format!("following the users' identities: {error}"))
            })?
            .filter(move |update| {
                let touched = |id| update.new.contains_key(id) || update.changed.contains_key(id);
                future::ready(touched(&followed) || touched(&own))
            })
            .map(|_| ());
        let done = stream::unfold(
            self.verifications.state.subscribe(),
            |mut state| async move {
                state.changed().await.ok()?;
                let done = state
                    .borrow_and_update()
                    .as_ref()
                    .is_some_and(|flow| flow.phase == VerificationPhase::Done);
                Some((done, state))
            },
        )
        .filter(|done| future::ready(*done))
        .map(|_| ());
        let mut changes = stream::select(boxed(identities), boxed(done));
        let mut last: Option<UserVerification> = None;
        let show = |last: &mut Option<UserVerification>, value: UserVerification| {
            if last.as_ref() != Some(&value) {
                emitter.snap(&value);
                *last = Some(value);
            }
        };
        loop {
            let known = self.known_user_verification(&user_id).await?;
            let value = if known.verified {
                known
            } else {
                // A verification taken back shows at once, before the
                // homeserver is asked.
                if shows_at_once(last.as_ref(), &known) {
                    show(&mut last, known.clone());
                }
                after_refresh(known, self.fetched_user_verification(&user_id).await)
            };
            show(&mut last, value);
            if changes.next().await.is_none() {
                return Ok(());
            }
        }
    }

    /// Whether the account vouches for a user's identity.
    pub(super) async fn user_verification(&self, params: UserParams) -> Result<UserVerification> {
        let user_id = self.other_user(&params.user_id)?;
        let known = self.known_user_verification(&user_id).await?;
        if known.verified {
            return Ok(known);
        }
        self.fetched_user_verification(&user_id).await
    }

    /// Whether the account vouches for a user's identity, as this device
    /// knows it.
    async fn known_user_verification(&self, user_id: &UserId) -> Result<UserVerification> {
        let known = self
            .client
            .encryption()
            .get_user_identity(user_id)
            .await
            .map_err(|error| {
                BackendError::internal(format!("reading the user's identity: {error}"))
            })?;
        Ok(UserVerification {
            has_identity: known.is_some(),
            verified: known.is_some_and(|identity| identity.is_verified()),
        })
    }

    /// Whether the account vouches for a user's identity, as the homeserver
    /// has it: the signature a verification puts on the identity is read back
    /// from there, and until then the identity looks unverified.
    async fn fetched_user_verification(&self, user_id: &UserId) -> Result<UserVerification> {
        let identity = self
            .client
            .encryption()
            .request_user_identity(user_id)
            .await
            .context("fetching the user's keys")?;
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

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{device_id, event_id, room_id, serde::Raw, user_id};
    use serde_json::json;

    use super::*;

    fn vouches(verified: bool) -> UserVerification {
        UserVerification {
            has_identity: true,
            verified,
        }
    }

    #[test]
    fn a_verification_taken_back_shows_before_the_homeserver_is_asked() {
        assert!(shows_at_once(Some(&vouches(true)), &vouches(false)));
        // Nothing to take back: the homeserver's answer comes first.
        assert!(!shows_at_once(None, &vouches(false)));
        assert!(!shows_at_once(Some(&vouches(false)), &vouches(false)));
        assert!(!shows_at_once(Some(&vouches(true)), &vouches(true)));
    }

    #[test]
    fn a_failed_refresh_leaves_what_the_device_knows() {
        let failed = Err(BackendError::internal("offline"));
        assert_eq!(after_refresh(vouches(false), failed), vouches(false));
        assert_eq!(
            after_refresh(vouches(false), Ok(vouches(true))),
            vouches(true)
        );
        let gone = UserVerification {
            has_identity: false,
            verified: false,
        };
        assert_eq!(after_refresh(vouches(false), Ok(gone.clone())), gone);
    }

    fn event(value: serde_json::Value) -> AnySyncMessageLikeEvent {
        Raw::new(&value)
            .unwrap()
            .cast_unchecked()
            .deserialize()
            .unwrap()
    }

    fn related(kind: &str, content: serde_json::Value) -> AnySyncMessageLikeEvent {
        event(json!({
            "type": kind,
            "event_id": "$later",
            "sender": "@bob:example.org",
            "origin_server_ts": 1,
            "content": content,
        }))
    }

    #[test]
    fn a_key_is_remembered_once_until_its_time() {
        let mut remembered = Remembered::new();
        let later = now() + 60_000;
        assert!(remembered.insert("a", later));
        assert!(!remembered.insert("a", later));
        assert_eq!(remembered.current(), vec!["a"]);
        remembered.remove(&"a");
        assert!(remembered.insert("a", later));
    }

    #[test]
    fn a_key_past_its_time_is_forgotten() {
        let mut remembered = Remembered::new();
        assert!(remembered.insert("old", now() - 1));
        assert!(remembered.current().is_empty());
        assert!(remembered.insert("old", now() + 60_000));
    }

    #[test]
    fn the_oldest_key_goes_first_when_full() {
        let mut remembered = Remembered::new();
        let start = now() + 60_000;
        for index in 0..REMEMBERED as u64 {
            assert!(remembered.insert(index, start + index));
        }
        assert!(remembered.insert(u64::MAX, start + REMEMBERED as u64));
        let mut keys = remembered.current();
        keys.sort_unstable();
        assert_eq!(keys.len(), REMEMBERED);
        assert_eq!(keys[0], 1);
        assert_eq!(keys.last(), Some(&u64::MAX));
    }

    #[test]
    fn a_change_of_method_never_takes_an_end_back() {
        let ended = |phase| Verification {
            flow_id: "flow".to_owned(),
            incoming: true,
            other_user_id: "@someone:example.org".to_owned(),
            room_id: None,
            other_device_id: None,
            other_device_name: None,
            phase,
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
        };
        let ready = |v: &mut Verification| {
            v.phase = VerificationPhase::Ready;
            v.can_scan = true;
        };
        for phase in [
            VerificationPhase::Cancelled,
            VerificationPhase::Done,
            VerificationPhase::DeviceOnly,
        ] {
            let mut v = ended(phase);
            unless_ended(&mut v, ready);
            assert_eq!(v, ended(phase), "{phase:?} stays");
        }
        let mut v = ended(VerificationPhase::Requested);
        unless_ended(&mut v, ready);
        assert_eq!(v.phase, VerificationPhase::Ready);
    }

    /// Bob's request A is shown, then his request B replaces it. A's late
    /// announcement shows nothing, and neither does one of an older request
    /// never shown; a newer one is shown.
    #[test]
    fn a_late_announcement_never_brings_an_older_request_back() {
        let bob = matrix_sdk::ruma::user_id!("@bob:example.org");
        let key = |flow: &str| (bob.to_owned(), flow.to_owned());
        let mut shown = Shown(Remembered::new());
        let now = now();
        let (a, b) = (now - 20_000, now - 10_000);

        assert!(shown.admit(key("A"), Some(a), false, None), "A is shown");
        assert!(
            shown.admit(key("B"), Some(b), false, Some(a)),
            "B replaces A"
        );
        assert!(
            !shown.admit(key("A"), Some(a), true, Some(b)),
            "A's announcement does not bring it back"
        );
        assert!(
            !shown.admit(key("A"), Some(a), false, Some(b)),
            "nor does A coming again any other way"
        );
        assert!(
            !shown.admit(key("B"), Some(b), true, Some(b)),
            "B's own announcement asks nothing more"
        );
        assert!(
            !shown.admit(key("C"), Some(now - 15_000), true, Some(b)),
            "an older request never shown is not shown over B"
        );
        assert!(
            shown.admit(key("D"), Some(now), true, Some(b)),
            "a newer one is"
        );
        // Another user's request with the same flow ID is another request.
        let carol = matrix_sdk::ruma::user_id!("@carol:example.org");
        assert!(shown.admit(
            (carol.to_owned(), "A".to_owned()),
            Some(now),
            false,
            Some(now)
        ));
    }

    #[test]
    fn what_a_verification_verified_is_said_of_the_other_user_alone() {
        let bob = matrix_sdk::ruma::user_id!("@bob:example.org");
        let alice = matrix_sdk::ruma::user_id!("@alice:example.org");
        // A comparison of emoji: the device and the identity.
        assert_eq!(
            Verified::of(
                bob,
                [bob].into_iter(),
                [(bob, Some("bob-key".to_owned()))].into_iter()
            ),
            Verified {
                device: true,
                identity: Some("bob-key".to_owned())
            }
        );
        // A QR code between users: the identity alone.
        assert_eq!(
            Verified::of(
                bob,
                std::iter::empty(),
                [(bob, Some("bob-key".to_owned()))].into_iter()
            ),
            Verified {
                device: false,
                identity: Some("bob-key".to_owned())
            }
        );
        // What was verified of someone else is not theirs.
        assert_eq!(
            Verified::of(
                bob,
                [alice].into_iter(),
                [(alice, Some("alice-key".to_owned()))].into_iter()
            ),
            Verified {
                device: false,
                identity: None
            }
        );
    }

    #[test]
    fn a_cancel_or_done_ends_only_its_request() {
        let request = event_id!("$request");
        let relates = json!({ "rel_type": "m.reference", "event_id": "$request" });
        let cancel = related(
            "m.key.verification.cancel",
            json!({ "code": "m.user", "reason": "no", "m.relates_to": relates }),
        );
        let done = related(
            "m.key.verification.done",
            json!({ "m.relates_to": relates }),
        );
        assert!(ends(&cancel, request));
        assert!(ends(&done, request));
        assert!(!ends(&cancel, event_id!("$other")));
        let ready = related(
            "m.key.verification.ready",
            json!({
                "from_device": "BOBDEVICE",
                "methods": ["m.sas.v1"],
                "m.relates_to": relates,
            }),
        );
        assert!(!ends(&ready, request));
    }

    /// A request in a room's history is settled by a later cancel or done
    /// from either side, and by an answer from the account itself, which the
    /// SDK does not take: one of its other devices took it up. A cancel or
    /// done from a third member settles nothing.
    #[test]
    fn a_plaintext_end_in_the_account_s_name_settles_nothing_in_history() {
        let relates = json!({ "rel_type": "m.reference", "event_id": "$request" });
        let ready = related(
            "m.key.verification.ready",
            json!({ "from_device": "OTHERDEVICE", "methods": ["m.sas.v1"], "m.relates_to": relates }),
        );
        let cancel = related(
            "m.key.verification.cancel",
            json!({ "code": "m.user", "reason": "made up", "m.relates_to": relates }),
        );
        let done = related(
            "m.key.verification.done",
            json!({ "m.relates_to": relates }),
        );
        // What the homeserver says the account sent, and this device cannot
        // tie to a device of the account, leaves the request to be asked.
        let made_up = settled_by([
            (&ready, SentBy::NotTold),
            (&cancel, SentBy::NotTold),
            (&done, SentBy::NotTold),
        ]);
        assert_eq!(made_up, Settled::default());
        // The user who asked ends it, as the SDK takes it.
        assert!(settled_by([(&cancel, SentBy::Requester)]).settled);
        // Another device of the account answered, then ended it: the latest
        // is what is said.
        let other = || OwnedDeviceId::from("OTHERDEVICE");
        assert_eq!(
            settled_by([
                (&ready, SentBy::OtherOwnDevice(other())),
                (&cancel, SentBy::NotTold),
                (&done, SentBy::OtherOwnDevice(other())),
            ]),
            Settled {
                settled: true,
                answered_here: false,
                elsewhere: Some((EndedElsewhere::Verified, other())),
            }
        );
        // This device answered first: another device's answer after it is
        // the spare.
        assert_eq!(
            settled_by([
                (&ready, SentBy::ThisDevice),
                (&ready, SentBy::OtherOwnDevice(other())),
            ]),
            Settled {
                settled: true,
                answered_here: true,
                elsewhere: Some((EndedElsewhere::Answered, other())),
            }
        );
        assert!(
            !settled_by([
                (&ready, SentBy::OtherOwnDevice(other())),
                (&ready, SentBy::ThisDevice),
            ])
            .answered_here
        );
    }

    #[test]
    fn a_request_answered_by_the_account_is_settled() {
        let request = event_id!("$request");
        let alice = matrix_sdk::ruma::user_id!("@alice:example.org");
        let bob = matrix_sdk::ruma::user_id!("@bob:example.org");
        let relates = json!({ "rel_type": "m.reference", "event_id": "$request" });
        let from = |sender: &str, kind: &str, content: serde_json::Value| {
            event(json!({
                "type": kind,
                "event_id": "$later",
                "sender": sender,
                "origin_server_ts": 1,
                "content": content,
            }))
        };
        let ready = json!({
            "from_device": "OTHERDEVICE",
            "methods": ["m.sas.v1"],
            "m.relates_to": relates,
        });
        let start = json!({
            "from_device": "OTHERDEVICE",
            "method": "m.sas.v1",
            "key_agreement_protocols": ["curve25519-hkdf-sha256"],
            "hashes": ["sha256"],
            "message_authentication_codes": ["hkdf-hmac-sha256.v2"],
            "short_authentication_string": ["emoji"],
            "m.relates_to": relates,
        });
        let alice_ready = from(
            "@alice:example.org",
            "m.key.verification.ready",
            ready.clone(),
        );
        assert!(settles(&alice_ready, request, bob, alice));
        assert!(!settles(&alice_ready, event_id!("$other"), bob, alice));
        let alice_start = from(
            "@alice:example.org",
            "m.key.verification.start",
            start.clone(),
        );
        assert!(settles(&alice_start, request, bob, alice));
        let alice_done = from(
            "@alice:example.org",
            "m.key.verification.done",
            json!({ "m.relates_to": relates }),
        );
        assert!(settles(&alice_done, request, bob, alice));
        // The user who asked moves the request on: still to be answered here.
        assert!(!settles(
            &from("@bob:example.org", "m.key.verification.ready", ready),
            request,
            bob,
            alice
        ));
        assert!(!settles(
            &from("@bob:example.org", "m.key.verification.start", start),
            request,
            bob,
            alice
        ));
        let bob_cancel = from(
            "@bob:example.org",
            "m.key.verification.cancel",
            json!({ "code": "m.user", "reason": "no", "m.relates_to": relates }),
        );
        assert!(settles(&bob_cancel, request, bob, alice));
        // A third member's cancel or done, such as one who has left since,
        // settles nothing.
        assert!(!settles(
            &from(
                "@carol:example.org",
                "m.key.verification.cancel",
                json!({ "code": "m.user", "reason": "no", "m.relates_to": relates }),
            ),
            request,
            bob,
            alice
        ));
        assert!(!settles(
            &from(
                "@carol:example.org",
                "m.key.verification.done",
                json!({ "m.relates_to": relates }),
            ),
            request,
            bob,
            alice
        ));
    }

    /// A request shown here unanswered ends, saying so, once another device
    /// of the account takes it up or ends it, and a later cancel from the SDK
    /// does not change that end; one this device answered, or asked, is left
    /// alone.
    #[test]
    fn a_request_taken_up_on_another_device_ends_here() {
        let shown = |flow_id: &str, incoming: bool, phase: VerificationPhase| Verification {
            flow_id: flow_id.to_owned(),
            incoming,
            other_user_id: "@bob:example.org".to_owned(),
            room_id: Some("!dm:example.org".to_owned()),
            other_device_id: None,
            other_device_name: None,
            phase,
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
        };
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);

        verifications.state.send_replace(Some(shown(
            "$request",
            true,
            VerificationPhase::Requested,
        )));
        let dm = room_id!("!dm:example.org");
        assert!(!verifications.taken_elsewhere(dm, "$other", EndedElsewhere::Answered));
        // The same event ID in another room is another request.
        assert!(!verifications.taken_elsewhere(
            room_id!("!other:example.org"),
            "$request",
            EndedElsewhere::Answered
        ));
        assert!(verifications.taken_elsewhere(dm, "$request", EndedElsewhere::Answered));
        let ended = verifications.state.borrow().clone().unwrap();
        assert_eq!(ended.phase, VerificationPhase::Cancelled);
        assert_eq!(ended.ended_elsewhere, Some(EndedElsewhere::Answered));
        assert!(!ended.cancelled_here, "the dialog says what happened");
        assert!(!verifications.taken_elsewhere(dm, "$request", EndedElsewhere::Canceled));
        assert_eq!(verifications.state.borrow().clone(), Some(ended.clone()));

        // The SDK does not know that another device took the request up: it
        // gives up on it later, or hears the other user cancel it. The end
        // said here stays.
        assert!(!verifications.request_cancelled(
            "$request",
            "timed out",
            &CancelCode::Timeout,
            true
        ));
        assert!(!verifications.request_cancelled("$request", "no", &CancelCode::User, false));
        assert_eq!(verifications.state.borrow().clone(), Some(ended));

        // Without it, a cancel the SDK reports is said.
        verifications.state.send_replace(Some(shown(
            "$request",
            true,
            VerificationPhase::Requested,
        )));
        assert!(verifications.request_cancelled("$request", "no", &CancelCode::User, false));
        let cancelled = verifications.state.borrow().clone().unwrap();
        assert_eq!(cancelled.phase, VerificationPhase::Cancelled);
        assert_eq!(cancelled.cancel_reason.as_deref(), Some("no"));
        assert_eq!(cancelled.ended_elsewhere, None);

        // A request another device of the account took up, told from device
        // to device by the device that asked.
        verifications.state.send_replace(Some(shown(
            "$request",
            true,
            VerificationPhase::Requested,
        )));
        assert!(verifications.request_cancelled(
            "$request",
            "accepted elsewhere",
            &CancelCode::Accepted,
            false
        ));
        assert_eq!(
            verifications
                .state
                .borrow()
                .as_ref()
                .unwrap()
                .ended_elsewhere,
            Some(EndedElsewhere::Answered)
        );

        for (incoming, phase) in [
            (true, VerificationPhase::Compare),
            (false, VerificationPhase::Requested),
        ] {
            let before = shown("$request", incoming, phase);
            verifications.state.send_replace(Some(before.clone()));
            assert!(!verifications.taken_elsewhere(dm, "$request", EndedElsewhere::Answered));
            assert_eq!(verifications.state.borrow().clone(), Some(before));
        }

        // Accepted here, while another device's answer came first: it ends
        // here, saying so.
        verifications
            .state
            .send_replace(Some(shown("$request", true, VerificationPhase::Ready)));
        assert!(verifications.taken_elsewhere(dm, "$request", EndedElsewhere::Canceled));
        let ended = verifications.state.borrow().clone().unwrap();
        assert_eq!(ended.phase, VerificationPhase::Cancelled);
        assert_eq!(ended.ended_elsewhere, Some(EndedElsewhere::Canceled));
    }

    /// An SDK request that records whether it ended as answered elsewhere.
    #[derive(Default)]
    struct Recorded(std::sync::atomic::AtomicBool);

    impl EndsElsewhere for Recorded {
        fn answered_elsewhere(&self, _: &DeviceId) -> bool {
            !self.0.swap(true, std::sync::atomic::Ordering::SeqCst)
        }

        fn is_open(&self) -> bool {
            !self.0.load(std::sync::atomic::Ordering::SeqCst)
        }
    }

    /// A request from Bob in `TakenIn`, until `until`.
    fn taken(request: Arc<Recorded>, until: u64) -> Taken {
        Taken {
            request,
            requester: user_id!("@bob:example.org").to_owned(),
            until,
        }
    }

    /// A request the SDK took in that is not shown here, as the user was busy
    /// with another verification, ends when another device of the account
    /// answers it, and only that one: the next request from the same user
    /// does not cancel it into the room.
    #[test]
    fn a_request_not_shown_ends_when_another_device_answers_it() {
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);
        let dm = room_id!("!dm:example.org");
        let set_aside = Arc::new(Recorded::default());
        let other = Arc::new(Recorded::default());
        let until = now() + REQUEST_LIFETIME;
        {
            let mut taken_in = verifications.taken_in.lock().unwrap();
            taken_in.insert(
                (dm.to_owned(), event_id!("$busy").to_owned()),
                taken(set_aside.clone(), until),
            );
            taken_in.insert(
                (dm.to_owned(), event_id!("$other").to_owned()),
                taken(other.clone(), until),
            );
        }

        // The user is busy with another verification: nothing is shown.
        verifications.ended_on_another_device(
            dm,
            event_id!("$busy"),
            EndedElsewhere::Answered,
            device_id!("OTHERDEVICE"),
        );
        assert!(set_aside.0.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!other.0.load(std::sync::atomic::Ordering::SeqCst));
        assert!(verifications.state.borrow().is_none());
    }

    /// Another device of the account took the request up, which the UIs were
    /// told. A state of the request read before that, shown after it, does
    /// not take the end back.
    #[test]
    fn a_state_read_before_an_end_said_here_never_takes_it_back() {
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);
        verifications.state.send_replace(Some(Verification {
            flow_id: "$request".to_owned(),
            incoming: true,
            other_user_id: "@bob:example.org".to_owned(),
            room_id: Some("!dm:example.org".to_owned()),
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
            device_only: None,
            device_verified: false,
            ended_elsewhere: None,
        }));
        let dm = room_id!("!dm:example.org");
        assert!(verifications.taken_elsewhere(dm, "$request", EndedElsewhere::Answered));
        let ended = verifications.state.borrow().clone();

        // The request's ready state, read before the end, comes after it.
        assert!(!verifications.update_unless_ended("$request", |v| {
            v.phase = VerificationPhase::Ready;
            v.can_scan = true;
        }));
        assert_eq!(verifications.state.borrow().clone(), ended);
    }

    /// Another device's answer after this device's own is the spare one: the
    /// request accepted here goes on. One before it ends the request here.
    #[test]
    fn an_answer_from_another_device_after_ours_changes_nothing() {
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);
        let dm = room_id!("!dm:example.org");
        verifications.answered_here_first(dm, event_id!("$ours_first"));
        verifications.ended_on_another_device(
            dm,
            event_id!("$ours_first"),
            EndedElsewhere::Answered,
            "OTHER".into(),
        );
        assert!(!verifications.ended_on_another_device_before(dm, "$ours_first"));

        verifications.ended_on_another_device(
            dm,
            event_id!("$theirs_first"),
            EndedElsewhere::Answered,
            "OTHER".into(),
        );
        verifications.answered_here_first(dm, event_id!("$theirs_first"));
        assert!(verifications.ended_on_another_device_before(dm, "$theirs_first"));
        verifications.ended_on_another_device(
            dm,
            event_id!("$theirs_first"),
            EndedElsewhere::Verified,
            "OTHER".into(),
        );
        assert!(verifications.ended_on_another_device_before(dm, "$theirs_first"));
    }

    /// The answers to the requests the SDK took in that can still be answered
    /// here are read again, shown or not, with the user who asked each; one
    /// that ended, or can no longer be answered, is not.
    #[test]
    fn the_answers_to_the_open_requests_taken_in_are_read_again() {
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);
        let dm = room_id!("!dm:example.org");
        let open = Arc::new(Recorded::default());
        let ended = Arc::new(Recorded::default());
        let old = Arc::new(Recorded::default());
        ended.answered_elsewhere(device_id!("OTHERDEVICE"));
        {
            let mut taken_in = verifications.taken_in.lock().unwrap();
            let until = now() + REQUEST_LIFETIME;
            taken_in.insert(
                (dm.to_owned(), event_id!("$open").to_owned()),
                taken(open, until),
            );
            taken_in.insert(
                (dm.to_owned(), event_id!("$ended").to_owned()),
                taken(ended, until),
            );
            taken_in.insert(
                (dm.to_owned(), event_id!("$old").to_owned()),
                taken(old, now() - 1),
            );
        }
        assert_eq!(
            verifications.taken_in.lock().unwrap().open(),
            vec![(
                dm.to_owned(),
                event_id!("$open").to_owned(),
                user_id!("@bob:example.org").to_owned()
            )]
        );
    }

    /// Another device of the account answered a request the SDK took in, and
    /// this device reads the answer only once its room key arrives, when the
    /// room's latest events are long past it. The answer is read from the
    /// homeserver's relations of the request event, and the request ends here
    /// as one that device took up.
    #[tokio::test]
    async fn an_answer_read_late_ends_the_request_wherever_it_is() {
        use matrix_sdk::{
            ruma::events::AnyTimelineEvent,
            test_utils::mocks::{MatrixMockServer, RoomRelationsResponseTemplate},
        };

        let server = MatrixMockServer::new().await;
        let own = user_id!("@alice:example.org");
        let client = server
            .client_builder()
            // The token the mocks expect.
            .logged_in_with_token(
                "1234".to_owned(),
                own.to_owned(),
                device_id!("THISDEVICE").to_owned(),
            )
            .build()
            .await;
        let dm = room_id!("!dm:example.org");
        server.sync_joined_room(&client, dm).await;
        server.mock_room_state_encryption().plain().mount().await;
        let answer: Raw<AnyTimelineEvent> = serde_json::from_value(json!({
            "type": "m.key.verification.ready",
            "event_id": "$ready",
            "room_id": dm,
            "sender": own,
            "origin_server_ts": 1,
            "content": {
                "from_device": "OTHERDEVICE",
                "methods": ["m.sas.v1"],
                "m.relates_to": { "rel_type": "m.reference", "event_id": "$request" },
            },
        }))
        .unwrap();
        server
            .mock_room_relations()
            .match_target_event(event_id!("$request").to_owned())
            .match_subrequest(IncludeRelations::RelationsOfType(RelationType::Reference))
            .ok(RoomRelationsResponseTemplate::default().events(vec![answer]))
            .mount()
            .await;

        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);
        let request = Arc::new(Recorded::default());
        verifications.taken_in.lock().unwrap().insert(
            (dm.to_owned(), event_id!("$request").to_owned()),
            taken(request.clone(), now() + REQUEST_LIFETIME),
        );

        // A room key of the room arrives.
        verifications.look_again(&client, |room_id| room_id == dm);
        let until = std::time::Instant::now() + Duration::from_secs(10);
        while !request.0.load(std::sync::atomic::Ordering::SeqCst) {
            assert!(
                std::time::Instant::now() < until,
                "the request should end as answered on another device"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(verifications.ended_on_another_device_before(dm, "$request"));
    }

    /// A request another device of the account took up or ended before this
    /// device could show it is remembered by room and event ID, so that it
    /// asks nothing once the SDK hands it over.
    #[test]
    fn a_request_ended_on_another_device_before_it_shows_asks_nothing() {
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);
        let dm = room_id!("!dm:example.org");
        assert!(!verifications.ended_on_another_device_before(dm, "$request"));
        verifications.ended_on_another_device(
            dm,
            event_id!("$request"),
            EndedElsewhere::Canceled,
            "OTHER".into(),
        );
        assert!(verifications.ended_on_another_device_before(dm, "$request"));
        assert!(!verifications.ended_on_another_device_before(dm, "$other"));
        assert!(
            !verifications
                .ended_on_another_device_before(room_id!("!other:example.org"), "$request")
        );
        assert!(!verifications.ended_on_another_device_before(dm, "not an event ID"));
    }

    #[test]
    fn what_an_end_from_another_device_says() {
        let ready: AnySyncMessageLikeEvent = serde_json::from_value(json!({
            "type": "m.key.verification.ready",
            "event_id": "$ready",
            "sender": "@alice:example.org",
            "origin_server_ts": 2,
            "content": {
                "from_device": "OTHER",
                "methods": ["m.sas.v1"],
                "m.relates_to": { "rel_type": "m.reference", "event_id": "$request" },
            },
        }))
        .unwrap();
        let done: AnySyncMessageLikeEvent = serde_json::from_value(json!({
            "type": "m.key.verification.done",
            "event_id": "$done",
            "sender": "@alice:example.org",
            "origin_server_ts": 3,
            "content": {
                "m.relates_to": { "rel_type": "m.reference", "event_id": "$request" },
            },
        }))
        .unwrap();
        assert_eq!(
            ended_how(&ready),
            Some((EndedElsewhere::Answered, Some(<&DeviceId>::from("OTHER"))))
        );
        assert_eq!(ended_how(&done), Some((EndedElsewhere::Verified, None)));
    }

    #[test]
    fn a_request_expires_ten_minutes_after_it_was_sent() {
        let sent = MilliSecondsSinceUnixEpoch(1_000u32.into());
        assert_eq!(expiry(sent), 1_000 + 10 * 60 * 1000);
    }
}
