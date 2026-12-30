//! Verifying this device with another device of the account, or the account
//! with another user.
//!
//! One side asks, the other accepts, and then either both show the same
//! seven emoji and the user says on both that they match, or one side scans
//! the QR code the other shows and the user says on the shown side that the
//! scan worked. The account's own devices ask each other from device to
//! device; another user is asked in a direct chat, and may ask either way.
//!
//! Whether another device of the account answered, canceled or finished a
//! request from another user first is decided by the SDK, in the room's
//! order, as it takes the room's events in; the dialog says "answered on
//! another device" only once the SDK ended the request so. The events come
//! from sync, from the history looked back through when a room is joined,
//! and from the answers read once a request is followed: the homeserver's
//! relations of the request's event, at most `ANSWERS_PAGES` pages of
//! `ANSWERS_PAGE`. An answer beyond those, or one the homeserver does not
//! list, is not read; the request then ends when the user who asked ends it
//! or it times out. Two devices that answer at the same moment can both go
//! on with it, see the SDK's `verification::requests`.

mod pending;
mod wake;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    pin::pin,
    sync::{Arc, Mutex, OnceLock, Weak},
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode,
    rooms::UserParams,
    timeline::Focus,
    verification::{
        AcceptVerificationParams, CancelVerificationParams, DeviceOnly, EndedElsewhere, QrCode,
        QrScanned, RequestDeviceVerificationParams, RequestUserVerificationParams,
        RequestVerificationParams, ScanVerificationParams, UserVerification, Verification,
        VerificationEmoji, VerificationParams, VerificationPhase,
    },
};
use futures_util::{Stream, StreamExt, future, stream};
use matrix_sdk::{
    Client, Room,
    deserialized_responses::{EncryptionInfo, TimelineEvent},
    encryption::verification::{
        CancelInfo, ElsewhereAction, EndedElsewhere as SdkEndedElsewhere, QrVerification,
        QrVerificationData, QrVerificationState, SasState, SasVerification, ScanError,
        VerificationRequest, VerificationRequestState,
    },
    executor::{JoinHandle, spawn},
    room::{IncludeRelations, MessagesOptions, RelationsOptions},
    ruma::{
        EventId, MilliSecondsSinceUnixEpoch, OwnedDeviceId, OwnedEventId, OwnedRoomId, OwnedUserId,
        RoomId, UserId,
        api::Direction,
        events::{
            AnySyncMessageLikeEvent, AnySyncTimelineEvent, SyncMessageLikeEvent,
            key::verification::{
                VerificationMethod,
                cancel::{CancelCode, ToDeviceKeyVerificationCancelEvent},
                request::ToDeviceKeyVerificationRequestEvent,
            },
            relation::RelationType,
            room::{
                member::{MembershipChange, OriginalSyncRoomMemberEvent},
                message::{MessageType, OriginalSyncRoomMessageEvent},
            },
        },
        time::Instant,
    },
    sleep::sleep,
};
use tokio::sync::watch;

use super::{Active, walks::asked_again};
use crate::{
    conn::Emitter,
    error::{Context, RESENDS, Result, by_homeserver, from_sdk, passes, resend_pause},
    util::boxed,
};

/// Names the device on the other side. The SDK's device type is not
/// exported under a name, so this takes what is read from it.
macro_rules! other_device {
    ($verification:expr, $device:expr) => {{
        let device = $device;
        $verification.other_device_id = Some(device.device_id().to_string());
        $verification.other_device_name = device.display_name().map(str::to_owned);
        $verification.other_device_key = device.ed25519_key().map(|key| key.to_base64());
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

/// How long at least until the answers to a request that could not be read
/// are asked for again, doubled each time.
#[cfg(not(test))]
const ANSWERS_AGAIN: Duration = Duration::from_secs(30);
#[cfg(test)]
const ANSWERS_AGAIN: Duration = Duration::from_millis(20);
/// How long at least until what could not be sent in a verification is sent
/// again without the user, see `insist_pauses`.
#[cfg(not(test))]
const INSIST: Duration = Duration::from_secs(1);
#[cfg(test)]
const INSIST: Duration = Duration::from_millis(20);
/// How long the homeserver refuses a message before its verification is
/// canceled. In a room a refusal can be over a moment later, as when the
/// account was only just allowed to write there.
#[cfg(not(test))]
const REFUSED_FOR: Duration = Duration::from_secs(10);
#[cfg(test)]
const REFUSED_FOR: Duration = Duration::from_secs(1);
/// The code of that cancel.
const NOT_TAKEN: &str = "chat.dirac.not_taken";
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
/// The most flow IDs kept, see `FlowIds`.
const FLOW_IDS: usize = 1024;
/// How long the end of a verification stays before a request that waited for
/// it is shown, see `Verifications::follow_later`.
#[cfg(not(test))]
const END_SHOWN: Duration = Duration::from_secs(5);
#[cfg(test)]
const END_SHOWN: Duration = Duration::from_millis(20);

fn now() -> u64 {
    MilliSecondsSinceUnixEpoch::now().get().into()
}

/// When a request sent at `sent` can no longer be answered.
fn expiry(sent: MilliSecondsSinceUnixEpoch) -> u64 {
    u64::from(sent.get()) + REQUEST_LIFETIME
}

/// How far ahead of this device another homeserver's clock may be: the
/// specification has a request stamped further in the future ignored.
const CLOCK_AHEAD: u64 = 5 * 60 * 1000;

/// Whether a request sent before a join stamped `joined` may still be
/// answered `at`: one sent before it can no longer be once the join is older
/// than a request lives, give or take another homeserver's clock. The first
/// sync of a new device brings many old joins, and looking behind each one
/// held back the room list and the first message.
fn may_follow_open_request(joined: MilliSecondsSinceUnixEpoch, at: u64) -> bool {
    expiry(joined) + CLOCK_AHEAD > at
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

/// Whether a request goes through a room the account is in.
fn in_joined_room(client: &Client, request: &VerificationRequest) -> bool {
    let room = request.room_id().and_then(|id| client.get_room(id));
    room.is_some_and(|room| room.state() == matrix_sdk::RoomState::Joined)
}

/// Whether two requests are the same verification: the same flow ID, from
/// the same user, through the same room or none. A flow ID alone is chosen by
/// whoever asked.
fn same_flow(a: &VerificationRequest, b: &VerificationRequest) -> bool {
    a.flow_id() == b.flow_id()
        && a.other_user_id() == b.other_user_id()
        && a.room_id() == b.room_id()
}

/// A verification as `same_flow` tells it apart.
type FlowKey = (String, OwnedUserId, Option<OwnedRoomId>);

fn flow_key(request: &VerificationRequest) -> FlowKey {
    (
        request.flow_id().to_owned(),
        request.other_user_id().to_owned(),
        request.room_id().map(ToOwned::to_owned),
    )
}

/// The verifications followed in this session: a flow ID names one of them
/// only, for as long as the session lasts, so that the commands and the UIs,
/// which name a verification by its flow ID, never act on another one that
/// took the same ID, from another user or through another room. The other
/// one is not followed: a flow ID is chosen at random, or is the event ID of
/// the request, so only someone who copies one takes it.
///
/// At most `FLOW_IDS` are kept, and the oldest go first: the one shown is
/// among the latest.
#[derive(Default)]
struct FlowIds {
    of: HashMap<String, FlowKey>,
    /// In the order they came.
    order: VecDeque<String>,
}

impl FlowIds {
    /// Takes the flow ID of `key` for it, unless another verification has
    /// it. Says whether it is the key's.
    fn claim(&mut self, key: FlowKey) -> bool {
        if let Some(known) = self.of.get(&key.0) {
            return *known == key;
        }
        if self.order.len() >= FLOW_IDS
            && let Some(oldest) = self.order.pop_front()
        {
            self.of.remove(&oldest);
        }
        self.order.push_back(key.0.clone());
        self.of.insert(key.0.clone(), key);
        true
    }
}

/// Whether a request of this device ended as it was made, because the other
/// side's in place, which crossed it, is the one that goes on.
fn overtaken(request: &VerificationRequest, in_place: Option<&Flow>) -> bool {
    request.is_cancelled()
        && in_place.is_some_and(|flow| {
            !flow.over() && flow.request.other_user_id() == request.other_user_id()
        })
}

/// When a request was sent, in milliseconds since the epoch, if its event
/// says.
fn sent_at(request: &VerificationRequest) -> Option<u64> {
    request.sent_at().map(|at| at.get().into())
}

/// A room event as the SDK takes it, with how it was encrypted, if it was.
fn message_like(
    event: &TimelineEvent,
) -> Option<(AnySyncMessageLikeEvent, Option<Arc<EncryptionInfo>>)> {
    match event.raw().deserialize() {
        Ok(AnySyncTimelineEvent::MessageLike(raw)) => Some((raw, event.encryption_info().cloned())),
        _ => None,
    }
}

/// The answers to the request with the given event ID in the room, from the
/// homeserver's relations of its event, wherever in the room's history they
/// are, oldest first, in `ANSWERS_PAGES` pages at most. A page that cannot be
/// read ends the reading; the pages read before it are kept, with its error.
async fn answers(
    room: &Room,
    request: &EventId,
) -> (
    Vec<(AnySyncMessageLikeEvent, Option<Arc<EncryptionInfo>>)>,
    Option<matrix_sdk::Error>,
) {
    let mut options = RelationsOptions {
        dir: Direction::Forward,
        limit: Some(ANSWERS_PAGE.into()),
        include_relations: IncludeRelations::RelationsOfType(RelationType::Reference),
        ..Default::default()
    };
    let mut answers = Vec::new();
    for _ in 0..ANSWERS_PAGES {
        let relations =
            match asked_again(|| room.relations(request.to_owned(), options.clone())).await {
                Ok(relations) => relations,
                Err(error) => {
                    tracing::debug!(%error, "could not read all the answers to a request");
                    return (answers, Some(error));
                }
            };
        answers.extend(relations.chunk.iter().filter_map(message_like));
        let Some(next) = relations.next_batch_token else {
            break;
        };
        options.from = Some(next);
    }
    (answers, None)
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
    /// Which flow installed in this session it is, counting from one: a
    /// command that waited on the network checks that the flow it acted for
    /// is still the one under way.
    installed: u64,
    request: VerificationRequest,
    sas: Option<SasVerification>,
    /// Held while this device's own start of a comparison is on its way: the
    /// other side's is accepted only after it, see `follow_sas`.
    starting: Arc<tokio::sync::Mutex<()>>,
    /// Held while something that could not be sent is sent again, see
    /// `Verifications::insist`.
    insisting: Arc<tokio::sync::Mutex<()>>,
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

    /// Whether it is one between the account's own devices that goes on: it
    /// is not over, nor went through.
    fn between_own_devices(&self) -> bool {
        self.request.is_self_verification() && !self.over() && !self.vouching
    }

    fn handles(&self) -> Handles {
        Handles {
            request: self.request.clone(),
            sas: self.sas.clone(),
            starting: self.starting.clone(),
            insisting: self.insisting.clone(),
            qr: self.qr.as_ref().map(|(_, qr)| qr.clone()),
        }
    }
}

/// The account's verification with another of its devices: what the UIs are
/// told about it, and the handles the commands act on.
pub(crate) struct Verifications {
    state: watch::Sender<Option<Verification>>,
    flow: Mutex<Option<Flow>>,
    /// How many flows were installed in `flow` so far, see `Flow::installed`.
    installs: std::sync::atomic::AtomicU64,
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
    /// See `FlowIds`.
    flow_ids: Mutex<FlowIds>,
    /// Another user's request that waits until the verification between the
    /// account's own devices is over, see `follow_later`: the latest one.
    waiting: Mutex<Option<VerificationRequest>>,
    /// The in-room requests from other users whose answers were read when
    /// they were taken in, by room and event ID, for as long as they could be
    /// answered, see `read_answers_once`.
    answers_read: Mutex<Remembered<(OwnedRoomId, OwnedEventId)>>,
    /// The request the user has not answered yet, as it is kept on the
    /// device, see `pending`.
    pending: Mutex<Option<pending::Pending>>,
}

impl Verifications {
    pub fn new(done: tokio::sync::broadcast::Sender<()>) -> Arc<Self> {
        Arc::new(Self {
            state: watch::channel(None).0,
            flow: Mutex::new(None),
            installs: Default::default(),
            done,
            active: OnceLock::new(),
            joins_looked_at: Mutex::new(Remembered::new()),
            requests_handed: Mutex::new(Remembered::new()),
            look_again: Mutex::new(Remembered::new()),
            shown: Mutex::new(Shown(Remembered::new())),
            flow_ids: Mutex::new(FlowIds::default()),
            waiting: Mutex::new(None),
            answers_read: Mutex::new(Remembered::new()),
            pending: Mutex::new(None),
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
        let this = self.clone();
        let client = active.client.clone();
        active.keep(spawn(async move { this.resume_request(&client).await }));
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
            let client = client.clone();
            self.keep(spawn(async move {
                sleep(ANNOUNCED_SETTLE).await;
                if !request.we_started() && this.is_asked_here(&client, &request).await {
                    this.follow_announced_request(request);
                }
            }));
        }
    }

    /// Whether a request of another device is asked here. The account's own
    /// devices ask from device to device; another user asks in a direct chat,
    /// as Dirac, Element and Element X do, which the account is in still, and
    /// is not ignored. One that is not asked is forgotten, and nobody is told.
    async fn is_asked_here(&self, client: &Client, request: &VerificationRequest) -> bool {
        let user = request.other_user_id();
        let ignored = !request.is_self_verification() && client.is_user_ignored(user).await;
        // Looked at last: the account can leave the room meanwhile.
        let asked = request.is_self_verification() || !ignored && in_joined_room(client, request);
        if !asked {
            client
                .encryption()
                .forget_verification_request(request)
                .await;
        }
        asked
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
            self.look_again(client, rooms);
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
                self.look_again(client, None);
                // The device whose request ran out may be known, verified or
                // gone now.
                self.tell_expired(client).await;
            }
        }
    }

    /// Looks through the rooms in `look_again` again, of those in `rooms`, or
    /// all of them, and reads the answers to the requests there again.
    fn look_again(self: &Arc<Self>, client: &Client, rooms: Option<HashSet<OwnedRoomId>>) {
        let which = |room_id: &RoomId| rooms.as_ref().is_none_or(|rooms| rooms.contains(room_id));
        let looked = self.look_again.lock().unwrap().current();
        for room_id in looked.into_iter().filter(|room_id| which(room_id)) {
            if let Some(room) = client.get_room(&room_id) {
                let this = self.clone();
                let client = client.clone();
                self.keep(spawn(async move {
                    this.look_back_for_requests(&client, &room).await
                }));
            }
        }
        self.look_at_answers_again(client, rooms);
    }

    /// Reads the answers to the requests from other users the SDK took in,
    /// in `rooms`, or all rooms, that are still going on here, shown or not:
    /// another device's answer may be readable only once its room key
    /// arrives, or tied to a device of the account only once that device is
    /// known, and the SDK takes it then only if it reaches it again.
    fn look_at_answers_again(
        self: &Arc<Self>,
        client: &Client,
        rooms: Option<HashSet<OwnedRoomId>>,
    ) {
        let this = self.clone();
        let client = client.clone();
        self.keep(spawn(async move {
            let open = client.encryption().open_room_verification_requests().await;
            for request in open {
                let Some(room_id) = request.room_id() else {
                    continue;
                };
                if rooms.as_ref().is_some_and(|rooms| !rooms.contains(room_id)) {
                    continue;
                }
                let (Some(room), Ok(event_id)) =
                    (client.get_room(room_id), EventId::parse(request.flow_id()))
                else {
                    continue;
                };
                this.look_at_answers(&client, &room, &event_id).await;
            }
        }));
    }

    /// Hands the SDK the answers to a request in the room, see `answers`,
    /// oldest first, as the sync would have: one from another device of the
    /// account ends the request here, unless this device answered first, and
    /// the SDK decides which in the room's order. The SDK takes the answers in
    /// the account's name, and a cancel or done from the user who asked.
    /// Returns the error that kept some of them from being read.
    async fn look_at_answers(
        &self,
        client: &Client,
        room: &Room,
        request: &EventId,
    ) -> Option<matrix_sdk::Error> {
        let encryption = client.encryption();
        let (answers, error) = answers(room, request).await;
        for (event, info) in answers {
            let taken = encryption
                .receive_room_verification_event(room.room_id(), &event, info.as_deref())
                .await;
            if let Err(error) = taken {
                tracing::debug!(%error, "could not take in an answer to a request");
            }
        }
        error
    }

    /// Reads the answers to an in-room request from another user once, when
    /// it is taken in, shown or not: another device of the account may have
    /// answered it before this device knew of it, for instance while the keys
    /// of the device that asked were not known yet, see `look_at_answers`.
    /// A homeserver that does not give them is asked again, ever less often,
    /// for as long as the request can be answered.
    fn read_answers_once(self: &Arc<Self>, request: &VerificationRequest) {
        let Some(room_id) = request.room_id() else {
            return;
        };
        let Ok(event_id) = EventId::parse(request.flow_id()) else {
            return;
        };
        let Some(active) = self.active.get().and_then(Weak::upgrade) else {
            return;
        };
        let Some(room) = active.client.get_room(room_id) else {
            return;
        };
        let until = sent_at(request).unwrap_or_else(now) + REQUEST_LIFETIME;
        let first = self
            .answers_read
            .lock()
            .unwrap()
            .insert((room_id.to_owned(), event_id.clone()), until);
        if !first {
            return;
        }
        let this = self.clone();
        let client = active.client.clone();
        let request = request.clone();
        self.keep(spawn(async move {
            let over = || request.is_done() || request.is_cancelled() || now() >= until;
            this.read_answers(&client, &room, &event_id, over).await;
        }));
    }

    /// `look_at_answers`, again until all of them were read, the homeserver
    /// refuses them, or the request is `over`.
    async fn read_answers(
        &self,
        client: &Client,
        room: &Room,
        request: &EventId,
        over: impl Fn() -> bool,
    ) {
        let mut pause = ANSWERS_AGAIN;
        loop {
            let asked = Instant::now();
            let Some(error) = self.look_at_answers(client, room, request).await else {
                return;
            };
            let refused = error.as_client_api_error().is_some_and(|error| {
                error.status_code.is_client_error()
                    && error.status_code.as_u16() != 429
                    && crate::error::by_homeserver(error)
            });
            if refused {
                return;
            }
            let ran = Instant::now().saturating_duration_since(asked);
            sleep(resend_pause(pause, ran)).await;
            if over() {
                return;
            }
            pause *= 2;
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
                let Some(this) = this else { return };
                if !is_request_to(&client, &event) {
                    return;
                }
                let known = client
                    .encryption()
                    .get_verification_request(&event.sender, &event.event_id)
                    .await
                    .is_some();
                if known {
                    this.take_room_request(&client, &event).await;
                } else {
                    // Aside: it asks the homeserver for keys, and the sync
                    // waits for its handlers.
                    let taking = this.clone();
                    this.keep(spawn(async move {
                        taking.take_room_request(&client, &event).await;
                    }));
                }
            }
        });

        // The sync gives a room that was just joined only its latest event,
        // the join, so a request sent to the room before it never comes that
        // way. The room's latest events are read once after a join
        // (`Active::read_after_join`), which hands them here
        // (`take_in_history`). A join this device made is read from there
        // too, whether or not the sync brings it: Continuwuity's answer to a
        // sync that crosses the join can leave it out.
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
                        && may_follow_open_request(event.origin_server_ts, now())
                        && this
                            .joins_looked_at
                            .lock()
                            .unwrap()
                            .insert(event.event_id.clone(), now() + REQUEST_LIFETIME);
                    if !new {
                        return;
                    }
                    match this.active.get().and_then(Weak::upgrade) {
                        Some(active) => active.read_after_join(
                            room.room_id(),
                            super::joined::Join::Seen(event.event_id.clone()),
                        ),
                        None => {
                            let looking = this.clone();
                            this.keep(spawn(async move {
                                looking.look_back_for_requests(&client, &room).await
                            }));
                        }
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
                    if client.user_id() == Some(&*event.sender)
                        && client.device_id() != Some(&event.content.from_device)
                    {
                        this.take_device_request(&client, &event.content).await;
                    }
                    let request = client
                        .encryption()
                        .get_verification_request(&event.sender, &event.content.transaction_id)
                        .await;
                    match request {
                        Some(request) => {
                            if this.is_asked_here(&client, &request).await {
                                this.follow(request, true, false);
                            }
                        }
                        // The SDK sets a request from a device whose keys it
                        // has not seen aside, and a device that just logged in
                        // can ask before the homeserver has said that it
                        // exists. Once the account's keys are fetched, the
                        // request is announced, see `follow_announced`.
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

        let this = Arc::downgrade(self);
        client.add_event_handler(
            move |event: ToDeviceKeyVerificationCancelEvent, client: Client| {
                let this = this.upgrade();
                async move {
                    if let Some(this) = this {
                        this.device_request_cancelled(&client, &event).await;
                    }
                }
            },
        );
    }

    /// Follows a request another user sent in a room, unless it is not asked
    /// here, see `is_asked_here`. False when the SDK does not know it, as the
    /// keys of the device that sent it are not known yet, or when the account
    /// left the room: it can be handed over again, as after another join.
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
        if request.is_done() || request.is_cancelled() {
            return true;
        }
        // The keys can take a while to come.
        if !self.is_asked_here(client, &request).await {
            return in_joined_room(client, &request);
        }
        self.follow(request, true, false);
        true
    }

    /// Reads the latest events of a room that was just joined, or whose history
    /// held a request that could not be taken yet, and takes in the requests to
    /// the account among them. The SDK takes them only from a direct chat, from
    /// its other member, with the checks of a request the sync brings. What
    /// came after a request in the same history is handed over too, in the
    /// room's order, as the sync would have: a cancel or done of either side
    /// ends it, and so does an answer from another device of the account,
    /// unless this device answered first. A request still open then is asked. A
    /// room whose history held a request that could not be taken yet, or an
    /// event that could not be read yet, is looked through again when keys
    /// arrive.
    async fn look_back_for_requests(self: &Arc<Self>, client: &Client, room: &Room) {
        // Only a direct chat is read, see above.
        if room.active_members_count() > 2 {
            return;
        }
        let latest = asked_again(|| {
            let mut options = MessagesOptions::backward();
            options.limit = LOOK_BACK.into();
            room.messages(options)
        });
        let messages = match latest.await {
            Ok(messages) => messages,
            Err(error) => {
                tracing::debug!(%error, "could not read the latest events of a joined room");
                self.look_again
                    .lock()
                    .unwrap()
                    .insert(room.room_id().to_owned(), now() + REQUEST_LIFETIME);
                return;
            }
        };
        // Oldest first, so that what ends a request comes after it.
        let events: Vec<_> = messages.chunk.into_iter().rev().collect();
        let joined = || room.state() == matrix_sdk::RoomState::Joined;
        self.take_in_history(client, room, &events, &joined).await;
    }

    /// Takes in the requests to the account among `events`, the latest of a
    /// room, oldest first, as `look_back_for_requests` reads them, or as they
    /// were read once after a join (`Active::read_after_join`). Nothing is
    /// handed on once `still` says the room is no longer joined as it was.
    pub(crate) async fn take_in_history(
        self: &Arc<Self>,
        client: &Client,
        room: &Room,
        events: &[TimelineEvent],
        still: &impl Fn() -> bool,
    ) {
        // Only a direct chat is read, see above.
        if room.active_members_count() > 2 {
            return;
        }
        let events: Vec<_> = events.iter().filter_map(message_like).collect();
        let encryption = client.encryption();
        let mut synced = client.subscribe_to_room_updates(room.room_id());
        let mut unfinished = false;
        let mut handed = Vec::new();
        for (event, info) in &events {
            if !still() {
                return;
            }
            let request = match event {
                // A request may be among the events that cannot be read yet,
                // unless it is too old to be answered anyway.
                AnySyncMessageLikeEvent::RoomEncrypted(_) => {
                    unfinished |= expiry(event.origin_server_ts()) > now();
                    continue;
                }
                AnySyncMessageLikeEvent::RoomMessage(SyncMessageLikeEvent::Original(message)) => {
                    if !is_request_to(client, message) {
                        continue;
                    }
                    // Each is handed once, however often the room is looked
                    // through; what came after it is handed each time.
                    let expires = expiry(message.origin_server_ts);
                    if expires <= now()
                        || !self
                            .requests_handed
                            .lock()
                            .unwrap()
                            .insert(message.event_id.clone(), expires)
                    {
                        continue;
                    }
                    Some(message)
                }
                AnySyncMessageLikeEvent::KeyVerificationReady(_)
                | AnySyncMessageLikeEvent::KeyVerificationStart(_)
                | AnySyncMessageLikeEvent::KeyVerificationCancel(_)
                | AnySyncMessageLikeEvent::KeyVerificationDone(_) => None,
                _ => continue,
            };
            let taken = encryption
                .receive_room_verification_event(room.room_id(), event, info.as_deref())
                .await;
            if let Err(error) = taken {
                tracing::debug!(%error, "could not take in a verification event");
                unfinished = true;
                if let Some(message) = request {
                    self.requests_handed
                        .lock()
                        .unwrap()
                        .remove(&message.event_id);
                }
                continue;
            }
            handed.extend(request);
        }
        if !handed.is_empty() {
            // Answered before the sync that brought the join is through, the
            // replies wait for the account's own keys to be fetched again,
            // five seconds each. Where the sync of this room brings a request
            // too, it is followed from there.
            let next_sync = pin!(synced.recv());
            let at_most = pin!(sleep(SETTLE));
            future::select(next_sync, at_most).await;
        }
        if !still() {
            // Left meanwhile: nothing is asked, and what was handed is free
            // to be handed again, should the account join again.
            let mut handed_ids = self.requests_handed.lock().unwrap();
            for message in &handed {
                handed_ids.remove(&message.event_id);
            }
            return;
        }
        for message in handed {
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
        if unfinished && still() {
            look_again.insert(room.room_id().to_owned(), now() + REQUEST_LIFETIME);
        } else {
            look_again.remove(&room.room_id().to_owned());
        }
    }

    /// Makes a request the account's verification and reports on it until
    /// it is over.
    fn follow(self: &Arc<Self>, request: VerificationRequest, incoming: bool, can_scan: bool) {
        self.follow_from(request, incoming, can_scan, false, None, None);
    }

    /// `follow` for a request the SDK announced, see `Shown::admit`.
    fn follow_announced_request(self: &Arc<Self>, request: VerificationRequest) {
        self.follow_from(request, true, false, true, None, None);
    }

    /// The flow under way, as `Flow::installed` counts it, for a request this
    /// device is about to send to take its place, see `follow_asked`: zero
    /// for none. With `replaces`, the flow the UI showed, which the new
    /// request replaces, is given up on, if it is still the one in place,
    /// and on no other. Fails `not_found` when another one is in place: the
    /// UI showed an older one, and the new request would push the current
    /// one aside.
    async fn give_up_for(&self, replaces: Option<&str>) -> Result<u64> {
        let (reserved, previous) = {
            let flow = self.flow.lock().unwrap();
            let reserved = flow.as_ref().map_or(0, |flow| flow.installed);
            match (replaces, flow.as_ref()) {
                (None, _) => (reserved, None),
                (Some(replaces), Some(flow)) if flow.request.flow_id() == replaces => {
                    (reserved, (!flow.over()).then(|| flow.request.clone()))
                }
                // A request that ran out before it could be asked has no flow.
                (Some(replaces), None) if self.tells_expired(replaces) => (reserved, None),
                (Some(_), _) => {
                    return Err(BackendError::not_found(
                        "another verification is under way now",
                    ));
                }
            }
        };
        if let Some(previous) = previous {
            previous
                .cancel()
                .await
                .context("canceling the verification asked again")?;
        }
        Ok(reserved)
    }

    /// `follow` for a request this device sent, to one other device of the
    /// account, `asked`, or else to the account or another user, in the
    /// place of the flow `give_up_for` found, `reserved`. Fails `not_found`
    /// if another flow came in place meanwhile, such as a request from
    /// another device: the request just sent is canceled then, and the flow
    /// in place stays. One that ended as it was made, because the other side
    /// asked at the same moment, is no failure: the user is asked instead.
    fn follow_asked(
        self: &Arc<Self>,
        request: VerificationRequest,
        can_scan: bool,
        asked: Option<OwnedDeviceId>,
        reserved: u64,
    ) -> Result<()> {
        if self.follow_from(
            request.clone(),
            false,
            can_scan,
            false,
            asked,
            Some(reserved),
        ) || overtaken(&request, self.flow.lock().unwrap().as_ref())
        {
            return Ok(());
        }
        self.keep(spawn(async move {
            if let Err(error) = request.cancel().await {
                tracing::debug!(%error, "could not cancel a request another one overtook");
            }
        }));
        Err(BackendError::not_found(
            "another verification is under way now",
        ))
    }

    /// Installs the request as the flow under way, and follows it, unless
    /// it is not to be: see the checks below and, for one this device sent,
    /// `follow_asked`. Says whether it did.
    fn follow_from(
        self: &Arc<Self>,
        request: VerificationRequest,
        incoming: bool,
        can_scan: bool,
        announced: bool,
        asked_device: Option<OwnedDeviceId>,
        reserved: Option<u64>,
    ) -> bool {
        // Another device of the account may have answered it already, which
        // ends it in the SDK, whether it is shown here or not, also while the
        // user is busy with another verification.
        if incoming {
            self.read_answers_once(&request);
        }
        {
            let mut flow = self.flow.lock().unwrap();
            // Nothing another user asks takes the place of a verification
            // between the account's own devices: it is asked after that.
            if incoming
                && !request.is_self_verification()
                && flow.as_ref().is_some_and(Flow::between_own_devices)
            {
                drop(flow);
                self.follow_later(request);
                return false;
            }
            // A verification the user is in the middle of is not pushed
            // aside by another device, or another user, asking.
            if incoming && flow.as_ref().is_some_and(Flow::engaged) {
                return false;
            }
            // A request this device sent takes the place of the flow it was
            // sent for, and of no other that came meanwhile, unless that one
            // is over: of two requests that cross, the SDK ends the one that
            // does not count (see its `verification::requests`).
            if let Some(reserved) = reserved
                && flow.as_ref().map_or(0, |flow| flow.installed) != reserved
                && (request.is_cancelled() || !flow.as_ref().is_some_and(Flow::over))
            {
                return false;
            }
            // This one is that request, ended as it was made: the other
            // side's stays shown.
            if !incoming && overtaken(&request, flow.as_ref()) {
                return false;
            }
            // A flow ID another verification has is not taken for this one.
            if !self.flow_ids.lock().unwrap().claim(flow_key(&request)) {
                tracing::warn!(
                    flow_id = request.flow_id(),
                    "a verification came with the flow ID of another one; ignoring it"
                );
                return false;
            }
            // The sync and the look through a joined room's latest events
            // can both bring the same request; it is followed once.
            if incoming
                && flow
                    .as_ref()
                    .is_some_and(|flow| same_flow(&flow.request, &request))
            {
                return false;
            }
            if incoming {
                // One canceled or done before it could be shown asks
                // nothing, nor one another device of the account took up or
                // ended, which the SDK ended.
                if request.is_cancelled() || request.is_done() {
                    return false;
                }
                let key = (
                    request.other_user_id().to_owned(),
                    request.flow_id().to_owned(),
                );
                // Not one of ours that is over: the request that crossed it
                // may be the older one, and is asked instead of it.
                let displayed = flow
                    .as_ref()
                    .filter(|flow| !(flow.over() && flow.request.we_started()))
                    .and_then(|flow| sent_at(&flow.request));
                let admitted =
                    self.shown
                        .lock()
                        .unwrap()
                        .admit(key, sent_at(&request), announced, displayed);
                if !admitted {
                    return false;
                }
            }
            // A request it replaces, ours waiting for an answer or an older
            // one asked of us, is canceled, so that the other side does not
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
            let installed = self
                .installs
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                + 1;
            *flow = Some(Flow {
                installed,
                request: request.clone(),
                sas: None,
                starting: Default::default(),
                insisting: Default::default(),
                qr: None,
                can_scan,
                vouching: false,
                room: None,
            });
            // The flow and what the UIs are told of it are installed in one
            // step, under the flow's lock: a shown verification is always the
            // one commands act on.
            self.state.send_replace(Some(Verification {
                flow_id: request.flow_id().to_owned(),
                incoming,
                other_user_id: request.other_user_id().to_string(),
                room_id: request.room_id().map(ToString::to_string),
                other_device_id: None,
                other_device_name: None,
                other_device_key: None,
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
                crossed: false,
                asked_device: asked_device.map(|device| device.to_string()),
                answer_failed: None,
                expired: false,
                expires_at: sent_at(&request).map(|sent| sent + REQUEST_LIFETIME),
            }));
        }
        if let Some(room_id) = request.room_id() {
            if incoming {
                self.keep_room_request(&request, room_id);
            }
            self.hold_room(&request, room_id.to_string());
        }
        if !incoming {
            // A request of this device's own takes the place of any asked of
            // it.
            self.settle_any();
        }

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
                        this.update_unless_ended(&request, |v| {
                            other_device!(v, &other_device_data)
                        });
                    }
                    VerificationRequestState::Ready {
                        other_device_data, ..
                    } => {
                        this.update_unless_ended(&request, |v| {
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
                                // The request goes by it all the same, and
                                // nobody is there to try again.
                                Err(error) => {
                                    tracing::warn!(%error, "could not start the comparison");
                                    let refused = Refused::by(&error);
                                    this.insist(this.handles(&request, None), refused);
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
                        this.ended(&request, &info);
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
        true
    }

    /// Whether a verification between the account's own devices goes on.
    fn own_devices_verify(&self) -> bool {
        let flow = self.flow.lock().unwrap();
        flow.as_ref().is_some_and(Flow::between_own_devices)
    }

    /// `follow` for another user's request, once the verification between the
    /// account's own devices is over and the user saw how it ended. One waits
    /// at most, the latest.
    fn follow_later(self: &Arc<Self>, request: VerificationRequest) {
        if self.waiting.lock().unwrap().replace(request).is_some() {
            return;
        }
        let this = self.clone();
        // Subscribed before the flow is looked at, so that no change between
        // the two is lost.
        let mut state = self.state.subscribe();
        self.keep(spawn(async move {
            loop {
                if !this.own_devices_verify() {
                    break;
                }
                if state.changed().await.is_err() {
                    return;
                }
            }
            sleep(END_SHOWN).await;
            let request = this.waiting.lock().unwrap().take();
            let Some(request) = request else { return };
            let active = this.active.get().and_then(Weak::upgrade);
            let asked = match &active {
                Some(active) => this.is_asked_here(&active.client, &request).await,
                None => true,
            };
            if asked {
                this.follow(request, true, false);
            }
        }));
    }

    /// Keeps a request another user sent in a room until it is answered.
    fn keep_room_request(self: &Arc<Self>, request: &VerificationRequest, room_id: &RoomId) {
        let Some(active) = self.active.get().and_then(Weak::upgrade) else {
            return;
        };
        let Ok(event_id) = EventId::parse(request.flow_id()) else {
            return;
        };
        let kept = pending::Pending::Room {
            room_id: room_id.to_owned(),
            event_id,
            sent: sent_at(request).unwrap_or_else(now),
        };
        let this = self.clone();
        self.keep(spawn(async move {
            this.keep_request(&active.client, kept).await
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
            .is_some_and(|flow| same_flow(&flow.request, request) && flow.can_scan);
        let theirs = request.their_supported_methods().unwrap_or_default();
        let scan = can_scan && theirs.contains(&VerificationMethod::QrCodeShowV1);
        self.update_unless_ended(request, |v| v.can_scan = scan);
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
            let Some(flow) = flow.as_mut().filter(|f| same_flow(&f.request, request)) else {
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
                            this.ended(&request, &info);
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
            same_flow(&flow.request, request)
                && flow.sas.is_none()
                && flow.qr.as_ref().is_some_and(|(known, _)| known == key)
        });
        if current {
            then();
        }
        current
    }

    /// Reports on a comparison, `sas`, to its end.
    ///
    /// Both sides can start one at the same moment. Of two starts that cross,
    /// the specification has the one of the smaller user ID count, or of the
    /// smaller device ID within an account. Where that is the other side's,
    /// the SDK puts its comparison in the place of this device's own, which
    /// nothing more comes of, so the request is watched beside the
    /// comparison: the one it goes by is the one followed and accepted.
    async fn follow_sas(self: &Arc<Self>, request: &VerificationRequest, mut sas: SasVerification) {
        // Subscribed before the state is read, so that no change between the
        // two is lost.
        let mut moves = request.changes();
        let mut moved = request.state();
        loop {
            if let Some(current) = comparison_of(&moved) {
                sas = current;
            } else if let VerificationRequestState::Cancelled(info) = &moved
                && !sas.is_done()
            {
                // Also what ended a comparison that took the place of this
                // one, before it was followed.
                self.ended(request, info);
                self.release_room(request);
                return;
            }
            match self.follow_comparison(request, &sas, &mut moves).await {
                Some(next) => moved = next,
                None => return,
            }
        }
    }

    /// Reports on one comparison until it ends, or until the request goes by
    /// another one or was canceled without it: gives what the request moved
    /// on to then.
    async fn follow_comparison(
        self: &Arc<Self>,
        request: &VerificationRequest,
        sas: &SasVerification,
        moves: &mut (impl Stream<Item = VerificationRequestState> + Unpin),
    ) -> Option<VerificationRequestState> {
        let starting = {
            // The code goes under the lock that showing it takes.
            let mut flow = self.flow.lock().unwrap();
            let starting = flow
                .as_mut()
                .filter(|flow| same_flow(&flow.request, request))
                .map(|flow| {
                    flow.sas = Some(sas.clone());
                    flow.qr = None;
                    flow.starting.clone()
                });
            self.update(request, |v| {
                other_device!(v, sas.other_device());
                v.phase = VerificationPhase::Ready;
                v.qr_code = None;
                v.can_scan = false;
                v.scanned = None;
            });
            starting.unwrap_or_default()
        };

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
                    //
                    // A start of this device's own that crossed it goes out
                    // first: one that reaches the other side after the accept
                    // is a second start there, which ends the verification.
                    let _started = starting.lock().await;
                    if let Err(error) = sas.accept().await {
                        tracing::warn!(%error, "could not accept the comparison");
                        let refused = Refused::by(&error);
                        self.insist(self.handles(request, Some(sas)), refused);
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
                    return None;
                }
                SasState::Cancelled(info) => {
                    self.ended(request, &info);
                    self.release_room(request);
                    return None;
                }
            }
            state = loop {
                tokio::select! {
                    next = changes.next() => break next?,
                    Some(moved) = moves.next() => {
                        let left = match &moved {
                            VerificationRequestState::Cancelled(_) => !sas.is_done(),
                            // Only a start of this device's own that nobody
                            // accepted gives way, to one of the other side.
                            moved => {
                                matches!(sas.state(), SasState::Created { .. })
                                    && comparison_of(moved).is_some_and(theirs)
                            }
                        };
                        if left {
                            return Some(moved);
                        }
                    }
                }
            };
        }
    }

    /// Reports a verification done, once, and only when a method it went by
    /// says so: the request, the comparison and the QR code each call this
    /// when they end, but only a method knows that what it verified is
    /// stored, so a method's word alone decides.
    fn finish(self: &Arc<Self>, request: &VerificationRequest) {
        let verified = {
            let mut flow = self.flow.lock().unwrap();
            match flow
                .as_mut()
                .filter(|flow| same_flow(&flow.request, request))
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
        self.settle_soon(request.flow_id());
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

    /// Says that the request, or the method it went on with, was canceled,
    /// unless the UIs were told it ended already: what another device of the
    /// account did with it, if that ended it in the SDK, or why it was
    /// canceled. The request, the comparison and the QR code each call this
    /// when they end, and say the same.
    fn ended(self: &Arc<Self>, request: &VerificationRequest, info: &CancelInfo) -> bool {
        // Read with the end itself, under the request's lock; an end of the
        // method alone does not carry it.
        let elsewhere = info
            .ended_elsewhere()
            .cloned()
            .or_else(|| request.ended_elsewhere());
        let told = self.update(request, |v| {
            unless_ended(v, |v| match elsewhere {
                Some(elsewhere) => ended_elsewhere(v, &elsewhere),
                None => cancelled(v, info),
            })
        });
        // One that ran out is told until the user closes it or asks in turn.
        if !self.tells_expired(request.flow_id()) {
            self.settle_soon(request.flow_id());
        }
        told
    }

    /// Lets the room a verification went through go, once it is over.
    fn release_room(&self, request: &VerificationRequest) {
        if let Some(flow) = self.flow.lock().unwrap().as_mut()
            && same_flow(&flow.request, request)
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
            Some(verification)
                if verification.flow_id == request.flow_id()
                    && verification.other_user_id == request.other_user_id().as_str()
                    && verification.room_id.as_deref()
                        == request.room_id().map(|id| id.as_str()) =>
            {
                let before = verification.clone();
                change(verification);
                *verification != before
            }
            _ => false,
        })
    }

    /// The same as `update`, unless the UIs were told that the verification
    /// ended: a state of the request read before an end said here, such as
    /// another device of the account taking it up, is shown only after it,
    /// and never takes the end back.
    fn update_unless_ended(
        &self,
        request: &VerificationRequest,
        change: impl FnOnce(&mut Verification),
    ) -> bool {
        self.update(request, |v| unless_ended(v, change))
    }

    /// Accepts the request.
    async fn accept(self: &Arc<Self>, flow_id: &str, can_scan: bool) -> Result<()> {
        let handles = self.request_with(flow_id, |flow| flow.can_scan = can_scan)?;
        let accepted = handles.request.accept_with_methods(methods(can_scan)).await;
        self.sent(&handles, accepted)
            .await
            .context("accepting the verification")
    }

    /// The user says that both sides show the same, or that the other side
    /// shows that it scanned this device's code.
    async fn confirm(self: &Arc<Self>, flow_id: &str) -> Result<()> {
        let handles = self.request(flow_id)?;
        let confirmed = match (&handles.sas, &handles.qr) {
            (Some(sas), _) => sas.confirm().await,
            // Also again, once the first confirmation failed.
            (None, Some(qr)) if qr.has_been_scanned() || qr.has_been_confirmed() => {
                qr.confirm().await
            }
            _ => return Err(BackendError::bad_request("nothing to confirm yet")),
        };
        self.sent(&handles, confirmed)
            .await
            .context("confirming the verification")
    }

    /// The outcome of a step the user took, `step`, which this device has
    /// taken by now whether the other side could be told or not. If it could
    /// not, that is sent again at once and a second later, before the user is
    /// told that it failed.
    async fn sent(
        self: &Arc<Self>,
        handles: &Handles,
        step: matrix_sdk::Result<()>,
    ) -> matrix_sdk::Result<()> {
        let Err(mut error) = step else { return Ok(()) };
        let mut refused = Refused::by(&error);
        for pause in RESENDS {
            if refused.for_good {
                break;
            }
            sleep(pause).await;
            match handles.send_unsent().await {
                Ok(true) => return Ok(()),
                // It ended meanwhile, which every view shows.
                Ok(false) if handles.request.is_cancelled() => return Ok(()),
                // It failed before there was anything to send.
                Ok(false) => return Err(error),
                Err(again) => {
                    refused.again(&again);
                    error = again;
                }
            }
        }
        self.insist(handles.clone(), refused);
        Err(error)
    }

    /// Goes on sending what this device could not send in this verification
    /// until it is sent, or the verification is over: this device moved on
    /// with it, so the other side would wait for it until it gave up. It goes
    /// on beside a verification that takes this one's place.
    ///
    /// What the homeserver has `refused` for `REFUSED_FOR`, by now or as this
    /// goes on, will not be taken later either: the verification is canceled
    /// then, rather than leaving both sides to wait.
    fn insist(self: &Arc<Self>, handles: Handles, mut refused: Refused) {
        let this = self.clone();
        self.keep(spawn(async move {
            // One at a time: the next finds nothing left to send.
            let _insisting = handles.insisting.lock().await;
            for pause in insist_pauses() {
                if refused.for_good {
                    return this.give_up(&handles).await;
                }
                sleep(INSIST * pause).await;
                match handles.send_unsent().await {
                    Ok(_) => {
                        // The user's answer to the request is out by now,
                        // whoever sent it.
                        if !handles.request.is_cancelled() {
                            this.settle_soon(handles.request.flow_id());
                        }
                        return;
                    }
                    Err(error) => {
                        refused.again(&error);
                        tracing::debug!(%error, "still cannot send a verification's message");
                    }
                }
            }
        }));
    }

    /// Cancels a verification one of whose messages the homeserver does not
    /// take. One that is done here stays so.
    async fn give_up(&self, handles: &Handles) {
        tracing::warn!("the homeserver does not take a verification's message");
        if let Err(error) = handles
            .request
            .cancel_with_code(CancelCode::from(NOT_TAKEN))
            .await
        {
            tracing::debug!(%error, "could not cancel a verification");
        }
    }

    /// The handles to go on with a verification by, also once it is no longer
    /// the one shown: with `sas`, the comparison it goes by.
    fn handles(&self, request: &VerificationRequest, sas: Option<&SasVerification>) -> Handles {
        let shown = self
            .flow
            .lock()
            .unwrap()
            .as_ref()
            .filter(|flow| same_flow(&flow.request, request))
            .map(Flow::handles);
        shown.unwrap_or_else(|| Handles {
            request: request.clone(),
            sas: sas.cloned(),
            starting: Default::default(),
            insisting: Default::default(),
            qr: None,
        })
    }

    /// Starts comparing emoji. If the other side's start was taken up first,
    /// the comparison asked for is under way, and there is nothing to start; so
    /// it is if this device's own start went out by itself since it failed.
    async fn start_sas(self: &Arc<Self>, flow_id: &str) -> Result<()> {
        let handles = self.request(flow_id)?;
        let request = &handles.request;
        // The request moves on to the comparison, which `follow` reports on.
        let started = {
            let _starting = handles.starting.lock().await;
            request.start_sas().await
        };
        let comparison = comparison_of(&request.state()).filter(|sas| !sas.is_cancelled());
        let under_way = match &started {
            Ok(started) => started.is_some() || comparison.is_some(),
            Err(_) => comparison.is_some_and(theirs),
        };
        if under_way {
            // Sent with it if it was not yet: the answer to the request.
            self.settle_soon(flow_id);
            return Ok(());
        }
        if started.is_err() {
            return self
                .sent(&handles, started.map(|_| ()))
                .await
                .context("starting the comparison");
        }
        Err(BackendError::bad_request(
            "the verification cannot compare emoji now",
        ))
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
                flow.handles()
            })
            .ok_or_else(|| BackendError::not_found("this verification is no longer shown"))
    }

    fn request(&self, flow_id: &str) -> Result<Handles> {
        self.request_with(flow_id, |_| {})
    }
}

/// The comparison a request in this state goes by.
fn comparison_of(state: &VerificationRequestState) -> Option<SasVerification> {
    match state {
        VerificationRequestState::Transitioned { verification } => verification.clone().sas(),
        _ => None,
    }
}

/// Whether a comparison is past the start of this device's own: the other
/// side started it, or accepted it.
fn theirs(sas: SasVerification) -> bool {
    !matches!(sas.state(), SasState::Created { .. })
}

/// How long the homeserver has refused a message.
#[derive(Clone, Copy, Debug, Default)]
struct Refused {
    since: Option<Instant>,
    /// It has for `REFUSED_FOR`, or the account left the verification's room.
    for_good: bool,
}

impl Refused {
    fn by(error: &matrix_sdk::Error) -> Self {
        let mut refused = Self::default();
        refused.again(error);
        refused
    }

    /// The message failed once more, with `error`.
    fn again(&mut self, error: &matrix_sdk::Error) {
        if matches!(error, matrix_sdk::Error::WrongRoomState(_)) {
            self.for_good = true;
        } else if is_refusal(error) {
            let since = self.since.get_or_insert_with(Instant::now);
            self.for_good |= since.elapsed() >= REFUSED_FOR;
        }
    }
}

/// Whether a message failed with an answer of the homeserver that does not
/// come from its state or the connection's. The sign-in page of a plane's or a
/// hotel's network, which answers for every address, is none.
fn is_refusal(error: &matrix_sdk::Error) -> bool {
    error
        .as_client_api_error()
        .is_some_and(|answer| by_homeserver(answer) && !passes(&from_sdk(error)))
}

/// The pauses, in `INSIST`, between the sends of a message that fails: as long
/// as a verification can take, and ever longer, as a comparison ends after a
/// minute without a message.
fn insist_pauses() -> impl Iterator<Item = u32> {
    let often = [1, 2, 4, 6].into_iter().chain([10; 5]);
    often.chain([30; 18])
}

/// What the commands act on.
#[derive(Clone)]
struct Handles {
    request: VerificationRequest,
    sas: Option<SasVerification>,
    /// See `Flow::starting`.
    starting: Arc<tokio::sync::Mutex<()>>,
    /// See `Flow::insisting`.
    insisting: Arc<tokio::sync::Mutex<()>>,
    qr: Option<QrVerification>,
}

impl Handles {
    /// Sends what this device could not send in this verification yet, in
    /// order. Says whether there was anything. What a verification that was
    /// canceled had to send is not sent.
    async fn send_unsent(&self) -> matrix_sdk::Result<bool> {
        // A start may be among it, see `follow_comparison`.
        let _starting = self.starting.lock().await;
        let any = self.request.send_unsent().await?;
        // The request forgets its comparison as it is done.
        let sas = comparison_of(&self.request.state()).or_else(|| self.sas.clone());
        Ok(match sas {
            Some(sas) => sas.send_unsent().await? || any,
            None => any,
        })
    }
}

/// What the UIs are told of a request another device of the account took up,
/// canceled or finished, which ended it here: no reason, as nothing was
/// canceled here.
fn ended_elsewhere(verification: &mut Verification, elsewhere: &SdkEndedElsewhere) {
    verification.phase = VerificationPhase::Cancelled;
    verification.cancel_reason = None;
    verification.cancelled_here = false;
    verification.keys_mismatched = false;
    verification.ended_elsewhere = Some(match elsewhere.action {
        ElsewhereAction::Answered => EndedElsewhere::Answered,
        ElsewhereAction::Cancelled => EndedElsewhere::Canceled,
        ElsewhereAction::Done => EndedElsewhere::Verified,
    });
}

fn cancelled(verification: &mut Verification, info: &CancelInfo) {
    cancelled_with(verification, info.cancel_code(), info.cancelled_by_us());
}

/// Why a verification was canceled, said by Dirac from the code alone: the
/// reason another client writes is its own text, in its own spelling, and
/// the SDK's is written for developers. None where the heading says it all.
fn cancel_reason(code: &CancelCode) -> Option<&'static str> {
    Some(match code {
        CancelCode::Timeout => "It took too long.",
        CancelCode::MismatchedSas => "The emoji or numbers did not match.",
        CancelCode::UnknownMethod => "These devices have no verification method in common.",
        CancelCode::UserMismatch => "The verification came from someone other than expected.",
        CancelCode::InvalidMessage
        | CancelCode::UnexpectedMessage
        | CancelCode::UnknownTransaction => {
            "One device did not understand what the other sent. Try again."
        }
        CancelCode::MismatchedCommitment => {
            "The verification data didn’t match what was expected. Try again. If it happens \
             again, don’t trust the other device."
        }
        code if code.as_str() == NOT_TAKEN => {
            "Your homeserver didn’t accept a verification message."
        }
        // The SDK's code for a result one side could not save.
        code if code.as_str() == "chat.dirac.store_failed" => {
            "One device could not save the result. Nothing was verified. Try again."
        }
        _ => return None,
    })
}

fn cancelled_with(verification: &mut Verification, code: &CancelCode, by_us: bool) {
    // Another device of the account asked, and nobody answered in time: it
    // can be asked in turn. (With another user, they ask again in the room.)
    verification.expired = *code == CancelCode::Timeout
        && verification.incoming
        && verification.room_id.is_none()
        && verification.phase == VerificationPhase::Requested;
    verification.phase = VerificationPhase::Cancelled;
    verification.cancel_reason = cancel_reason(code).map(ToOwned::to_owned);
    verification.cancelled_here = by_us;
    verification.keys_mismatched = *code == CancelCode::KeyMismatch;
    // On a request this device sent, the answers crossed: another device
    // may have answered first.
    verification.crossed = !verification.incoming
        && !by_us
        && matches!(code, CancelCode::Accepted | CancelCode::UnexpectedMessage);
    // The device that asked tells the others that one of them took it up.
    if *code == CancelCode::Accepted && !by_us && verification.incoming {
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

        let reserved = self
            .verifications
            .give_up_for(params.replaces.as_deref())
            .await?;
        let request = identity
            .request_verification_with_methods(methods(params.can_scan))
            .await
            .map_err(|error| {
                BackendError::internal(format!("asking the other devices: {error}"))
            })?;
        self.verifications
            .follow_asked(request.clone(), params.can_scan, None, reserved)?;
        self.wake_phones(request, None);
        Ok(())
    }

    /// Wakes the account's phones for the request just sent, see `wake`.
    fn wake_phones(&self, request: VerificationRequest, asked: Option<OwnedDeviceId>) {
        // Over already, see `follow_asked`.
        if request.is_cancelled() {
            return;
        }
        let client = self.client.clone();
        self.keep(spawn(async move {
            wake::wake_for(&client, request, asked.as_deref()).await
        }));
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
                    replaces: params.replaces,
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
        let reserved = self
            .verifications
            .give_up_for(params.replaces.as_deref())
            .await?;
        let request = identity
            .request_verification_with_methods(methods(params.can_scan))
            .await
            .map_err(|error| BackendError::internal(format!("asking the user: {error}")))?;
        self.verifications
            .follow_asked(request, params.can_scan, None, reserved)
    }

    /// Asks one other device of the account to verify with this one.
    pub(super) async fn request_device_verification(
        &self,
        params: RequestDeviceVerificationParams,
    ) -> Result<()> {
        let device_id = OwnedDeviceId::from(params.device_id.as_str());
        if self.client.device_id() == Some(device_id.as_ref()) {
            return Err(BackendError::bad_request(
                "this device cannot verify itself",
            ));
        }
        self.require_listed_devices(std::slice::from_ref(&device_id))
            .await?;
        // Read when the request is sent: this device verifies another only
        // while it is verified itself, and only the device whose keys the
        // homeserver serves now are the keys this device holds for it.
        let served = self
            .ask_own_keys()
            .await
            .ok_or_else(|| BackendError::internal("could not ask for the account's keys"))?;
        if self.own_device_verified().await != Some(true) {
            // The words the page already shows for this device's
            // verification; the page offers Verify only while it is verified.
            return Err(BackendError::bad_request(
                "Could not check this device’s verification.",
            ));
        }
        let encryption = self.client.encryption();
        let read = || async {
            encryption
                .get_device(&self.user_id, &device_id)
                .await
                .map_err(|error| BackendError::internal(format!("reading the device: {error}")))
        };
        let mut device = read().await?;
        // Signed out and signed in again under the same ID: the SDK holds the
        // old keys and refuses the new ones for good. The user asks to verify
        // the device as it is now, so its new keys are taken in first, with
        // no trust of the old ones, and the verification compares those.
        if let Some(changed) = device
            .as_ref()
            .and_then(|stored| served.changed_key(device_id.as_str(), stored.as_device_keys()))
        {
            encryption
                .forget_device_with_changed_keys(&self.user_id, &device_id, changed)
                .await
                .map_err(|error| {
                    BackendError::internal(format!("forgetting the device's old keys: {error}"))
                })?;
            if let Err(error) = encryption.request_user_identity(&self.user_id).await {
                tracing::debug!(%error, "could not take the device's new keys in");
            }
            let _ = self.devices_changed.send(());
            device = read().await?;
        }
        let device =
            device.ok_or_else(|| BackendError::not_found("the device has no encryption keys"))?;
        if !served.serves_record(device_id.as_str(), device.as_device_keys()) {
            // Not the device the page showed: as for one that is gone.
            return Err(BackendError::not_found("device not found"));
        }
        let reserved = self
            .verifications
            .give_up_for(params.replaces.as_deref())
            .await?;
        let request = device
            .request_verification_with_methods(methods(params.can_scan))
            .await
            .map_err(|error| BackendError::internal(format!("asking the device: {error}")))?;
        self.verifications.follow_asked(
            request.clone(),
            params.can_scan,
            Some(device_id.clone()),
            reserved,
        )?;
        self.wake_phones(request, Some(device_id));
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
        self.verifications
            .accept(&params.flow_id, params.can_scan)
            .await?;
        self.verifications
            .settle_request(&self.client, &params.flow_id)
            .await;
        Ok(())
    }

    /// Compares emoji instead of scanning a QR code.
    pub(super) async fn start_sas_verification(&self, params: VerificationParams) -> Result<()> {
        self.verifications.start_sas(&params.flow_id).await
    }

    /// Takes the QR code the other side shows. Asked again once the code was
    /// taken, as when the answer to it did not reach the other side, sends
    /// that answer again, whatever `data` is: any view of the verification
    /// can, as the failure is part of what the UIs are told
    /// (`Verification::answer_failed`).
    pub(super) async fn scan_verification(&self, params: ScanVerificationParams) -> Result<()> {
        let handles = self.verifications.request(&params.flow_id)?;
        let request = handles.request.clone();
        // The code this device scanned for the flow, from the SDK: also
        // before `follow` took it up.
        let scanned = match handles.qr.clone() {
            Some(qr) => Some(qr),
            None => self
                .client
                .encryption()
                .get_verification(request.other_user_id(), request.flow_id())
                .await
                .and_then(|verification| verification.qr()),
        }
        .filter(|qr| matches!(qr.state(), QrVerificationState::Reciprocated));
        let answered = if let Some(qr) = scanned {
            // The same answer, which the other side takes once.
            match qr.reciprocate_again().await {
                Ok(true) => Ok(()),
                Ok(false) => {
                    return Err(BackendError::bad_request(
                        "the verification cannot scan a code now",
                    ));
                }
                Err(error) => Err(error),
            }
        } else {
            let data = QrVerificationData::from_bytes(&params.data).map_err(|error| {
                BackendError::bad_request(format!("not a verification code: {error}"))
            })?;
            // The acceptance first, if it did not go out yet: the code is not
            // taken until then.
            handles
                .send_unsent()
                .await
                .context("accepting the verification")?;
            self.verifications.settle_soon(&params.flow_id);
            // The request moves on to the scanned code, which `follow` reports
            // on.
            match request.scan_qr_code(data).await {
                Ok(Some(_)) => Ok(()),
                Ok(None) => {
                    return Err(BackendError::bad_request(
                        "the verification cannot scan a code now",
                    ));
                }
                // The code asks this device to confirm the account's identity,
                // which it does not trust itself.
                Err(matrix_sdk::Error::QrCodeScanError(error))
                    if request.is_self_verification()
                        && matches!(*error, ScanError::MissingCrossSigningIdentity(_)) =>
                {
                    return Err(BackendError::new(
                        ErrorCode::Conflict,
                        "This device isn’t verified yet, so it can’t use this code. Compare \
                         emoji instead. If that doesn’t verify this device, enter your Recovery \
                         Key here.",
                    ));
                }
                Err(matrix_sdk::Error::QrCodeScanError(error)) => {
                    return Err(BackendError::bad_request(format!(
                        "not this verification's code: {error}"
                    )));
                }
                Err(error) => Err(error),
            }
        };
        // The code was taken here. If the answer did not reach the other
        // side, which waits for it, every view says so and can send it again
        // (this command) or cancel. Nothing is trusted until the other side
        // confirmed.
        let failure = answered
            .as_ref()
            .err()
            .map(|error| format!("answering the code: {error}"));
        self.verifications
            .update(&request, |v| v.answer_failed = failure.clone());
        answered.context("answering the code")
    }

    /// The user says that both devices show the same, or that the other side
    /// shows that it scanned this device's code.
    pub(super) async fn confirm_verification(&self, params: VerificationParams) -> Result<()> {
        self.verifications.confirm(&params.flow_id).await
    }

    pub(super) async fn cancel_verification(&self, params: CancelVerificationParams) -> Result<()> {
        // Answered either way: a cancel that does not get through can be sent
        // again, but the request is not asked again by the next run.
        self.verifications
            .settle_request(&self.client, &params.flow_id)
            .await;
        if self.verifications.take_back_expired(&params.flow_id) {
            return Ok(());
        }
        let handles = self.verifications.request(&params.flow_id)?;
        // The method under way cancels, and a cancel repeated after the first
        // one may not have reached the other side sends that one again: the
        // method and the request each remember the cancel they sent.
        match (handles.sas, handles.qr) {
            (Some(sas), _) if params.mismatch => sas.mismatch().await,
            (Some(sas), _) => sas.cancel().await,
            (None, Some(qr)) if !qr.is_done() => qr.cancel().await,
            _ => handles.request.cancel().await,
        }
        .context("canceling the verification")
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        ruma::{device_id, event_id, events::AnyToDeviceEvent, room_id, serde::Raw, user_id},
        test_utils::mocks::encryption::Lost,
    };
    use serde_json::json;

    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deleted_verification_request_cannot_be_admitted_after_decryption() {
        use matrix_sdk::{
            deserialized_responses::{TimelineEvent, UnableToDecryptInfo, UnableToDecryptReason},
            sync::{JoinedRoomUpdate, RoomUpdates},
        };
        use matrix_sdk_base::crypto::{
            Account, DeviceData,
            olm::{InboundGroupSession, SenderData},
            store::{
                CryptoStore,
                types::{Changes, DeviceChanges},
            },
            types::EventEncryptionAlgorithm,
            vodozemac::megolm::{GroupSession, SessionConfig},
        };

        const ROOM: &str = "!verify:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            (request.method == "POST" && request.path.contains("/join"))
                .then(|| (200, json!({ "room_id": ROOM })))
        })
        .await;
        let room_id = room_id!("!verify:example.org");
        active.client.join_room_by_id(room_id).await.unwrap();
        let cache = active.client.event_cache().unwrap();
        let (room_cache, cache_handles) = cache.room(room_id).await.unwrap();
        let request_id = event_id!("$request");
        // In-room requests from the account's own user are never taken in:
        // the request comes from someone else.
        let other = user_id!("@other:example.org");
        let device_id = device_id!("OTHERDEVICE");
        let sender = Account::with_device_id(other, device_id);
        let keys = sender.identity_keys();
        let mut outbound = GroupSession::new(SessionConfig::version_1());
        let inbound = InboundGroupSession::new(
            keys.curve25519,
            keys.ed25519,
            room_id,
            &outbound.session_key(),
            SenderData::sender_verified(other, device_id, keys.ed25519),
            None,
            EventEncryptionAlgorithm::MegolmV1AesSha2,
            None,
            false,
        )
        .unwrap();
        let timestamp = MilliSecondsSinceUnixEpoch::now().0;
        let session_id = outbound.session_id();
        let mut request = |id: &EventId| {
            let ciphertext = outbound.encrypt(
                json!({
                    "room_id": ROOM, "type": "m.room.message", "content": {
                        "body": "Verify this device", "msgtype": "m.key.verification.request",
                        "from_device": device_id, "methods": ["m.sas.v1"], "to": active.user_id,
                    },
                })
                .to_string(),
            );
            Raw::from_json_string(
                json!({
                    "event_id": id, "sender": other, "origin_server_ts": timestamp,
                    "type": "m.room.encrypted", "content": {
                        "algorithm": "m.megolm.v1.aes-sha2",
                        "ciphertext": ciphertext.to_base64(),
                        "session_id": session_id,
                        "sender_key": keys.curve25519.to_base64(),
                        "device_id": device_id,
                    },
                })
                .to_string(),
            )
            .unwrap()
        };
        let raw = request(request_id);
        // Another request, not deleted: taken in, which shows the deleted
        // one is left out for its deletion alone.
        let kept_id = event_id!("$kept-request");
        let kept = request(kept_id);
        // As a sync leaves them before the key arrives: undecryptable.
        let utd = |event| {
            TimelineEvent::from_utd(
                event,
                UnableToDecryptInfo {
                    session_id: Some(session_id.clone()),
                    reason: UnableToDecryptReason::MissingMegolmSession {
                        withheld_code: None,
                    },
                },
            )
        };
        let updates = |event| {
            let mut update = JoinedRoomUpdate::default();
            update.timeline.events.push(event);
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), update);
            updates
        };
        cache
            .handle_room_updates(updates(utd(raw.clone())))
            .await
            .unwrap();
        cache
            .handle_room_updates(updates(utd(kept.clone())))
            .await
            .unwrap();
        let redaction = Raw::from_json_string(json!({
            "event_id": "$redaction", "type": "m.room.redaction", "sender": other,
            "origin_server_ts": timestamp, "redacts": request_id, "content": { "redacts": request_id },
        }).to_string()).unwrap();
        cache
            .handle_room_updates(updates(TimelineEvent::from_plaintext(redaction)))
            .await
            .unwrap();
        let current = room_cache.find_event(request_id).await.unwrap().unwrap();
        assert!(current.raw().deserialize().unwrap().is_redacted());

        {
            let machine = active.client.olm_machine_for_testing().await;
            let store = machine.as_ref().unwrap().store();
            CryptoStore::save_changes(
                &**store,
                Changes {
                    devices: DeviceChanges {
                        new: vec![DeviceData::from_account(&sender)],
                        ..Default::default()
                    },
                    ..Default::default()
                },
            )
            .await
            .unwrap();
            CryptoStore::save_inbound_group_sessions(&**store, vec![inbound], None)
                .await
                .unwrap();
        }
        cache
            .retry_stored_ciphertext_for_testing(room_id, request_id.to_owned(), raw)
            .await
            .unwrap();
        cache
            .retry_stored_ciphertext_for_testing(room_id, kept_id.to_owned(), kept)
            .await
            .unwrap();
        assert!(
            active
                .client
                .encryption()
                .get_verification_request(other, kept_id)
                .await
                .is_some(),
            "a request decrypted late is taken in"
        );
        assert!(
            active
                .client
                .encryption()
                .get_verification_request(other, request_id)
                .await
                .is_none(),
            "the SDK must not admit the deleted request"
        );
        account.shutdown().await;
        drop((account, active, room_cache, cache_handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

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

    #[test]
    fn only_a_recent_join_is_looked_behind() {
        let at = 1_000_000_000_000_u64;
        let joined = |ago: u64| {
            MilliSecondsSinceUnixEpoch(matrix_sdk::ruma::UInt::try_from(at - ago).unwrap())
        };
        assert!(may_follow_open_request(joined(0), at));
        assert!(may_follow_open_request(joined(REQUEST_LIFETIME), at));
        // Another homeserver's clock may be ahead by as much.
        assert!(may_follow_open_request(
            joined(REQUEST_LIFETIME + CLOCK_AHEAD - 1),
            at
        ));
        assert!(!may_follow_open_request(
            joined(REQUEST_LIFETIME + CLOCK_AHEAD),
            at
        ));
        assert!(!may_follow_open_request(joined(24 * 60 * 60 * 1000), at));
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
            other_device_key: None,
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
            crossed: false,
            asked_device: None,
            answer_failed: None,
            expired: false,
            expires_at: None,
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

    /// A verification shown here, in the given phase.
    fn shown(phase: VerificationPhase) -> Verification {
        Verification {
            flow_id: "$request".to_owned(),
            incoming: true,
            other_user_id: "@bob:example.org".to_owned(),
            room_id: Some("!dm:example.org".to_owned()),
            other_device_id: None,
            other_device_name: None,
            other_device_key: None,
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
            crossed: false,
            asked_device: None,
            answer_failed: None,
            expired: false,
            expires_at: None,
        }
    }

    /// What the UIs are told of a request another device of the account took
    /// up, canceled or finished, which ended it in the SDK: it ended, saying
    /// what that device did, with no reason, and nothing was canceled here.
    #[test]
    fn what_an_end_from_another_device_says() {
        for (action, said) in [
            (ElsewhereAction::Answered, EndedElsewhere::Answered),
            (ElsewhereAction::Cancelled, EndedElsewhere::Canceled),
            (ElsewhereAction::Done, EndedElsewhere::Verified),
        ] {
            let mut v = shown(VerificationPhase::Ready);
            v.cancel_reason = Some("earlier".to_owned());
            let elsewhere = SdkEndedElsewhere {
                device_id: Some("OTHERDEVICE".into()),
                action,
            };
            ended_elsewhere(&mut v, &elsewhere);
            assert_eq!(v.phase, VerificationPhase::Cancelled);
            assert_eq!(v.ended_elsewhere, Some(said));
            assert_eq!(v.cancel_reason, None);
            assert!(!v.cancelled_here);
        }
    }

    /// A cancellation says why in Dirac's words, from its code, whatever
    /// text the other client sent; a plain cancel adds nothing to the
    /// heading.
    #[test]
    fn a_cancellation_says_why_from_its_code() {
        let mut v = shown(VerificationPhase::Compare);
        cancelled_with(&mut v, &CancelCode::Timeout, false);
        assert_eq!(v.phase, VerificationPhase::Cancelled);
        assert_eq!(v.cancel_reason.as_deref(), Some("It took too long."));
        assert!(!v.keys_mismatched);

        let mut v = shown(VerificationPhase::Compare);
        cancelled_with(&mut v, &CancelCode::User, true);
        assert_eq!(v.cancel_reason, None);
        assert!(v.cancelled_here);

        let mut v = shown(VerificationPhase::Compare);
        cancelled_with(&mut v, &CancelCode::KeyMismatch, false);
        assert!(v.keys_mismatched);

        let mut v = shown(VerificationPhase::Compare);
        cancelled_with(&mut v, &CancelCode::from("chat.dirac.store_failed"), true);
        assert_eq!(
            v.cancel_reason.as_deref(),
            Some("One device could not save the result. Nothing was verified. Try again.")
        );
    }

    /// The answers to a request are read from the homeserver's relations of
    /// its event, page after page, oldest first. A page that cannot be read
    /// ends the reading, and the answers of the pages before it are kept:
    /// an answer from another device of the account among them still ends
    /// the request here.
    #[tokio::test]
    async fn the_answers_read_before_a_page_that_fails_are_kept() {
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
        crate::account::fake::sync_joined_room(&server, &client, dm).await;
        let answer = |event_id: &str| -> Raw<AnyTimelineEvent> {
            serde_json::from_value(json!({
                "type": "m.key.verification.ready",
                "event_id": event_id,
                "room_id": dm,
                "sender": own,
                "origin_server_ts": 1,
                "content": {
                    "from_device": "OTHERDEVICE",
                    "methods": ["m.sas.v1"],
                    "m.relates_to": { "rel_type": "m.reference", "event_id": "$request" },
                },
            }))
            .unwrap()
        };
        let relations = || {
            server
                .mock_room_relations()
                .match_target_event(event_id!("$request").to_owned())
                .match_subrequest(IncludeRelations::RelationsOfType(RelationType::Reference))
        };
        relations()
            .ok(RoomRelationsResponseTemplate::default()
                .events(vec![answer("$first")])
                .next_batch("next"))
            .mock_once()
            .mount()
            .await;
        relations().match_from("next").error500().mount().await;

        let room = client.get_room(dm).unwrap();
        let (read, error) = answers(&room, event_id!("$request")).await;
        assert!(error.is_some(), "not all were read");
        let read: Vec<_> = read
            .iter()
            .map(|(event, _)| event.event_id().to_owned())
            .collect();
        assert_eq!(read, vec![event_id!("$first").to_owned()]);
    }

    /// An error in passing leaves no answer to a request unread: the page is
    /// asked for again, and the whole again later where that fails too, until
    /// the request is over. What the homeserver refuses is not asked again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn answers_that_could_not_be_read_are_asked_for_again() {
        use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

        use crate::account::{auth::tests::signed_in, fake::Received};

        const DM: &str = "!dm:example.org";
        let asked = Arc::new(AtomicUsize::new(0));
        let failing = Arc::new(Mutex::new((0, 500)));
        let (count, fails) = (asked.clone(), failing.clone());
        let (account, active, dir, _) = signed_in(move |received: &Received| {
            if received.method == "POST" && received.path.contains("/join") {
                return Some((200, json!({ "room_id": DM })));
            }
            received.path.contains("/relations/").then(|| {
                let (times, status) = *fails.lock().unwrap();
                if count.fetch_add(1, SeqCst) < times {
                    (status, json!({ "errcode": "M_UNKNOWN", "error": "no" }))
                } else {
                    (200, json!({ "chunk": [] }))
                }
            })
        })
        .await;
        let client = active.client.clone();
        let room = client
            .join_room_by_id(room_id!("!dm:example.org"))
            .await
            .unwrap();
        let request = event_id!("$request");
        let fail = |times, status| {
            asked.store(0, SeqCst);
            *failing.lock().unwrap() = (times, status);
        };

        fail(1, 500);
        assert!(answers(&room, request).await.1.is_none(), "a lone error");
        assert_eq!(asked.load(SeqCst), 2);

        let verifications = &active.verifications;
        fail(4, 500);
        verifications
            .read_answers(&client, &room, request, || false)
            .await;
        assert_eq!(asked.load(SeqCst), 5, "asked until they were read");

        fail(100, 500);
        verifications
            .read_answers(&client, &room, request, || true)
            .await;
        assert_eq!(asked.load(SeqCst), 3, "the request is over");

        fail(100, 403);
        verifications
            .read_answers(&client, &room, request, || false)
            .await;
        assert_eq!(asked.load(SeqCst), 1, "refused");

        drop((room, client, active));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A flow ID names one verification for the whole session, however many
    /// came since and however long ago: another user's request with it, or
    /// one through another room or none, is not followed, so a command naming
    /// the ID never reaches it.
    #[test]
    fn a_flow_id_names_one_verification_for_the_session() {
        let bob = user_id!("@bob:example.org").to_owned();
        let mut ids = FlowIds::default();
        let first: FlowKey = (
            "$first".to_owned(),
            bob.clone(),
            Some(room_id!("!dm:example.org").to_owned()),
        );
        assert!(ids.claim(first.clone()));
        for n in 0..REMEMBERED + 10 {
            assert!(ids.claim((
                format!("flow{n}"),
                user_id!("@carol:example.org").to_owned(),
                None
            )));
        }
        assert!(ids.claim(first), "the same verification keeps its ID");
        assert!(
            !ids.claim((
                "$first".to_owned(),
                user_id!("@eve:example.org").to_owned(),
                None
            )),
            "another user does not take it"
        );
        assert!(
            !ids.claim(("$first".to_owned(), bob, None)),
            "nor the same user from device to device"
        );
    }

    /// Asking again waits on the network. A request from another device that
    /// comes in place meanwhile stays shown, and the request just sent for
    /// the flow given up on is canceled rather than shown over it. Asking
    /// again for a flow no longer in place fails, also when the one in place
    /// ended, and a command naming the flow given up on acts on nothing.
    #[tokio::test]
    async fn a_request_asked_again_leaves_one_that_came_meanwhile() {
        use matrix_sdk::test_utils::mocks::MatrixMockServer;

        let server = MatrixMockServer::new().await;
        server.mock_crypto_endpoints_preset().await;
        server
            .mock_send_to_device()
            .expect_any_access_token()
            .ok()
            .mount()
            .await;
        let (alice, bob) = server.set_up_alice_and_bob_for_encryption().await;
        let device = alice
            .encryption()
            .get_device(bob.user_id().unwrap(), bob.device_id().unwrap())
            .await
            .unwrap()
            .unwrap();
        let verifications = Verifications::new(tokio::sync::broadcast::channel(1).0);

        let shown = device.request_verification().await.unwrap();
        verifications
            .follow_asked(shown.clone(), false, None, 0)
            .unwrap();

        let reserved = verifications
            .give_up_for(Some(shown.flow_id()))
            .await
            .unwrap();
        assert!(shown.is_cancelled(), "the flow asked again is given up on");
        let came = device.request_verification().await.unwrap();
        verifications.follow(came.clone(), true, false);
        let again = device.request_verification().await.unwrap();
        assert!(
            verifications
                .follow_asked(again.clone(), false, None, reserved)
                .is_err()
        );

        let state = verifications.state.borrow().clone().unwrap();
        assert_eq!(
            state.flow_id,
            came.flow_id(),
            "the one that came stays shown"
        );
        for _ in 0..50 {
            if again.is_cancelled() {
                break;
            }
            sleep(Duration::from_millis(100)).await;
        }
        assert!(again.is_cancelled(), "the request just sent is cancelled");
        assert!(verifications.request(shown.flow_id()).is_err());

        came.cancel().await.unwrap();
        assert!(
            verifications
                .give_up_for(Some(shown.flow_id()))
                .await
                .is_err(),
            "the flow in place ended, but it is not the one asked again"
        );
    }

    #[test]
    fn a_request_expires_ten_minutes_after_it_was_sent() {
        let sent = MilliSecondsSinceUnixEpoch(1_000u32.into());
        assert_eq!(expiry(sent), 1_000 + 10 * 60 * 1000);
    }

    /// One side of a verification, as the app runs it.
    struct Side {
        client: Client,
        verifications: Arc<Verifications>,
    }

    impl Side {
        fn new(client: Client) -> Self {
            Self {
                client,
                verifications: Verifications::new(tokio::sync::broadcast::channel(1).0),
            }
        }

        fn shown(&self) -> Verification {
            self.verifications.state.borrow().clone().unwrap()
        }

        fn sas(&self, flow_id: &str) -> SasVerification {
            self.verifications.request(flow_id).unwrap().sas.unwrap()
        }

        /// Asks the other side, as the app does for one device, where the
        /// flow `reserved` was in place when the user pressed.
        async fn ask(&self, other: &Side, reserved: u64) -> Result<VerificationRequest> {
            let (user_id, device_id) = (other.client.user_id(), other.client.device_id());
            let request = self
                .client
                .encryption()
                .get_device(user_id.unwrap(), device_id.unwrap())
                .await
                .unwrap()
                .expect("the sides know each other")
                .request_verification_with_methods(methods(true))
                .await
                .unwrap();
            self.verifications
                .follow_asked(request.clone(), true, None, reserved)?;
            Ok(request)
        }

        /// What the app does by itself after a message failed.
        async fn resend(&self, flow_id: &str) -> matrix_sdk::Result<bool> {
            let handles = self.verifications.request(flow_id).unwrap();
            handles.send_unsent().await
        }
    }

    /// What two sides of a verification send each other, which reaches them
    /// only when a test brings it.
    struct Between {
        server: matrix_sdk::test_utils::mocks::MatrixMockServer,
        sent: Arc<Mutex<matrix_sdk::test_utils::mocks::encryption::PendingToDeviceMessages>>,
        /// The message that is lost once.
        losing: Arc<Mutex<Option<Losing>>>,
        /// Another user, where the two sides are devices of one account.
        other_user: Option<Client>,
        _captures: Box<dyn std::any::Any>,
    }

    /// Which message is lost: the `nth` of its kind, from one, or each with
    /// zero, and what of it.
    #[derive(Clone, Copy, Debug)]
    struct Losing {
        kind: &'static str,
        nth: usize,
        what: Lost,
    }

    impl Between {
        /// Two devices of one account, or of two, ready to verify each other:
        /// the first has the smaller ID, whose start is the one that counts.
        async fn new(one_account: bool) -> (Self, Side, Side) {
            use matrix_sdk::test_utils::mocks::MatrixMockServer;

            let server = MatrixMockServer::new().await;
            server.mock_crypto_endpoints_preset().await;
            let sent = Arc::new(Mutex::new(Default::default()));
            let losing: Arc<Mutex<Option<Losing>>> = Default::default();
            let lost = losing.clone();
            let captures = server
                .capture_put_to_device_traffic_losing(sent.clone(), move |kind, _| {
                    let mut lost = lost.lock().unwrap();
                    let losing = lost
                        .as_mut()
                        .filter(|losing| kind == format!("m.key.verification.{}", losing.kind))?;
                    if losing.nth == 0 {
                        return Some(losing.what);
                    }
                    losing.nth -= 1;
                    (losing.nth == 0).then(|| lost.take().unwrap().what)
                })
                .await;
            let (alice, bob) = server.set_up_alice_and_bob_for_encryption().await;
            let (smaller, larger, other_user) = if one_account {
                let other = server
                    .set_up_new_device_for_encryption(&alice, device_id!("ZZZZ"), vec![])
                    .await;
                (alice, other, Some(bob))
            } else {
                (alice, bob, None)
            };
            let between = Self {
                server,
                sent,
                losing,
                other_user,
                _captures: Box::new(captures),
            };
            (between, Side::new(smaller), Side::new(larger))
        }

        /// Brings a side what was sent to it until now, and a sync with
        /// nothing, as syncs go on in the app: the SDK sends what it queued
        /// again with each.
        async fn bring(&self, to: &Side) {
            self.server
                .sync_back_pending_to_device_messages(self.sent.clone(), &to.client)
                .await;
            self.server.mock_sync().ok_and_run(&to.client, |_| {}).await;
        }

        /// Brings both sides what they send until `reached`.
        async fn until(&self, what: &str, sides: [&Side; 2], reached: impl Fn() -> bool) {
            if let Err(shown) = self.reaches(what, sides, reached).await {
                panic!("{shown}");
            }
        }

        /// `until`, or what the sides show if it was never reached.
        async fn reaches(
            &self,
            what: &str,
            sides: [&Side; 2],
            reached: impl Fn() -> bool,
        ) -> std::result::Result<(), String> {
            for _ in 0..200 {
                for side in sides {
                    self.bring(side).await;
                }
                if reached() {
                    return Ok(());
                }
                sleep(Duration::from_millis(20)).await;
            }
            let shown = sides.map(|side| side.shown().phase);
            Err(format!("never {what}: the sides show {shown:?}"))
        }

        /// `asks` asks the other side, which accepts, and both can pick how
        /// to verify. Gives the ID of the flow.
        async fn agreed(&self, asks: &Side, asked: &Side) -> String {
            let (user_id, device_id) = (asked.client.user_id(), asked.client.device_id());
            let request = asks
                .client
                .encryption()
                .get_device(user_id.unwrap(), device_id.unwrap())
                .await
                .unwrap()
                .expect("the sides know each other")
                .request_verification_with_methods(methods(true))
                .await
                .unwrap();
            asks.verifications.follow(request.clone(), false, true);
            self.bring(asked).await;
            let taken = asked
                .client
                .encryption()
                .get_verification_request(asks.client.user_id().unwrap(), request.flow_id())
                .await
                .expect("the request came");
            asked.verifications.follow(taken.clone(), true, true);
            taken.accept_with_methods(methods(true)).await.unwrap();
            self.until("ready", [asks, asked], || {
                [asks, asked].iter().all(|side| side.shown().can_scan)
            })
            .await;
            request.flow_id().to_owned()
        }
    }

    /// The ways two starts of a comparison can cross: whether the two are
    /// devices of one account, whether the side whose start counts asked,
    /// and whether the start of that side is the first to arrive.
    fn crossings() -> impl Iterator<Item = (bool, bool, bool)> {
        (0..8).map(|n| (n & 1 == 0, n & 2 == 0, n & 4 == 0))
    }

    /// Two devices of one account ask each other before either heard of the
    /// other's request. One request goes on, the other is given up: one
    /// device waits and the other is asked, whichever sent or heard first,
    /// and nothing is accepted before the user accepts it there.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_requests_at_the_same_moment_leave_one() {
        for crossing @ (smaller_sends_first, smaller_hears_first) in
            [(true, true), (true, false), (false, true), (false, false)]
        {
            let (between, smaller, larger) = Between::new(true).await;
            let sides = [&smaller, &larger];
            for side in sides {
                side.verifications.listen(&side.client);
            }
            let asking = if smaller_sends_first {
                [(&smaller, &larger), (&larger, &smaller)]
            } else {
                [(&larger, &smaller), (&smaller, &larger)]
            };
            for (asks, asked) in asking {
                asks.ask(asked, 0).await.unwrap();
            }
            let hearing = if smaller_hears_first {
                [&smaller, &larger]
            } else {
                [&larger, &smaller]
            };
            for side in hearing {
                between.bring(side).await;
            }
            between
                .until(&format!("one request, {crossing:?}"), sides, || {
                    let (waits, asked) = (smaller.shown(), larger.shown());
                    waits.flow_id == asked.flow_id && !waits.incoming && asked.incoming
                })
                .await;
            let flow_id = smaller.shown().flow_id;
            // What the other request still brings changes nothing.
            for side in sides {
                between.bring(side).await;
                assert_eq!(side.shown().flow_id, flow_id, "{crossing:?}");
                assert_eq!(side.shown().phase, VerificationPhase::Requested);
            }

            larger.verifications.accept(&flow_id, true).await.unwrap();
            between
                .until(&format!("ready, {crossing:?}"), sides, || {
                    sides.iter().all(|side| side.shown().can_scan)
                })
                .await;
            smaller.verifications.start_sas(&flow_id).await.unwrap();
            between
                .until(&format!("comparing, {crossing:?}"), sides, || {
                    sides
                        .iter()
                        .all(|side| side.shown().phase == VerificationPhase::Compare)
                })
                .await;
            assert_eq!(smaller.shown().emojis, larger.shown().emojis);
            for side in sides {
                assert!(!side.sas(&flow_id).is_done(), "nobody confirmed yet");
                side.sas(&flow_id).confirm().await.unwrap();
            }
            between
                .until(&format!("done, {crossing:?}"), sides, || {
                    sides.iter().all(|side| side.sas(&flow_id).is_done())
                })
                .await;
        }
    }

    /// The other side asked first, and its request can be read only once this
    /// device asked too, as when its room key comes late: it is the older one
    /// then, and is shown all the same in the place of this device's, which it
    /// ended.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_that_crossed_is_asked_though_it_comes_late() {
        let (between, smaller, larger) = Between::new(true).await;
        let theirs = smaller.ask(&larger, 0).await.unwrap();
        sleep(Duration::from_millis(20)).await;
        let ours = larger.ask(&smaller, 0).await.unwrap();
        assert!(sent_at(&theirs) < sent_at(&ours));
        between.bring(&larger).await;
        assert!(ours.is_cancelled());
        let theirs = larger
            .client
            .encryption()
            .get_verification_request(smaller.client.user_id().unwrap(), theirs.flow_id())
            .await
            .expect("the request came");
        larger
            .verifications
            .follow_announced_request(theirs.clone());
        let shown = larger.shown();
        assert_eq!(shown.flow_id, theirs.flow_id());
        assert!(shown.incoming);
        assert_eq!(shown.phase, VerificationPhase::Requested);
    }

    /// A request that the homeserver did not take is over: the other side
    /// knows nothing of it, and its own request is asked.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_that_was_not_sent_stands_in_no_way() {
        let (between, smaller, larger) = Between::new(true).await;
        for side in [&smaller, &larger] {
            side.verifications.listen(&side.client);
        }
        between.lose(Losing {
            kind: "request",
            nth: 1,
            what: Lost::Message,
        });
        let device = smaller
            .client
            .encryption()
            .get_device(
                larger.client.user_id().unwrap(),
                larger.client.device_id().unwrap(),
            )
            .await
            .unwrap()
            .unwrap();
        let refused = device
            .request_verification_with_methods(methods(true))
            .await;
        assert!(refused.is_err());

        let theirs = larger.ask(&smaller, 0).await.unwrap();
        between
            .until("the other's request", [&smaller, &larger], || {
                let shown = smaller.verifications.state.borrow().clone();
                shown.is_some_and(|shown| shown.flow_id == theirs.flow_id() && shown.incoming)
            })
            .await;
        assert_eq!(smaller.shown().phase, VerificationPhase::Requested);
        assert!(!theirs.is_cancelled());
    }

    /// The other side's request came just before this device's own is made,
    /// shown already or while the user's press was carried out. One of the
    /// two stays shown, the one that goes on, and pressing is no failure.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_made_as_another_comes_leaves_one() {
        for (smaller_presses, shown_when_pressed) in
            [(true, true), (true, false), (false, true), (false, false)]
        {
            let case = format!("{smaller_presses}, {shown_when_pressed}");
            let (between, smaller, larger) = Between::new(true).await;
            let sides = [&smaller, &larger];
            for side in sides {
                side.verifications.listen(&side.client);
            }
            let (presses, other) = if smaller_presses {
                (&smaller, &larger)
            } else {
                (&larger, &smaller)
            };
            let theirs = other.ask(presses, 0).await.unwrap();
            between.bring(presses).await;
            assert_eq!(presses.shown().flow_id, theirs.flow_id(), "{case}");
            assert!(presses.shown().incoming);

            let reserved = if shown_when_pressed {
                presses.verifications.give_up_for(None).await.unwrap()
            } else {
                0
            };
            let ours = presses.ask(other, reserved).await.unwrap();
            let goes_on = if smaller_presses { &ours } else { &theirs };
            assert_eq!(presses.shown().flow_id, goes_on.flow_id(), "{case}");
            between
                .until(&format!("one request, {case}"), sides, || {
                    let (waits, asked) = (smaller.shown(), larger.shown());
                    waits.flow_id == asked.flow_id && !waits.incoming && asked.incoming
                })
                .await;
            assert_eq!(smaller.shown().flow_id, goes_on.flow_id(), "{case}");
            for side in sides {
                assert_eq!(side.shown().phase, VerificationPhase::Requested, "{case}");
            }
        }
    }

    /// Both sides start comparing emoji before either heard of the other's
    /// start, as when both users press it at the same moment. The two starts
    /// become one comparison, whoever asked and whichever start arrives
    /// first: both show the same emoji, and it goes through.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_starts_at_the_same_moment_become_one_comparison() {
        for crossing @ (one_account, smaller_asks, smaller_first) in crossings() {
            let (between, smaller, larger) = Between::new(one_account).await;
            let sides = [&smaller, &larger];
            let flow_id = if smaller_asks {
                between.agreed(&smaller, &larger).await
            } else {
                between.agreed(&larger, &smaller).await
            };

            for side in sides {
                side.verifications.start_sas(&flow_id).await.unwrap();
            }
            if smaller_first {
                between.bring(&larger).await;
                between.bring(&smaller).await;
            } else {
                between.bring(&smaller).await;
                between.bring(&larger).await;
            }
            between
                .until(&format!("comparing, {crossing:?}"), sides, || {
                    sides
                        .iter()
                        .all(|side| side.shown().phase == VerificationPhase::Compare)
                })
                .await;
            assert!(smaller.shown().emojis.is_some());
            assert_eq!(
                smaller.shown().emojis,
                larger.shown().emojis,
                "{crossing:?}"
            );

            for side in sides {
                side.sas(&flow_id).confirm().await.unwrap();
            }
            between
                .until(&format!("done, {crossing:?}"), sides, || {
                    sides.iter().all(|side| side.sas(&flow_id).is_done())
                })
                .await;
        }
    }

    /// A comparison that came of two starts ends for both when either side
    /// cancels it or says that the emoji differ: the side that did has
    /// nothing more to be told, and the other hears why.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_comparison_of_two_starts_ends_for_both() {
        for (n, (one_account, smaller_ends, mismatch)) in crossings().enumerate() {
            let (between, smaller, larger) = Between::new(one_account).await;
            let sides = [&smaller, &larger];
            let flow_id = between.agreed(&smaller, &larger).await;
            for side in sides {
                side.verifications.start_sas(&flow_id).await.unwrap();
            }
            between
                .until("comparing", sides, || {
                    sides
                        .iter()
                        .all(|side| side.shown().phase == VerificationPhase::Compare)
                })
                .await;

            let (ends, other) = if smaller_ends {
                (&smaller, &larger)
            } else {
                (&larger, &smaller)
            };
            let sas = ends.sas(&flow_id);
            if mismatch {
                sas.mismatch().await.unwrap();
            } else {
                sas.cancel().await.unwrap();
            }
            between
                .until(&format!("canceled, {n}"), sides, || {
                    sides
                        .iter()
                        .all(|side| side.shown().phase == VerificationPhase::Cancelled)
                })
                .await;
            let reason = mismatch.then(|| "The emoji or numbers did not match.".to_owned());
            assert!(ends.shown().cancelled_here);
            assert_eq!(ends.shown().cancel_reason, reason);
            assert!(!other.shown().cancelled_here);
            assert_eq!(other.shown().cancel_reason, reason);
            assert!(!other.shown().crossed, "no other device answered");
        }
    }

    /// The other side's start comes while this device's own is still on its
    /// way: it is accepted only once that went out. The other way round, the
    /// other side would take the late start for a second one, and cancel.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_accept_never_overtakes_the_start_it_crossed() {
        let (between, smaller, larger) = Between::new(true).await;
        let sides = [&smaller, &larger];
        let flow_id = between.agreed(&smaller, &larger).await;
        for side in sides {
            side.verifications.start_sas(&flow_id).await.unwrap();
        }
        let handles = larger.verifications.request(&flow_id).unwrap();
        let on_its_way = handles.starting.lock().await;
        between.bring(&larger).await;
        sleep(Duration::from_millis(300)).await;
        assert!(
            matches!(larger.sas(&flow_id).state(), SasState::Started { .. }),
            "the other side's comparison is taken up, and not accepted yet"
        );
        drop(on_its_way);
        between
            .until("comparing", sides, || {
                sides
                    .iter()
                    .all(|side| side.shown().phase == VerificationPhase::Compare)
            })
            .await;
    }

    /// The user presses for emoji just after the other side's start was
    /// taken up, before the dialog changed: that is the comparison asked
    /// for, and no failure.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_start_after_the_other_side_started_is_no_failure() {
        for one_account in [true, false] {
            let (between, smaller, larger) = Between::new(one_account).await;
            let flow_id = between.agreed(&smaller, &larger).await;
            larger.verifications.start_sas(&flow_id).await.unwrap();
            between.bring(&smaller).await;
            smaller.verifications.start_sas(&flow_id).await.unwrap();
            let sides = [&smaller, &larger];
            between
                .until("comparing", sides, || {
                    sides
                        .iter()
                        .all(|side| side.shown().phase == VerificationPhase::Compare)
                })
                .await;
            assert_eq!(smaller.shown().emojis, larger.shown().emojis);
        }
    }

    /// What the user does, and once more, as with Try Again, if it failed.
    async fn act<F: Future<Output = Result<()>>>(
        action: impl Fn() -> F,
    ) -> std::result::Result<(), String> {
        if action().await.is_ok() {
            return Ok(());
        }
        action()
            .await
            .map_err(|error| format!("Try Again fails: {}", error.message))
    }

    /// A verification by emoji from the accept to the end, in which
    /// `losing` is lost. `picks`: both could scan, and the one that was
    /// asked picks emoji; otherwise the one that asked starts by itself.
    async fn verified_losing(losing: Losing, picks: bool) -> std::result::Result<(), String> {
        let (between, asks, asked) = Between::new(true).await;
        let sides = [&asks, &asked];
        let request = asks
            .client
            .encryption()
            .get_device(
                asked.client.user_id().unwrap(),
                asked.client.device_id().unwrap(),
            )
            .await
            .unwrap()
            .unwrap()
            .request_verification_with_methods(methods(picks))
            .await
            .unwrap();
        let flow_id = request.flow_id();
        asks.verifications.follow(request.clone(), false, picks);
        between.bring(&asked).await;
        let taken = asked
            .client
            .encryption()
            .get_verification_request(asks.client.user_id().unwrap(), flow_id)
            .await
            .unwrap();
        asked.verifications.follow(taken, true, picks);

        *between.losing.lock().unwrap() = Some(losing);
        act(|| asked.verifications.accept(flow_id, picks)).await?;
        if picks {
            let choosing = || sides.iter().all(|side| side.shown().can_scan);
            between.reaches("ready", sides, choosing).await?;
            act(|| asked.verifications.start_sas(flow_id)).await?;
        }
        let all = |phase| move |sides: [&Side; 2]| sides.iter().all(|s| s.shown().phase == phase);
        between
            .reaches("comparing", sides, || {
                all(VerificationPhase::Compare)(sides)
            })
            .await?;
        assert_eq!(asks.shown().emojis, asked.shown().emojis);
        act(|| asks.verifications.confirm(flow_id)).await?;
        act(|| asked.verifications.confirm(flow_id)).await?;
        between
            .reaches("done", sides, || {
                sides.iter().all(|side| side.sas(flow_id).is_done())
            })
            .await?;
        assert!(
            between.losing.lock().unwrap().is_none(),
            "{losing:?} was sent"
        );
        Ok(())
    }

    /// Each message of a verification by emoji is lost once, from either
    /// side: the homeserver did not take it, or took it and its answer was
    /// lost. With at most one Try Again where the user is told, both sides
    /// finish.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_message_lost_once_leaves_no_side_waiting() {
        let mut cases = Vec::new();
        for (kind, nth) in [
            ("ready", 1),
            ("start", 1),
            ("accept", 1),
            ("key", 1),
            ("key", 2),
            ("mac", 1),
            ("mac", 2),
            ("done", 1),
            ("done", 2),
        ] {
            for what in [Lost::Message, Lost::Answer] {
                for picks in [true, false] {
                    let losing = Losing { kind, nth, what };
                    cases.push(async move {
                        let how = verified_losing(losing, picks).await.err()?;
                        Some(format!("{losing:?}, picks {picks}: {how}"))
                    });
                }
            }
        }
        // Several at a time: each has a server and two devices of its own.
        let stuck: Vec<_> = stream::iter(cases)
            .buffer_unordered(6)
            .filter_map(future::ready)
            .collect()
            .await;
        assert!(stuck.is_empty(), "{}", stuck.join("\n"));
    }

    impl Between {
        /// How many messages of a kind reached the homeserver and wait for
        /// their device.
        fn waiting(&self, kind: &str) -> usize {
            let sent = self.sent.lock().unwrap();
            sent.values()
                .flat_map(|devices| devices.values())
                .flatten()
                .filter(|event| type_of(event) == format!("m.key.verification.{kind}"))
                .count()
        }

        /// How often a message of a kind was sent, taken or not.
        async fn sends(&self, kind: &str) -> usize {
            let path = format!("sendToDevice/m.key.verification.{kind}");
            let sent = self.server.received_requests().await.unwrap();
            sent.iter()
                .filter(|request| request.url.path().contains(&path))
                .count()
        }

        fn lose(&self, losing: impl Into<Option<Losing>>) {
            *self.losing.lock().unwrap() = losing.into();
        }

        /// Both compare emoji, which the first started.
        async fn comparing(&self, sides: [&Side; 2]) -> String {
            let flow_id = self.agreed(sides[0], sides[1]).await;
            sides[0].verifications.start_sas(&flow_id).await.unwrap();
            self.until("comparing", sides, || {
                sides
                    .iter()
                    .all(|side| side.shown().phase == VerificationPhase::Compare)
            })
            .await;
            flow_id
        }
    }

    fn type_of(event: &Raw<AnyToDeviceEvent>) -> String {
        event.get_field("type").unwrap().unwrap()
    }

    /// The confirmation of one side is unsent when the other side's comes and
    /// does not match: the verification is over for both, and what was
    /// unsent stays so.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nothing_is_sent_once_a_comparison_did_not_match() {
        let (between, a, b) = Between::new(true).await;
        let flow_id = between.comparing([&a, &b]).await;
        b.sas(&flow_id).confirm().await.unwrap();
        between.lose(Losing {
            kind: "mac",
            nth: 1,
            what: Lost::Message,
        });
        a.sas(&flow_id).confirm().await.unwrap_err();
        for event in between
            .sent
            .lock()
            .unwrap()
            .values_mut()
            .flat_map(|devices| devices.values_mut())
            .flatten()
        {
            if type_of(event) == "m.key.verification.mac" {
                let mut other: serde_json::Value = event.deserialize_as_unchecked().unwrap();
                other["content"]["keys"] = json!("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
                *event = serde_json::from_value(other).unwrap();
            }
        }
        between.bring(&a).await;

        assert!(a.sas(&flow_id).is_cancelled());
        assert_eq!(between.waiting("mac"), 0);
        assert!(!a.resend(&flow_id).await.unwrap());
        assert_eq!(between.waiting("mac"), 0);
        let request = a.verifications.request(&flow_id).unwrap().request;
        assert!(request.is_cancelled(), "the request ends with it");
        between
            .until("canceled", [&a, &b], || {
                [&a, &b]
                    .iter()
                    .all(|side| side.shown().phase == VerificationPhase::Cancelled)
            })
            .await;
    }

    /// A request that comes again after it was canceled here is a new one:
    /// it gets its own answer, and none the first one had to send.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_request_that_comes_again_gets_its_own_answer_alone() {
        let (between, a, b) = Between::new(true).await;
        let request = a
            .client
            .encryption()
            .get_device(b.client.user_id().unwrap(), b.client.device_id().unwrap())
            .await
            .unwrap()
            .unwrap()
            .request_verification_with_methods(methods(false))
            .await
            .unwrap();
        let again = between.sent.lock().unwrap().clone();
        between.bring(&b).await;
        let taken = || async {
            b.client
                .encryption()
                .get_verification_request(a.client.user_id().unwrap(), request.flow_id())
                .await
                .unwrap()
        };
        let first = taken().await;
        between.lose(Losing {
            kind: "ready",
            nth: 1,
            what: Lost::Message,
        });
        first.accept_with_methods(methods(false)).await.unwrap_err();
        first.cancel().await.unwrap();
        for _ in 0..3 {
            between.bring(&b).await;
        }

        *between.sent.lock().unwrap() = again;
        between.bring(&b).await;
        let second = taken().await;
        assert!(!second.is_cancelled());
        second.accept_with_methods(methods(false)).await.unwrap();
        assert_eq!(between.waiting("ready"), 1);
        // Nor does the first one touch what the second has to send.
        assert!(!first.send_unsent().await.unwrap());
    }

    /// The word of the side that showed the code does not get through: Try
    /// Again sends it, and both finish.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_confirmation_of_a_scan_can_be_tried_again() {
        let (between, a, b) = Between::new(false).await;
        for side in [&a, &b] {
            let encryption = side.client.encryption();
            encryption.bootstrap_cross_signing(None).await.unwrap();
        }
        for (side, other) in [(&a, &b), (&b, &a)] {
            let other = other.client.user_id().unwrap();
            let encryption = side.client.encryption();
            assert!(
                encryption
                    .request_user_identity(other)
                    .await
                    .unwrap()
                    .is_some()
            );
        }
        let flow_id = between.agreed(&a, &b).await;
        let code = || a.verifications.request(&flow_id).unwrap().qr;
        between.until("a code", [&a, &b], || code().is_some()).await;
        let shown = code().unwrap();
        let data = QrVerificationData::from_bytes(shown.to_bytes().unwrap()).unwrap();
        let scans = b.verifications.request(&flow_id).unwrap().request;
        let scanned = scans.scan_qr_code(data).await.unwrap().expect("taken");
        between
            .until("scanned", [&a, &b], || {
                a.shown().phase == VerificationPhase::Compare
            })
            .await;

        between.lose(Losing {
            kind: "done",
            nth: 0,
            what: Lost::Failed,
        });
        a.verifications.confirm(&flow_id).await.unwrap_err();
        between.lose(None);
        a.verifications.confirm(&flow_id).await.unwrap();
        between
            .until("done", [&a, &b], || shown.is_done() && scanned.is_done())
            .await;
    }

    /// The start went out by itself just before the user tries again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_start_that_went_out_meanwhile_is_no_failure() {
        let (between, a, b) = Between::new(true).await;
        let flow_id = between.agreed(&a, &b).await;
        between.lose(Losing {
            kind: "start",
            nth: 0,
            what: Lost::Failed,
        });
        a.verifications.start_sas(&flow_id).await.unwrap_err();
        between.lose(None);
        let _ = a.resend(&flow_id).await.unwrap();
        a.verifications.start_sas(&flow_id).await.unwrap();
        assert_eq!(between.waiting("start"), 1);
    }

    /// A message the homeserver refuses at first and then takes: both sides
    /// finish.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_refused_for_a_moment_ends_nothing() {
        let (between, a, b) = Between::new(true).await;
        let flow_id = between.comparing([&a, &b]).await;
        between.lose(Losing {
            kind: "mac",
            nth: 0,
            what: Lost::Message,
        });
        a.verifications.confirm(&flow_id).await.unwrap_err();
        assert_eq!(between.sends("mac").await, 3);
        between.lose(None);
        b.verifications.confirm(&flow_id).await.unwrap();
        let (ours, theirs) = (a.sas(&flow_id), b.sas(&flow_id));
        between
            .until("done", [&a, &b], || ours.is_done() && theirs.is_done())
            .await;
    }

    /// The keys to compare, which the sync sends, are refused for good: the
    /// verification ends on both sides, and they are not sent any more.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn keys_refused_for_good_end_the_verification() {
        let (between, a, b) = Between::new(true).await;
        let flow_id = between.agreed(&a, &b).await;
        between.lose(Losing {
            kind: "key",
            nth: 0,
            what: Lost::Message,
        });
        a.verifications.start_sas(&flow_id).await.unwrap();
        let ended = || {
            [&a, &b]
                .iter()
                .all(|side| side.shown().phase == VerificationPhase::Cancelled)
        };
        for _ in 0..60 {
            between.bring(&a).await;
            between.bring(&b).await;
            if ended() {
                break;
            }
            sleep(Duration::from_millis(500)).await;
        }
        assert!(ended());
        let said = "Your homeserver didn’t accept a verification message.";
        for side in [&a, &b] {
            assert_eq!(side.shown().cancel_reason.as_deref(), Some(said));
        }
        let sends = between.sends("key").await;
        for _ in 0..3 {
            between.bring(&a).await;
            between.bring(&b).await;
        }
        assert_eq!(between.sends("key").await, sends);
    }

    /// The answer to a request goes out with the comparison the user starts:
    /// the request is not asked again by the next run.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_sent_with_the_start_settles_the_request() {
        let (between, a, b) = Between::new(true).await;
        let ours = asked(&between, &a.client, &b).await;
        a.verifications.follow(ours.clone(), false, false);
        let flow_id = ours.flow_id();
        let come = b
            .client
            .encryption()
            .get_verification_request(a.client.user_id().unwrap(), flow_id)
            .await
            .unwrap();
        b.verifications.follow(come, true, true);
        let content = serde_json::from_value(json!({
            "from_device": a.client.device_id(), "methods": ["m.sas.v1"],
            "timestamp": MilliSecondsSinceUnixEpoch::now(), "transaction_id": flow_id,
        }))
        .unwrap();
        b.verifications
            .take_device_request(&b.client, &content)
            .await;
        let kept = || b.verifications.pending.lock().unwrap().is_some();
        assert!(kept());

        between.lose(Losing {
            kind: "ready",
            nth: 0,
            what: Lost::Failed,
        });
        b.verifications.accept(flow_id, true).await.unwrap_err();
        // What goes on sending is held back.
        let insisting = b.verifications.request(flow_id).unwrap().insisting;
        let _pause = insisting.lock().await;
        assert!(kept());
        between.lose(None);
        b.verifications.start_sas(flow_id).await.unwrap();
        for _ in 0..50 {
            if !kept() {
                return;
            }
            sleep(Duration::from_millis(20)).await;
        }
        panic!("the request is still kept");
    }

    /// A message the homeserver refuses for good is tried for a while, and
    /// then the verification ends, which the other side hears.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_refused_for_good_ends_the_verification() {
        let (between, a, b) = Between::new(true).await;
        let flow_id = between.comparing([&a, &b]).await;
        between.lose(Losing {
            kind: "mac",
            nth: 0,
            what: Lost::Message,
        });
        a.verifications.confirm(&flow_id).await.unwrap_err();
        sleep(Duration::from_secs(15)).await;
        let sends = between.sends("mac").await;
        assert!((4..=12).contains(&sends), "{sends} sends");
        between
            .until("canceled", [&a, &b], || {
                [&a, &b]
                    .iter()
                    .all(|side| side.shown().phase == VerificationPhase::Cancelled)
            })
            .await;
        let said = "Your homeserver didn’t accept a verification message.";
        assert_eq!(a.shown().cancel_reason.as_deref(), Some(said));
        assert!(!b.shown().cancelled_here);
    }

    /// The user turns to another verification while the last message of the
    /// one before is unsent: it goes out all the same.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_last_message_goes_out_beside_another_verification() {
        for turns in [false, true] {
            let (between, a, b) = Between::new(true).await;
            let flow_id = between.comparing([&a, &b]).await;
            b.verifications.confirm(&flow_id).await.unwrap();
            between.bring(&a).await;
            // What goes on sending waits until this is let go.
            let insisting = a
                .verifications
                .flow
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .insisting
                .clone();
            let pause = insisting.lock().await;
            between.lose(Losing {
                kind: "done",
                nth: 0,
                what: Lost::Failed,
            });
            a.verifications.confirm(&flow_id).await.unwrap_err();
            between.lose(None);
            let (ours, theirs) = (a.sas(&flow_id), b.sas(&flow_id));
            between
                .until("done here", [&a, &b], || ours.is_done())
                .await;
            assert!(!theirs.is_done());
            if turns {
                let next = a
                    .client
                    .encryption()
                    .get_device(b.client.user_id().unwrap(), b.client.device_id().unwrap())
                    .await
                    .unwrap()
                    .unwrap()
                    .request_verification_with_methods(methods(false))
                    .await
                    .unwrap();
                a.verifications.follow(next, false, false);
                // It is another device's to answer.
                between.sent.lock().unwrap().clear();
            }
            drop(pause);
            for _ in 0..50 {
                between.bring(&b).await;
                sleep(Duration::from_millis(20)).await;
            }
            assert!(theirs.is_done(), "another verification: {turns}");
        }
    }

    /// How often a message is sent at most that fails each time in a way that
    /// may pass: as long as a verification can take, ever more seldom.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_that_fails_for_now_is_sent_a_bounded_number_of_times() {
        let sends = [Lost::Failed, Lost::Limited].map(async |what| {
            let (between, a, b) = Between::new(true).await;
            let flow_id = between.agreed(&a, &b).await;
            between.lose(Losing {
                kind: "start",
                nth: 0,
                what,
            });
            a.verifications.start_sas(&flow_id).await.unwrap_err();
            // All the pauses after one another, in the tests' time.
            sleep(INSIST * 1000).await;
            between.sends("start").await
        });
        assert_eq!(future::join_all(sends).await, [30, 30]);
    }

    /// Which failures end a verification, and how long the others are met
    /// with another send.
    #[test]
    fn only_an_answer_that_stays_the_same_ends_a_verification() {
        use matrix_sdk::{
            HttpError, RumaApiError,
            ruma::api::{EndpointError, error::FromHttpResponseError},
        };

        let answered = |status: u16, body: &'static [u8]| {
            let response = matrix_sdk::ruma::exports::http::Response::builder()
                .status(status)
                .body(body)
                .unwrap();
            let error = FromHttpResponseError::Server(RumaApiError::from_http_response(response));
            matrix_sdk::Error::Http(Box::new(HttpError::Api(Box::new(error))))
        };
        let refusal = br#"{"errcode":"M_FORBIDDEN","error":"no"}"#;
        assert!(is_refusal(&answered(403, refusal)));
        let unknown = br#"{"errcode":"M_UNRECOGNIZED","error":"no"}"#;
        assert!(is_refusal(&answered(404, unknown)));
        assert!(!is_refusal(&answered(403, b"<!DOCTYPE html><html>")));
        for status in [429, 500, 502, 503, 504] {
            assert!(!is_refusal(&answered(status, refusal)), "{status}");
        }
        assert!(!is_refusal(&matrix_sdk::Error::NoOlmMachine));

        assert_eq!(insist_pauses().count(), 27);
        let lifetime = u32::try_from(REQUEST_LIFETIME / 1000).unwrap();
        assert!((lifetime..lifetime + 30).contains(&insist_pauses().sum::<u32>()));
    }

    /// A request from `from` to the device of `to`, which has come.
    async fn asked(between: &Between, from: &Client, to: &Side) -> VerificationRequest {
        let request = from
            .encryption()
            .get_device(to.client.user_id().unwrap(), to.client.device_id().unwrap())
            .await
            .unwrap()
            .unwrap()
            .request_verification_with_methods(methods(false))
            .await
            .unwrap();
        between.bring(to).await;
        request
    }

    /// From device to device only the account's own devices ask: a request of
    /// another user that comes so is not shown, and nobody is told.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_own_devices_ask_from_device_to_device() {
        let (between, a, b) = Between::new(true).await;
        a.verifications.listen(&a.client);
        let (following, client) = (a.verifications.clone(), a.client.clone());
        let following = spawn(async move { following.follow_announced(&client).await });
        sleep(Duration::from_millis(100)).await;

        let other = between.other_user.clone().unwrap();
        let theirs = asked(&between, &other, &a).await;
        sleep(ANNOUNCED_SETTLE + Duration::from_millis(500)).await;
        assert!(a.verifications.state.borrow().is_none());
        let known = a
            .client
            .encryption()
            .get_verification_request(theirs.own_user_id(), theirs.flow_id())
            .await;
        assert!(known.is_none());
        assert_eq!(between.sends("cancel").await, 0);

        let ours = asked(&between, &b.client, &a).await;
        assert_eq!(a.shown().flow_id, ours.flow_id());
        following.abort();
    }

    /// Another user asks while the account's own devices verify each other:
    /// that goes on, and they are asked about after it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn another_user_is_asked_about_after_own_devices() {
        let (between, a, b) = Between::new(true).await;
        let other = between.other_user.clone().unwrap();
        let ours = asked(&between, &a.client, &b).await;
        a.verifications.follow(ours.clone(), false, false);
        let theirs = asked(&between, &other, &a).await;
        let come = a
            .client
            .encryption()
            .get_verification_request(theirs.own_user_id(), theirs.flow_id())
            .await
            .unwrap();
        a.verifications.follow(come, true, false);
        sleep(Duration::from_millis(300)).await;
        assert_eq!(a.shown().flow_id, ours.flow_id());
        assert!(!ours.is_cancelled());

        ours.cancel().await.unwrap();
        between
            .until("asked", [&a, &b], || a.shown().flow_id == theirs.flow_id())
            .await;
        assert_eq!(a.shown().phase, VerificationPhase::Requested);
    }

    /// What a user asks in a direct chat is shown, unless they are ignored or
    /// the account left the chat meanwhile.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_user_asks_in_a_chat_the_account_is_in() {
        use matrix_sdk::ruma::events::GlobalAccountDataEventType;

        for (ignored, left) in [(false, false), (true, false), (false, true)] {
            let (between, a, _) = Between::new(true).await;
            let other = between.other_user.clone().unwrap();
            let (own, theirs) = (a.client.user_id().unwrap(), other.user_id().unwrap());
            let room_id = room_id!("!direct:example.org");
            let members: Vec<serde_json::Value> = [own, theirs]
                .into_iter()
                .map(|user| {
                    json!({
                        "type": "m.room.member", "event_id": format!("${}", user.localpart()),
                        "room_id": room_id, "sender": user, "state_key": user,
                        "origin_server_ts": 1,
                        "content": { "membership": "join" },
                    })
                })
                .collect();
            let server = &between.server;
            server
                .mock_room_state_encryption()
                .expect_any_access_token()
                .plain()
                .mount()
                .await;
            let all = members
                .iter()
                .map(|member| serde_json::from_value(member.clone()).unwrap());
            server.mock_get_members().ok(all.collect()).mount().await;
            let room = crate::account::fake::sync_joined_room(server, &a.client, room_id).await;
            if ignored {
                let mut changes = matrix_sdk_base::StateChanges::default();
                let list = json!({
                    "type": "m.ignored_user_list",
                    "content": { "ignored_users": { theirs.as_str(): {} } },
                });
                changes.account_data.insert(
                    GlobalAccountDataEventType::IgnoredUserList,
                    Raw::new(&list).unwrap().cast_unchecked(),
                );
                let store = a.client.state_store();
                store.save_changes(&changes).await.unwrap();
            }

            let event = json!({
                "type": "m.room.message", "event_id": "$asked", "sender": theirs,
                "origin_server_ts": MilliSecondsSinceUnixEpoch::now(),
                "content": {
                    "msgtype": "m.key.verification.request", "body": "Verify?",
                    "from_device": other.device_id(), "methods": ["m.sas.v1"], "to": own,
                },
            });
            let taken: AnySyncMessageLikeEvent = serde_json::from_value(event.clone()).unwrap();
            let encryption = a.client.encryption();
            encryption
                .receive_room_verification_event(room_id, &taken, None)
                .await
                .unwrap();
            let known = || encryption.get_verification_request(theirs, "$asked");
            assert!(known().await.is_some());
            let event: OriginalSyncRoomMessageEvent = serde_json::from_value(event).unwrap();
            if left {
                let leaving = server.mock_room_leave().expect_any_access_token();
                leaving.ok(room_id).mount().await;
                room.leave().await.unwrap();
            }
            let taken = a.verifications.take_room_request(&a.client, &event).await;
            assert_eq!(taken, !left, "after another join it can come again");
            let asked = !ignored && !left;
            assert_eq!(a.verifications.state.borrow().is_some(), asked);
            assert_eq!(known().await.is_some(), asked);

            if asked {
                // The account leaves before the user accepts: nothing waits
                // for the other side.
                let leaving = server.mock_room_leave().expect_any_access_token();
                leaving.ok(room_id).mount().await;
                room.leave().await.unwrap();
                a.verifications.accept("$asked", false).await.unwrap_err();
                for _ in 0..50 {
                    if a.shown().phase == VerificationPhase::Cancelled {
                        break;
                    }
                    sleep(Duration::from_millis(20)).await;
                }
                assert_eq!(a.shown().phase, VerificationPhase::Cancelled);
            }
        }
    }

    /// The flow IDs of the oldest verifications make room.
    #[test]
    fn so_many_flow_ids_are_kept() {
        let mut ids = FlowIds::default();
        let key = |n: usize| {
            (
                format!("flow{n}"),
                user_id!("@bob:example.org").to_owned(),
                None,
            )
        };
        for n in 0..FLOW_IDS + 5 {
            assert!(ids.claim(key(n)));
        }
        assert_eq!((ids.of.len(), ids.order.len()), (FLOW_IDS, FLOW_IDS));
    }
}
