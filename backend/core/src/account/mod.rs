//! One account: its SDK client, its sync, and the streams and commands that
//! act on it. On the web each account runs in a worker of its own; on native
//! hosts every account lives in the same process.

mod arranged;
mod auth;
#[cfg(all(test, not(target_family = "wasm")))]
pub(crate) use auth::store_config;
#[cfg(not(target_family = "wasm"))]
mod back;
mod backup;
mod blocked_mentions;
mod brief;
mod cache;
mod call;
mod call_bridge;
mod call_members;
mod call_scope;
mod carry;
#[cfg(not(target_family = "wasm"))]
mod catch_up;
mod crypto;
mod deactivate;
mod devices;
#[cfg(not(target_family = "wasm"))]
mod download;
mod early_callers;
mod elsewhere;
mod emoji;
#[cfg(not(target_family = "wasm"))]
pub(crate) mod notification_avatars;
mod notification_text;
#[cfg(not(target_family = "wasm"))]
pub use download::{Budget, MediaDownload, Session, Within};
pub use notification_text::cut_text;
#[cfg(feature = "own-calls")]
mod call_servers;
#[cfg(feature = "own-calls")]
mod call_services;
#[cfg(test)]
mod fake;
#[cfg(all(test, not(target_family = "wasm")))]
mod first_answers;
mod first_screen;
mod gaps;
mod joined;
mod kept;
mod key_wakes;
mod ledger;
#[cfg(not(target_family = "wasm"))]
mod loopback;
mod matching;
mod media;
mod members_told;
mod membership;
mod mentions;
mod notifications;
#[cfg(feature = "own-calls")]
pub mod own_call;
#[cfg(feature = "own-calls")]
mod own_call_hands;
#[cfg(feature = "own-calls")]
mod own_call_ring;
mod people;
mod pins;
mod placement;
mod power;
#[cfg(not(target_family = "wasm"))]
mod prefetch;
#[cfg(not(target_family = "wasm"))]
mod prefetch_gaps;
#[cfg(not(target_family = "wasm"))]
mod prefetch_links;
mod presence;
pub use presence::set_in_background;
pub use stall::came_back;
mod held_history;
mod profile;
pub(crate) mod pushed;
#[cfg(not(target_family = "wasm"))]
pub(crate) mod pushers;
mod qr;
mod raw;
mod readers;
mod recency;
mod reconcile;
mod refused;
mod replaced;
mod replies;
mod rings;
mod room;
mod rooms;
pub(crate) mod search;
mod send_queue;
mod session;
mod settings;
mod spaces;
mod spoilers;
mod stall;
mod threads;
mod timeline;
mod typers;
mod typing;
mod uia;
mod unread;
mod verification;
mod walks;
mod warm;
mod web_page;

#[cfg(all(test, debug_assertions, target_arch = "x86_64", target_os = "linux"))]
mod frames;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    AccountArrange, AccountDeactivate, AccountDeletionCheck, AccountFinishDeletion,
    AccountListData, AccountNotePageDeletion, AccountSetData, AuthDiscover, AuthLoginPassword,
    AuthLoginQr, AuthLoginSso, AuthLoginToken, AuthLogout, AuthQrCancel, AuthQrCheckCode,
    AuthRegister, AuthRegisterFlows, AuthResetPassword, AuthSsoUrl, BackendError, CallDecline,
    CallFromWidget, CallTransports, Command, CryptoBackupDeletionPlan, CryptoBackupInfo,
    CryptoCancelReset, CryptoChangeRecoveryKey, CryptoDeleteBackup, CryptoDropRecoveryKey,
    CryptoEnableRecovery, CryptoExportKeys, CryptoImportKeys, CryptoKeepRecoveryKey, CryptoRecover,
    CryptoRequestDeviceVerification, CryptoResetIdentity, CryptoRestoreBackup, CryptoSetUpBackup,
    CryptoStagedRecoveryKey, DevicesDelete, DevicesLink, DevicesLinkCancel, DevicesLinkCheckCode,
    DevicesLinkSupport, DevicesRename, EmojiImportUsage, ErrorCode, EventDecryptionInfo,
    EventItemGet, EventRaw, HomeserverFeaturesOf, MediaCancelUpload, MediaUpload, NotificationsAck,
    NotificationsCanDeliver, NotificationsInFront, NotificationsList, NotificationsLocal,
    NotificationsMuteRoom, NotificationsSetBlockedMention, NotificationsSetRules,
    NotificationsStillUnread, ProfileSetAvatar, ProfileSetDisplayName, RawRequest, Request,
    RoomBan, RoomCheckMembership, RoomCreate, RoomDropTyping, RoomEventAt, RoomForget,
    RoomGetState, RoomGetStates, RoomInvite, RoomJoin, RoomKick, RoomLeave, RoomLoadDeparted,
    RoomMarkRead, RoomMention, RoomMentionNames, RoomMentions, RoomMentionsLoaded,
    RoomPrepareToEncrypt, RoomSetPinned, RoomSetState, RoomSetTyping, RoomShareHistory,
    RoomStopMentions, RoomUnban, RoomVia, RoomWarm, RoomsMarkRead, SearchCount, SearchEmoji,
    SearchForgetRoom, SearchMessage, SearchMessages, SearchPickRoom, SearchReset,
    SearchSetIndexing, SearchSuggest, SettingsChoose, SettingsOffer, SettingsSet, Subscribe,
    ThreadsMore, TimelineCancel, TimelineCancelEdit, TimelineEdit, TimelineFillGap,
    TimelineMarkRead, TimelinePaginate, TimelineReact, TimelineRedact, TimelineRetry, TimelineSend,
    TimelineSendAttachment, TimelineSendConfirmed, UserGiveUpVerification, UserIgnore,
    UserNamesShared, UserRoomsOf, UserUnignore, UserVerificationOf, VerificationAccept,
    VerificationCancel, VerificationConfirm, VerificationRequest, VerificationRequestUser,
    VerificationScan, VerificationStartSas,
    accounts::{AccountPhase, AccountSummary, Attention, UnreadTotals},
    envelope::Down,
    media::UploadProgress,
    session::SyncState,
};
use eyeball::{SharedObservable, Subscriber};
use futures_util::{
    future::{Either, select},
    pin_mut,
};
use matrix_sdk::{
    BoxFuture, Client, TransmissionProgress,
    executor::{JoinHandle, spawn},
    ruma::{OwnedRoomId, OwnedUserId, RoomId},
};
use matrix_sdk_ui::sync_service::{State as ServiceState, SyncService};
use serde_json::Value;
use tokio::sync::watch;

use crate::{
    conn::{Asker, Beat, Connection, Emitter, awake, to_json, watched},
    error::Result,
    host::Host,
};

pub use crate::app::{
    Cleanup, CleanupOp, DeletionChange, DeletionHow, Ends, stored_cleanup, stored_deletion,
};
pub use auth::{
    end_unended, erase, has_unended, held_by_other, located, purge_unsafe_notes,
    stored_never_reached, stranded_key,
};
pub(crate) use auth::{install_takeover, staged_recovery_proof};

/// What an account needs from the registry that lists it: the registry
/// decides which slot an MXID names, and names one slot at most.
#[cfg_attr(target_family = "wasm", matrix_sdk::async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), matrix_sdk::async_trait)]
pub trait Claims: matrix_sdk::SendOutsideWasm + matrix_sdk::SyncOutsideWasm + 'static {
    /// Records that `slot` is signed in as `user_id`, for the login
    /// `attempt`; or, when another account on this device is that user and
    /// signed in, records nothing and names it. Fails `conflict` when that
    /// account is being removed or signed out.
    async fn claim(&self, slot: &str, user_id: &str, attempt: &str) -> Result<Claim>;

    /// Gives the slot's user up: the slot is a blank login again. With an
    /// `attempt`, only if the claim is still that login's.
    async fn release(&self, slot: &str, attempt: Option<&str>) -> Result<()>;

    /// Records the cleanup of the slot's sign-in before anything of it is
    /// changed (see `AppBackend::begin_cleanup`), and returns the cleanup in
    /// force. On failure nothing was recorded.
    async fn begin_cleanup(&self, slot: &str, cleanup: Cleanup) -> Result<Cleanup>;

    /// Ends the slot's cleanup of `cleanup`'s sign-in, once everything of it
    /// is gone: the slot is a blank login again, or gone.
    async fn finish_cleanup(&self, slot: &str, cleanup: &Cleanup) -> Result<()>;

    /// The slot's recorded cleanup is no longer under way: the account did
    /// its part, and the rest waits for the removal that finishes it (the
    /// deletion of an account, `account.deactivate`). Screens then offer
    /// to finish it instead of waiting.
    async fn cleanup_stopped(&self, _slot: &str) {}

    /// Records a change to the deletion of the slot's sign-in on its
    /// homeserver (see `AppBackend::deletion`). `Asked` fails, and nothing
    /// was recorded, when the registry cannot store it or the slot no longer
    /// runs that sign-in.
    async fn deletion(&self, _slot: &str, _change: DeletionChange) -> Result<()> {
        Ok(())
    }
}

/// What a login's claim on its user came to.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Claim {
    /// The slot is the user's.
    Made,
    /// The same user authenticated on a recovery attempt. Its session
    /// stays staged until the sign-in flow confirms the handoff.
    RecoveryStaged(dirac_protocol::accounts::ResumeLogin),
    /// Another account on this device is the user, signed in: the login
    /// switches to it, and its own session is not used.
    Existing { device_id: Option<String> },
}

/// Whether an account may still start, and if not, why.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Closing {
    Open,
    /// The process is exiting: what is stored stays for the next run.
    ShutDown,
    /// The account is being removed: nothing of it is to stay.
    Removed,
}

/// Whether a request that may make a session is out (see `unless_closing`).
struct Asking {
    out: watch::Sender<bool>,
    /// Sends it, and nothing that is to go on after a removal.
    client: Client,
}

/// How long a removal waits for the answer to a request that may make a
/// session: past the request's own limit.
const MADE_PATIENCE: Duration = Duration::from_secs(45);

impl Asking {
    fn new(client: &Client) -> Self {
        Self {
            out: watch::channel(false).0,
            client: client.clone(),
        }
    }

    /// Sends `request`, which is out until it is answered.
    async fn answered<T>(&self, request: impl std::future::Future<Output = T>) -> T {
        self.out.send_replace(true);
        let answer = request.await;
        self.out.send_replace(false);
        answer
    }
}

impl Closing {
    fn error(self) -> Option<BackendError> {
        match self {
            Closing::Open => None,
            Closing::ShutDown => Some(BackendError::new(
                ErrorCode::Cancelled,
                "the account was shut down",
            )),
            Closing::Removed => Some(BackendError::new(
                ErrorCode::Cancelled,
                "the account is being removed",
            )),
        }
    }
}

/// What an account is doing, as the rest of the backend waits on it.
#[derive(Clone)]
enum Phase {
    /// Looking for a stored session.
    Starting,
    /// No session: waiting for a login.
    NoSession,
    Active(Arc<Active>),
    /// The stored session could not be restored.
    Failed(String),
}

/// The session a command, a stream or a media read was accepted on, fixed
/// at acceptance, before anything is queued, read or spawned: it runs on
/// that session or not at all, never on one that started since.
#[derive(Clone)]
pub(crate) enum Bound {
    /// Accepted while this session ran.
    Session(std::sync::Weak<Active>),
    /// Accepted while the stored session was being restored: it runs on
    /// what that restore activates, and on nothing else. With the sign-in
    /// the UI named, only if it is that one.
    Restore(Option<String>),
    /// Accepted with no session it may run on: refused with this.
    Refused(BackendError),
}

/// A command or stream that named a sign-in that is over, or ran past the
/// end of the session it was accepted on.
fn signed_out() -> BackendError {
    BackendError::new(ErrorCode::Cancelled, "the account was signed out")
}

/// What an upload stopped by the homeserver's refusal of the session answers:
/// the refusal itself, as a request of that session met it.
fn upload_refused() -> BackendError {
    BackendError {
        code: ErrorCode::Matrix,
        message: "the session ended while the file was uploading".to_owned(),
        matrix: Some(dirac_protocol::common::MatrixErrorInfo {
            errcode: "M_UNKNOWN_TOKEN".to_owned(),
            status: 401,
            retry_after_ms: None,
        }),
    }
}

/// A logged-in account.
/// Fetched room state by room and type, with the time it was fetched.
/// State of one type the sync leaves out, by room: when it was fetched, the
/// events, and whether the homeserver's answer named the room at all.
pub(crate) type StateCache =
    std::collections::HashMap<(OwnedRoomId, String), (u64, Vec<serde_json::Value>, bool)>;

pub(crate) struct Active {
    pub client: Client,
    pub sync: Arc<SyncService>,
    pub room_list: matrix_sdk_ui::room_list_service::RoomList,
    pub user_id: OwnedUserId,
    /// The sign-in this session is: a random ID minted when the homeserver
    /// handed the session out, which names it in the registry and in
    /// everything stored for it.
    pub sign_in: String,
    /// The name of the sign-in's stores; None for the slot's own location,
    /// of a session from before each sign-in had stores of its own.
    pub stores: Option<String>,
    /// Restored from the stored session when the account started, as
    /// opposed to a login of this run: what a command accepted during the
    /// restore may run on (`Bound::Restore`).
    pub restored: bool,
    pub timelines: timeline::Timelines,
    pub notifications: notifications::Feed,
    /// Told when a command changed the account's devices.
    pub devices_changed: tokio::sync::broadcast::Sender<()>,
    /// The last list of devices read in this sign-in, trust included,
    /// across subscriptions: what a new `devices` subscription shows as
    /// `Checking` until it has read the list again.
    pub device_descriptions: std::sync::Mutex<Vec<dirac_protocol::devices::Device>>,
    /// The account's devices that have or had encryption keys, as the last
    /// answers about them said: a query that failed says nothing of it.
    pub devices_with_keys: std::sync::Mutex<std::collections::HashSet<String>>,
    /// The last read of this device's verification in this sign-in, across
    /// subscriptions: what a new `session` subscription shows, marked as
    /// being checked again, until its own read answers.
    pub session_trust: std::sync::Mutex<session::SessionTrust>,
    /// The state events this device set, as the homeserver will send them.
    pub state_sent: tokio::sync::broadcast::Sender<(OwnedRoomId, serde_json::Value)>,
    /// The account data this device wrote and the homeserver took: room
    /// (none for global), type and content.
    pub account_data_written:
        tokio::sync::broadcast::Sender<(Option<OwnedRoomId>, String, serde_json::Value)>,
    /// State the sync does not carry, as the homeserver last said, with when.
    pub state_cache: Mutex<StateCache>,
    /// How often each room's sync changed or skipped something of that.
    pub states_moved: Mutex<HashMap<OwnedRoomId, u64>>,
    pub verifications: Arc<verification::Verifications>,
    /// The sign-in of another device with a QR code.
    qr: Arc<qr::QrLogins>,
    /// This device's rules for unread counts, composed with the account's
    /// blocked-mentions list.
    pub unread_rules: watch::Sender<Arc<unread::Rules>>,
    /// Serializes updates to `unread_rules` from local rule edits and
    /// account-synced blocked-mentions changes so neither can overwrite the
    /// other.
    pub rules_lock: std::sync::Mutex<u64>,
    /// Account-synced list of users blocked from triggering mentions.
    pub blocked_mentions: Arc<blocked_mentions::BlockedMentionsStore>,
    /// Each room's unread state, counted in one place for every consumer.
    pub book: Arc<ledger::Book>,
    /// Held while the account's identity is reset, or recovery set up or
    /// changed.
    pub resetting: tokio::sync::Mutex<()>,
    /// True while a reset's new identity is in place and its recovery is not
    /// set up yet: recovery reads as not set up then.
    pub reset_unfinished: SharedObservable<bool>,
    /// Where the recorded identity reset stands, and which reset it is, see
    /// `Session::reset_progress` and `Session::reset_id`: one value, so that
    /// a snapshot never pairs one reset's progress with another's ID.
    pub reset: SharedObservable<Option<(dirac_protocol::session::ResetProgress, u64)>>,
    /// See `Session::identity_replaced`.
    pub identity_replaced: SharedObservable<bool>,
    /// See `Session::identity_damaged`.
    pub identity_damaged: SharedObservable<bool>,
    /// See `Session::identity_missing`.
    pub identity_missing: SharedObservable<bool>,
    /// See `Session::dropped`.
    pub dropped: SharedObservable<Vec<dirac_protocol::session::DroppedSend>>,
    /// What the user did that the homeserver has not taken yet.
    pub kept: Arc<kept::Kept>,
    /// The changes of the rooms' pinned messages under way.
    pub pins: pins::Pins,
    /// The lists the user arranges, with the moves under way.
    pub arranged: Arc<arranged::Arranged>,
    /// The last complete answer of the homeserver about the account's own
    /// keys, from any of this backend's key queries, and the ticket of the
    /// query it answered: an answer that contradicts this device's own keys
    /// withdraws its verification, see `Active::own_device_verification()`.
    pub served_own_keys: std::sync::Mutex<devices::OwnKeysEvidence>,
    pub served_own_keys_answers: SharedObservable<u64>,
    /// Counts the user's looks at the account's security and acts there,
    /// see `Active::looked_at_keys`.
    pub key_looks: SharedObservable<u64>,
    /// Numbers the account's own-key queries in the order they are sent,
    /// see `Active::ask_own_keys()`.
    pub own_keys_tickets: std::sync::atomic::AtomicU64,
    /// What the homeserver last answered in this session about the identity
    /// provider that manages the account's devices (`Some(None)`: none),
    /// see `Active::account_management()`.
    pub known_provider: std::sync::Mutex<Option<Option<devices::Provider>>>,
    /// The new recovery key of a reset, while it waits to be kept, for
    /// another window to show, see `crypto.stagedRecoveryKey`.
    pub staged_reset_key: std::sync::Mutex<Option<dirac_protocol::crypto::RecoveryKey>>,
    /// Wakes `crypto::reset_progress_task` to read the reset progress again.
    pub reset_changed: tokio::sync::Notify,
    /// How many resets of the account's identity this backend finished.
    pub resets_done: std::sync::atomic::AtomicU64,
    /// How many times this client joined, left or forgot each room itself.
    /// A comparison with the homeserver that started before such a change
    /// records nothing for that room.
    pub membership_actions: std::sync::Mutex<std::collections::HashMap<OwnedRoomId, u64>>,
    /// What the checks of the account's membership keep between them.
    pub membership_checks: std::sync::Mutex<reconcile::Checks>,
    /// See `reconcile::Witnessed`.
    pub(crate) witnessed: std::sync::Mutex<reconcile::Witnessed>,
    /// Held while a check records the homeserver's answer, through the last
    /// write that follows it, and through a join, leave or forget: the
    /// account stopping waits for those under way, and none starts after.
    pub membership_writes: tokio::sync::RwLock<()>,
    /// True once the homeserver said this session is over for good (signed
    /// out elsewhere). The sync is stopped then, whatever state the SDK left
    /// it in.
    pub ended: SharedObservable<bool>,
    /// Why the homeserver cannot be reached, found while the sync is
    /// offline or failing (`summary_task`), when it is a reason the user can
    /// act on.
    pub unreachable: SharedObservable<Option<dirac_protocol::BackendError>>,
    /// How well the homeserver is reached (`stall::watch`), for what the
    /// session shows and for what waits until it answers.
    pub reach: SharedObservable<stall::Reach>,
    /// What may start the send queue, and what may add to it.
    pub queue_gate: Arc<send_queue::Gate>,
    /// The history keys that wait for somebody's identity.
    held_history: held_history::HeldHistory,
    /// Wakes `send_queue::finish_encryption_writes` when a write of a room's
    /// encryption may not have arrived.
    pub encryption_writes: tokio::sync::Notify,
    /// The one restore in progress, and what it last reported.
    pub restoring: backup::Restoring,
    /// The checks of other users' presence, and the account's own.
    pub presence: presence::Presence,
    /// The call the account is in, from this device.
    pub calls: call::Calls,
    /// What the last `threads` streams of a few rooms knew, for the next.
    pub kept_threads: threads::KeptThreads,
    /// The `threads` streams that run.
    pub thread_listings: threads::Listings,
    /// Who is typing in each room, as the sync last said.
    pub typing_now: typers::TypingNow,
    /// Who owns this device's call membership in each room.
    pub memberships: Arc<membership::Memberships>,
    /// The calls that ring the account.
    pub rings: Arc<rings::Rings>,
    /// The message search index of this device.
    pub search: Arc<search::SearchIndex>,
    /// The emoji the user uses most.
    pub emoji: emoji::Usage,
    /// The settings the account keeps for its user.
    pub settings: settings::Settings,
    /// Who spoke in each room lately, and whom the account mentioned.
    pub recency: recency::Recency,
    /// Who wrote, was mentioned and reacted lately, and their names.
    pub people: people::People,
    /// The user's own typing notices.
    pub own_typing: typing::OwnTyping,
    /// Where the account's other devices show the user.
    pub elsewhere: Arc<elsewhere::Elsewhere>,
    /// The account's pusher on its homeserver.
    #[cfg(not(target_family = "wasm"))]
    pub pusher: pushers::Pusher,
    /// What the sync and the pushes told the user about.
    pub told: Arc<Mutex<notifications::Told>>,
    /// The pushes for the account, as they are handled.
    pub pushes: pushed::Pushes,
    /// The joins whose room was read, and the events announced.
    pub joins: joined::Joins,
    /// The asks for the account's own profile.
    pub profile_asks: session::ProfileAsks,
    /// The rooms being got ready for an encrypted message now.
    pub preparing: Mutex<HashSet<OwnedRoomId>>,
    /// The rooms kept ready to encrypt after a preparation, with when that
    /// ends (milliseconds since the epoch), see `Active::keep_ready`.
    pub keeping_ready: Arc<Mutex<HashMap<OwnedRoomId, u64>>>,
    /// Whether preparations may run, and the guard every one runs under, see
    /// `Active::preparation_gate`.
    pub preparations: Arc<tokio::sync::RwLock<bool>>,
    /// Whether the app is in the background, see `Inner::set_background`.
    pub background_now: watch::Receiver<bool>,
    /// The account's brief syncs in the background, after pushes.
    pub(crate) briefly: Arc<brief::Briefly>,
    /// How many windows of the app can be seen, see
    /// `Active::in_view_stream`.
    pub in_view: tokio::sync::watch::Sender<usize>,
    /// What a page shows first at the next start.
    first_screen: first_screen::FirstScreen,
    /// The rooms opening now, see `Active::note_opening`.
    pub opening: Mutex<HashMap<OwnedRoomId, tokio::sync::watch::Receiver<bool>>>,
    /// The fetches of rooms' whole member lists, see `Active::fetch_members`.
    pub member_fetches: room::MemberFetches,
    /// The questions for people in calls not open here.
    pub(crate) early_callers: early_callers::EarlyCallers,
    /// What the timelines told of members the stored lists lack.
    pub members_told: Arc<members_told::MembersTold>,
    /// When the user last wrote or sent, in milliseconds since the epoch,
    /// see `Active::note_foreground`.
    pub foreground: Mutex<u64>,
    /// The requests for media the user waits on that are under way: the
    /// media pre-fetch starts no whole file while one of them is young.
    pub media_waiting: tokio::sync::watch::Sender<media::PageWaits>,
    /// The host's media pre-fetch, where it has one: media requests answer
    /// from it first.
    #[cfg(not(target_family = "wasm"))]
    pub prefetch: Option<Arc<crate::prefetch::Service>>,
    /// The events the search index read that a sync left out, for the media
    /// pre-fetch.
    #[cfg(not(target_family = "wasm"))]
    left_out: tokio::sync::broadcast::Sender<prefetch::LeftOut>,
    /// True once the sign-in's own `settle_deletion` look has finished, so
    /// tests that write the registry directly do not race with it.
    #[cfg(test)]
    pub(crate) deletion_look_done: watch::Sender<bool>,
    tasks: Tasks,
}

/// The background tasks of an account. Once stopped, a task handed in is
/// stopped at once: one started while the account stopped (a verification's
/// room, say) cannot outlive it and keep the client alive.
#[derive(Default)]
pub(crate) struct Tasks(Arc<Mutex<TaskList>>);

#[derive(Default)]
struct TaskList {
    running: Vec<JoinHandle<()>>,
    tracked: HashMap<u64, JoinHandle<()>>,
    next_tracked: u64,
    stopped: bool,
}

impl Tasks {
    pub(crate) fn keep(&self, task: JoinHandle<()>) {
        let mut tasks = self.0.lock().unwrap();
        if tasks.stopped {
            task.abort();
            return;
        }
        // Those that ended are let go (where the platform tells).
        tasks.running.retain(|task| !task.is_finished());
        tasks.running.push(task);
    }

    /// Runs a short task and drops its handle on completion, including on
    /// Wasm where JoinHandle::is_finished only reports an abort.
    pub(crate) fn spawn_tracked(
        &self,
        work: impl Future<Output = ()> + matrix_sdk::SendOutsideWasm + 'static,
    ) {
        let mut tasks = self.0.lock().unwrap();
        if tasks.stopped {
            return;
        }
        let id = tasks.next_tracked;
        tasks.next_tracked += 1;
        let owner = Arc::downgrade(&self.0);
        let work = Box::pin(work);
        let task = spawn_small(async move {
            work.await;
            if let Some(owner) = owner.upgrade() {
                owner.lock().unwrap().tracked.remove(&id);
            }
        });
        tasks.tracked.insert(id, task);
    }

    /// Whether the account stopped its tasks.
    pub(crate) fn is_stopped(&self) -> bool {
        self.0.lock().unwrap().stopped
    }

    pub(crate) fn stop(&self) {
        let mut tasks = self.0.lock().unwrap();
        tasks.stopped = true;
        for task in tasks.running.drain(..) {
            task.abort();
        }
        for (_, task) in tasks.tracked.drain() {
            task.abort();
        }
    }

    /// Tests: what can watch each task still kept.
    #[cfg(test)]
    pub(crate) fn watched(&self) -> Vec<tokio::task::AbortHandle> {
        let tasks = self.0.lock().unwrap();
        tasks
            .running
            .iter()
            .chain(tasks.tracked.values())
            .map(JoinHandle::abort_handle)
            .collect()
    }
}

impl Active {
    pub fn room(&self, room_id: &str) -> Result<matrix_sdk::Room> {
        let room_id = <&RoomId>::try_from(room_id)
            .map_err(|e| BackendError::bad_request(format!("room ID: {e}")))?;
        self.client
            .get_room(room_id)
            .ok_or_else(|| BackendError::not_found(format!("no room {room_id}")))
    }

    pub fn room_id(room_id: &str) -> Result<OwnedRoomId> {
        OwnedRoomId::try_from(room_id)
            .map_err(|e| BackendError::bad_request(format!("room ID: {e}")))
    }

    /// Registers a background task that runs for as long as the account is
    /// logged in.
    fn keep(&self, task: JoinHandle<()>) {
        self.tasks.keep(task);
    }

    fn stop_tasks(&self) {
        self.tasks.stop();
        self.kept.stop();
    }

    /// The system is short of memory: lets go of the timelines no screen
    /// can be showing (`Timelines::release_under_pressure`). The room state
    /// learned stays: it is little, and what a room shows offline.
    pub(super) async fn release_under_pressure(&self) {
        self.timelines.release_under_pressure(&*self.sync).await;
    }

    /// Stops the account's tasks, and waits for what is changing its
    /// membership to finish: a check recording the homeserver's answer and
    /// what follows it, a join, a leave or a forget. None started from
    /// anywhere (a command too) writes to the account's stores after this,
    /// so no next session opens them while one still does. What the user did
    /// that the homeserver has not taken is kept for the next start.
    async fn stop_tasks_and_writes(&self) {
        Box::pin(self.save_kept(true)).await;
        self.stop_tasks();
        drop(self.membership_writes.write().await);
    }

    /// Held through a command that changes the account's membership of a
    /// room (a join, a leave, a forget), so that the account stopping waits
    /// for it. Refused once the account stopped.
    pub(super) async fn membership_write(&self) -> Result<tokio::sync::RwLockReadGuard<'_, ()>> {
        let writing = self.membership_writes.read().await;
        if self.tasks.is_stopped() {
            return Err(auth::shut_down());
        }
        Ok(writing)
    }
}

/// How long stopping an account's sync may take before the account goes on
/// without it.
pub(crate) const STOP_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// How long a logout or a stop waits for a call to be left.
pub(crate) const LEAVE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// How long a shutdown lets the commands under way finish before it stops
/// them. Short, since a hanging one keeps a newer build's tabs, a restart or
/// an update waiting: what a command does here, putting a message into the
/// queue above all, takes moments, and only one that waits for the
/// homeserver takes longer. A page asks again for a message it was not told
/// is queued, under the same transaction ID. (Longer in tests, which share
/// a busy machine; so are the two below.)
const FINISH_PATIENCE: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 5 } else { 1 });

/// How long a shutdown waits for the answers to the requests the homeserver
/// has, and then for what goes by them to let go of the stores.
const ANSWERS_PATIENCE: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 2 } else { 1 });
const LET_GO_PATIENCE: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 3 } else { 2 });

/// Stops a sync service, waiting for it for `STOP_PATIENCE` at most, and
/// says whether it stopped.
///
/// A stop reaches both sync loops at once and cancels their requests, so it
/// normally takes moments. Should it not end in time, what waits for it (a
/// logout, an exit, a session the homeserver ended) goes on without it. The
/// SDK has no way to abort its supervisor: giving up on the stop leaves the
/// supervisor and whatever is left of the two loops running on their own
/// until they next yield, and the sync service reports itself running until
/// then. A logout ends the session on the homeserver right after, so any
/// request they still make fails.
pub(crate) async fn stop_sync(sync: &SyncService) -> bool {
    stop_within(sync.stop(), STOP_PATIENCE).await
}

async fn stop_within(
    stop: impl std::future::Future<Output = ()>,
    patience: std::time::Duration,
) -> bool {
    if matrix_sdk::timeout::timeout(stop, patience).await.is_ok() {
        return true;
    }
    tracing::warn!("the sync did not stop in time; going on without it");
    false
}

impl Drop for Active {
    fn drop(&mut self) {
        self.stop_tasks();
    }
}

pub(crate) struct Inner {
    pub host: Arc<dyn Host>,
    pub slot: String,
    claims: Arc<dyn Claims>,
    phase: watch::Sender<Phase>,
    /// Held by whichever of the restore, a login, a registration, a logout,
    /// the removal or the shutdown is under way: one at a time per slot, so
    /// that none of them starts on what another is half way through, and
    /// the slot's claim on its user is only ever the running one's.
    lifecycle: Arc<tokio::sync::Mutex<()>>,
    /// Set once the account is shut down or removed: an activation still
    /// under way, a restore of the stored session above all, does not start
    /// it again, and a login waiting on the homeserver or the user gives up.
    closing: watch::Sender<Closing>,
    /// Drained before another worker can restore the stored session.
    refresh_gate: matrix_sdk::authentication::RefreshGate,
    /// See `back`.
    #[cfg(not(target_family = "wasm"))]
    connected: crate::transport::Connected,
    /// What `auth.discover` found, by server, kept for the login that
    /// follows. Lookups of several servers can be in flight at once and
    /// finish in any order, so a login names the server it is for.
    discovered: Mutex<Vec<(String, Arc<auth::Discovered>)>>,
    summary: SharedObservable<AccountSummary>,
    /// Gives up the single sign-on that is waiting for the browser.
    #[cfg_attr(target_family = "wasm", allow(dead_code))]
    sso_waiting: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    /// The sign-in of this slot with a QR code.
    qr: Arc<qr::QrLogins>,
    /// Held for reading by each sign-in with a QR code (`auth.loginQr`) until
    /// it is over: a removal waits for them, as one may have made a session.
    qr_signing_in: tokio::sync::RwLock<()>,
    /// Stops each upload in flight that has a progress name, by name:
    /// `media.upload`, and `timeline.sendAttachment` with `direct`.
    uploads: Mutex<Uploads>,
    /// Stops each `room.mentions` look that has a `scan` name, by name.
    scans: Mutex<std::collections::HashMap<String, futures_util::future::AbortHandle>>,
    /// Each `timeline.edit` in flight that has an `editId`, by it: set to
    /// true by `timeline.cancelEdit`.
    edits: Mutex<std::collections::HashMap<String, watch::Sender<bool>>>,
    /// Stops each command in flight that works on the session, by a number
    /// of its own: an identity reset waiting on the user, say, which would
    /// otherwise outlive a logout and go on with the old client.
    commands: Mutex<Commands>,
    /// Held while a deletion of the account is sent and settled
    /// (`account.deactivate`): one at a time, whichever tab asks.
    deleting: tokio::sync::Mutex<()>,
    /// The removal of the account its homeserver answered that it deleted,
    /// when it could not be recorded: for `account.finishDeletion`.
    confirmed: Mutex<Option<Cleanup>>,
    /// Whether the app is in the background, where the account does not
    /// sync.
    background: watch::Sender<bool>,
    /// This device's push token, which the account's pusher carries.
    #[cfg(not(target_family = "wasm"))]
    push: pushers::Token,
    /// Whether the restore of the stored session may begin: an account
    /// created to wait (`AccountBackend::new_waiting`) begins only when
    /// asked, or never, when it is shut down first.
    start: watch::Sender<Start>,
}

/// Whether an account's restore may begin.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Start {
    Waiting,
    Begin,
    /// Shut down before it began: it never restores in this run.
    Skip,
}

#[derive(Default)]
struct Commands {
    running: std::collections::HashMap<u64, futures_util::future::AbortHandle>,
    next: u64,
}

/// Whether a command works on the account's session, and ends with it:
/// all but those that log in, out, or need no session.
fn ends_with_session(request: &Request) -> bool {
    !matches!(
        request,
        Request::AuthDiscover(_)
            | Request::AuthLoginPassword(_)
            | Request::AuthSsoUrl(_)
            | Request::AuthLoginToken(_)
            | Request::AuthLoginSso(_)
            | Request::AuthLoginQr(_)
            | Request::AuthQrCheckCode(_)
            | Request::AuthQrCancel(_)
            | Request::AuthRegisterFlows(_)
            | Request::AuthRegister(_)
            | Request::AuthResetPassword(_)
            | Request::AuthLogout(_)
            // It ends the session's client itself, and starts the next.
            | Request::AccountClearCache(_)
            // Once the homeserver closed the account, it removes the account
            // from this device itself, its session first; the look needs
            // no session.
            | Request::AccountDeactivate(_)
            | Request::AccountDeletionCheck(_)
            | Request::AccountFinishDeletion(_)
            | Request::AccountNotePageDeletion(_)
    )
}

/// The uploads in flight that have a progress name, each attempt with a
/// handle of its own: an attempt that ends never takes the handle of a later
/// one under the same name (the upload of a tab that took over for one that
/// closed).
#[derive(Default)]
struct Uploads {
    attempts: u64,
    by_name: std::collections::HashMap<String, (u64, futures_util::future::AbortHandle)>,
}

impl Uploads {
    /// Records an attempt, and returns what tells it apart.
    fn start(&mut self, name: String, abort: futures_util::future::AbortHandle) -> u64 {
        self.attempts += 1;
        self.by_name.insert(name, (self.attempts, abort));
        self.attempts
    }

    /// The attempt is over, or claims the name for its result: forgets its
    /// handle. Says whether the handle was still the attempt's (not
    /// canceled, not taken over by a later attempt).
    fn end(&mut self, name: &str, attempt: u64) -> bool {
        if self
            .by_name
            .get(name)
            .is_some_and(|(own, _)| *own == attempt)
        {
            self.by_name.remove(name);
            return true;
        }
        false
    }

    /// Whether any upload is in flight.
    fn any(&self) -> bool {
        !self.by_name.is_empty()
    }

    /// Takes the handle of the upload under `name`, to stop it.
    fn cancel(&mut self, name: &str) -> Option<futures_util::future::AbortHandle> {
        self.by_name.remove(name).map(|(_, abort)| abort)
    }

    /// Takes the handles of all uploads.
    fn drain(&mut self) -> Vec<futures_util::future::AbortHandle> {
        self.by_name.drain().map(|(_, (_, abort))| abort).collect()
    }
}

/// A future of the account's on the heap: a command's ([`work`]) or a
/// stream's.
#[cfg(not(target_family = "wasm"))]
type Boxed<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + Send + 'a>>;
#[cfg(target_family = "wasm")]
type Boxed<'a, T> = std::pin::Pin<Box<dyn std::future::Future<Output = T> + 'a>>;

/// What a command does.
type Work<'a> = Boxed<'a, Result<Value>>;

/// The most one command's or stream's own future may hold, checked as it is
/// built: a box at the router must not hide a command that grows.
const WORK_BUDGET: usize = 32 * 1024;

/// Makes one command's or stream's future, in a frame of its own, and puts
/// it on the heap. The routers (`Inner::dispatch`, `Inner::stream`) only
/// pick which: a function that made every command's future itself would
/// have stack for all of them reserved each time it ran, as the router did
/// once: 1 MB of a worker's stack in a debug build, before the command even
/// started (`frames.rs` keeps each of these functions small).
#[inline(never)]
fn work<'a, T, F>(make: impl FnOnce() -> F) -> Boxed<'a, T>
where
    F: std::future::Future<Output = T> + matrix_sdk::SendOutsideWasm + 'a,
{
    const {
        assert!(
            size_of::<F>() <= WORK_BUDGET,
            "a command's future is over WORK_BUDGET: box what it holds across an await"
        )
    };
    Box::pin(make())
}

/// A command's work, from what it does, with `self`, `asker` and its
/// parameters at hand and `?` for its errors: each arm of the router is
/// `Request::Name(p) => op!(...)`.
macro_rules! op {
    ($($work:tt)+) => {
        work(move || async move { $($work)+ })
    };
}

/// The most a task of an account may hold inline ([`spawn_small`]).
const SPAWNED_BUDGET: usize = 2048;

/// Spawns a task that holds little inline: what it runs is on the heap. A
/// debug build copies a future onto the stack of the thread that moves it
/// by value, into the task or into `Abortable`, which once took a large
/// part of a worker's stack.
fn spawn_small<F>(task: F) -> JoinHandle<F::Output>
where
    F: std::future::Future + matrix_sdk::SendOutsideWasm + 'static,
    F::Output: matrix_sdk::SendOutsideWasm + 'static,
{
    const {
        assert!(
            size_of::<F>() <= SPAWNED_BUDGET,
            "a task holds over SPAWNED_BUDGET inline: box what it runs"
        )
    };
    spawn(task)
}

/// How long a command that only reads may get nowhere before it is given
/// up: shorter than the UI's own bound on silence (60 s in
/// `web/src/backend/client.ts`), so that the UI hears why. A command that
/// changes something is never given up here: dropped part way, it could
/// leave it half done.
const READ_GIVEN_UP_AFTER: Duration = Duration::from_secs(50);

/// The bound on silence of a command the backend gives up itself, if any:
/// those that only read, and that a user waits for.
fn given_up_when_idle(request: &Request) -> Option<Duration> {
    matches!(request, Request::CryptoExportKeys(_)).then_some(READ_GIVEN_UP_AFTER)
}

/// What a command given up for its silence fails with.
fn gave_up(request: &Request) -> BackendError {
    let what = match request {
        Request::CryptoExportKeys(_) => "the export of the room keys",
        _ => "the command",
    };
    BackendError::new(
        ErrorCode::Timeout,
        format!("{what} got nowhere for {READ_GIVEN_UP_AFTER:?} and was stopped"),
    )
}

/// Runs a command and answers it. The command's own future is on the heap
/// ([`work`]); what stays inline is small (`spawned_command_futures_stay_small`).
/// While it gets on, the UI hears so ([`watched`]).
async fn command(
    inner: Arc<Inner>,
    conn: Arc<Connection>,
    id: u32,
    request: Request,
    bound: Bound,
    registered: Option<(u64, futures_util::future::AbortRegistration)>,
) {
    let asker = Asker::new(conn.clone(), id);
    let idle = given_up_when_idle(&request);
    let timeout = idle.map(|_| gave_up(&request));
    let room = reconcile::room_of(&request);
    let dispatch = watched(
        Beat::new(conn.clone(), id),
        idle,
        inner.dispatch(request, &asker, &bound),
    );
    // Given up, the command's future is dropped, with what it held.
    let dispatch = async move {
        dispatch.await.unwrap_or_else(|| {
            Err(timeout.unwrap_or_else(|| BackendError::internal("the command was given up")))
        })
    };
    let result = if let Some((number, registration)) = registered {
        // Stopping drops the command where it stands, and with it the
        // question it may be waiting on, which the UI withdraws.
        let result = futures_util::future::Abortable::new(dispatch, registration)
            .await
            .unwrap_or_else(|_| {
                Err(BackendError::new(
                    ErrorCode::Cancelled,
                    "the account was signed out",
                ))
            });
        inner.commands.lock().unwrap().running.remove(&number);
        result
    } else {
        dispatch.await
    };
    // A homeserver that never signals a kick or a ban still refuses what
    // the account then does in the room. Only for the session that was
    // refused, while it still runs: a command canceled by a sign-out
    // has no homeserver refusal to go by, and a session signed in since
    // is not the one that was refused.
    if let (Some(room_id), Err(error)) = (&room, &result)
        && reconcile::may_mean_removed(error)
        && let Bound::Session(session) = &bound
        && let Some(active) = session.upgrade()
        && matches!(&*inner.phase.borrow(), Phase::Active(now) if Arc::ptr_eq(now, &active))
    {
        active.check_in_background(room_id);
    }
    conn.respond(id, result);
}

/// What a piece of media was shown for, as a page names it in a media
/// address: an event of a room, or the room itself (its avatar). The media
/// cache drops what was noted for an event once it is deleted, and for a
/// room once it is left ([`AccountBackend::note_media_owner`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MediaOwner {
    pub room_id: matrix_sdk::ruma::OwnedRoomId,
    pub event_id: Option<matrix_sdk::ruma::OwnedEventId>,
}

impl MediaOwner {
    /// The owner a media address names in its `room` and `event` query
    /// parameters; none without a valid room, and the room alone without a
    /// valid event.
    pub fn from_query(room: Option<&str>, event: Option<&str>) -> Option<Self> {
        let room_id = matrix_sdk::ruma::OwnedRoomId::try_from(room?).ok()?;
        let event_id = event.and_then(|event| matrix_sdk::ruma::OwnedEventId::try_from(event).ok());
        Some(Self { room_id, event_id })
    }
}

#[derive(Clone)]
pub struct AccountBackend {
    inner: Arc<Inner>,
}

impl AccountBackend {
    /// Creates the account and starts restoring its session, if it has one.
    pub fn new(host: Arc<dyn Host>, slot: &str, claims: Arc<dyn Claims>) -> Self {
        Self::new_with(host, slot, claims, false)
    }

    /// `new`, in the background or not from the start, before its restore
    /// can start the sync.
    pub fn new_with(
        host: Arc<dyn Host>,
        slot: &str,
        claims: Arc<dyn Claims>,
        background: bool,
    ) -> Self {
        Self::create(host, slot, claims, background, Start::Begin)
    }

    /// `new`, in the background, with the restore of its stored session
    /// waiting until `begin`: what a process started for a push does with
    /// every account but the one the push names, so that a cold start
    /// restores only what the push needs. Until then the account shows as
    /// being restored; a command or a stream for it begins it. (A notifier
    /// follows only accounts that are ready.)
    pub fn new_waiting(host: Arc<dyn Host>, slot: &str, claims: Arc<dyn Claims>) -> Self {
        Self::create(host, slot, claims, true, Start::Waiting)
    }

    fn create(
        host: Arc<dyn Host>,
        slot: &str,
        claims: Arc<dyn Claims>,
        background: bool,
        start: Start,
    ) -> Self {
        let summary = AccountSummary {
            account: format!("pending:{slot}"),
            slot: slot.to_owned(),
            sign_in: None,
            phase: AccountPhase::Restoring,
            user_id: None,
            device_id: None,
            homeserver: None,
            display_name: None,
            avatar_url: None,
            label: None,
            order: 0,
            sync: SyncState::Idle,
            unread: UnreadTotals::default(),
            attention: None,
            why_ended: None,
            replaced_sign_ins: None,
            cleaning: None,
            deletion: None,
        };
        let lifecycle = Arc::new(tokio::sync::Mutex::new(()));
        // Taken before anything can ask for it: whatever is sent to the
        // account waits for the restore.
        let restoring = lifecycle
            .clone()
            .try_lock_owned()
            .expect("nobody else has the lock yet");
        let inner = Arc::new(Inner {
            host,
            slot: slot.to_owned(),
            claims,
            phase: watch::channel(Phase::Starting).0,
            lifecycle,
            closing: watch::channel(Closing::Open).0,
            refresh_gate: Default::default(),
            #[cfg(not(target_family = "wasm"))]
            connected: Default::default(),
            discovered: Mutex::new(Vec::new()),
            summary: SharedObservable::new(summary),
            sso_waiting: Mutex::new(None),
            qr: Default::default(),
            qr_signing_in: Default::default(),
            uploads: Default::default(),
            scans: Default::default(),
            edits: Default::default(),
            commands: Default::default(),
            deleting: Default::default(),
            confirmed: Default::default(),
            background: watch::channel(background).0,
            #[cfg(not(target_family = "wasm"))]
            push: watch::channel(None).0,
            start: watch::channel(start).0,
        });
        let starting = inner.clone();
        spawn_small(async move {
            let mut start = starting.start.subscribe();
            let begun = start
                .wait_for(|start| *start != Start::Waiting)
                .await
                .is_ok_and(|start| *start == Start::Begin);
            if begun {
                Box::pin(starting.restore()).await;
            } else {
                starting.phase.send_replace(Phase::NoSession);
            }
            drop(restoring);
        });
        Self { inner }
    }

    /// Lets the restore of an account created to wait begin
    /// (`new_waiting`); nothing for any other.
    pub fn begin(&self) {
        self.inner.start.send_if_modified(|start| {
            let waiting = *start == Start::Waiting;
            if waiting {
                *start = Start::Begin;
            }
            waiting
        });
    }

    /// Whether the account's restore began (or it needs none).
    pub fn begun(&self) -> bool {
        *self.inner.start.borrow() == Start::Begin
    }

    pub fn slot(&self) -> &str {
        &self.inner.slot
    }

    /// The account as the switcher shows it, without the label and position
    /// the registry adds.
    pub fn summary(&self) -> Subscriber<AccountSummary> {
        self.inner.summary.subscribe()
    }

    pub fn current_summary(&self) -> AccountSummary {
        self.inner.summary.get()
    }

    /// Stops the account's sync while the app is in the background, and
    /// starts it again once the app is back. An account that logs in or is
    /// restored meanwhile starts syncing only then.
    pub fn set_background(&self, background: bool) {
        self.inner.background.send_if_modified(|current| {
            let changed = *current != background;
            *current = background;
            changed
        });
    }

    #[cfg(test)]
    pub(crate) fn in_background(&self) -> bool {
        *self.inner.background.borrow()
    }

    /// Joins the call of a room without Element Call (`own_call`).
    #[cfg(feature = "own-calls")]
    pub(crate) async fn own_call(
        &self,
        room_id: String,
        begin: own_call::Begin,
        proxy: Option<String>,
        media: own_call::Media,
    ) -> Result<own_call::OwnCall> {
        let active = self.inner.active().await?;
        Ok(active.own_call(room_id, begin, proxy, media))
    }

    /// Waits until the account's sync has stopped, for `patience` at most;
    /// says whether it has.
    pub(crate) async fn sync_stopped(&self, patience: std::time::Duration) -> bool {
        let active = match &*self.inner.phase.borrow() {
            Phase::Active(active) => active.clone(),
            _ => return true,
        };
        let mut state = active.sync.state();
        let stopped = async {
            loop {
                if matches!(state.get(), ServiceState::Idle | ServiceState::Terminated) {
                    return;
                }
                if state.next().await.is_none() {
                    return;
                }
            }
        };
        matrix_sdk::timeout::timeout(stopped, patience)
            .await
            .is_ok()
    }

    /// The system is short of memory: lets go of the timelines no screen
    /// can be showing. Never for the app merely being hidden.
    pub async fn release_under_pressure(&self) {
        let active = match &*self.inner.phase.borrow() {
            Phase::Active(active) => Some(active.clone()),
            _ => None,
        };
        if let Some(active) = active {
            active.release_under_pressure().await;
        }
    }

    /// Handles a push for the account, if it is still signed in as
    /// `sign_in`, the sign-in the push's tag is of, by `deadline`: waits for
    /// a restore under way, and gives up when the session ends meanwhile.
    #[cfg(not(target_family = "wasm"))]
    pub(crate) async fn push(
        &self,
        sign_in: &str,
        push: &crate::push::Push,
        deadline: matrix_sdk::ruma::time::Instant,
    ) -> crate::push::PushOutcome {
        self.for_push(sign_in, deadline, |active| async move {
            active.handle_push(push, deadline).await
        })
        .await
    }

    /// Catches the account up, if it is still signed in as `sign_in`
    /// (`Backend::catch_up_within`); as `push`.
    #[cfg(not(target_family = "wasm"))]
    pub(crate) async fn catch_up(
        &self,
        sign_in: &str,
        tag: &str,
        rooms: &crate::push::CatchUpRooms,
        deadline: matrix_sdk::ruma::time::Instant,
    ) -> crate::push::PushOutcome {
        self.for_push(sign_in, deadline, |active| async move {
            active.catch_up(tag, rooms, deadline).await
        })
        .await
    }

    /// Has the account sync for a moment, if it is still signed in as
    /// `sign_in` (`Backend::sync_briefly_within`); as `push`.
    #[cfg(not(target_family = "wasm"))]
    pub(crate) async fn sync_briefly(
        &self,
        sign_in: &str,
        deadline: matrix_sdk::ruma::time::Instant,
    ) -> crate::push::BriefSync {
        use crate::push::{BriefSync, PushOutcome};
        let mut came_to = None;
        let outcome = self
            .for_push(sign_in, deadline, |active| {
                let came_to = &mut came_to;
                async move {
                    *came_to = Some(active.sync_briefly(deadline).await);
                    PushOutcome::Nothing
                }
            })
            .await;
        came_to.unwrap_or(match outcome {
            PushOutcome::UnknownAccount => BriefSync::UnknownAccount,
            _ => BriefSync::Failed,
        })
    }

    /// Ends the account's brief sync under way, if any.
    #[cfg(not(target_family = "wasm"))]
    pub(crate) fn end_brief_sync(&self) {
        if let Phase::Active(active) = &*self.inner.phase.borrow() {
            active.briefly.end();
        }
    }

    /// Runs `work` for a push on the account, if it is still signed in as
    /// `sign_in`, the sign-in the push's tag is of, by `deadline`: waits for
    /// a restore under way, and gives up when the session ends meanwhile.
    #[cfg(not(target_family = "wasm"))]
    async fn for_push<F, Fut>(
        &self,
        sign_in: &str,
        deadline: matrix_sdk::ruma::time::Instant,
        work: F,
    ) -> crate::push::PushOutcome
    where
        F: FnOnce(Arc<Active>) -> Fut,
        Fut: std::future::Future<Output = crate::push::PushOutcome>,
    {
        use crate::push::PushOutcome;
        let remaining = deadline.saturating_duration_since(matrix_sdk::ruma::time::Instant::now());
        let active = match matrix_sdk::timeout::timeout(self.inner.active(), remaining).await {
            Ok(Ok(active)) => active,
            // Signed out: the tag names nobody any more.
            Ok(Err(error)) if error.code == ErrorCode::NotFound => {
                return PushOutcome::UnknownAccount;
            }
            // A restore that failed may work at the next start.
            Ok(Err(error)) => return PushOutcome::Failed(error),
            Err(_) => {
                return PushOutcome::Failed(BackendError::new(
                    ErrorCode::Timeout,
                    "the account was not restored in time",
                ));
            }
        };
        if active.sign_in != sign_in {
            return PushOutcome::UnknownAccount;
        }
        // Nothing of an ended session is told.
        let mut phase = self.inner.phase.subscribe();
        let ended = async {
            while matches!(&*phase.borrow_and_update(), Phase::Active(now) if Arc::ptr_eq(now, &active))
            {
                if phase.changed().await.is_err() {
                    break;
                }
            }
        };
        let handled = work(active.clone());
        pin_mut!(ended, handled);
        match select(handled, ended).await {
            Either::Left((outcome, _)) => outcome,
            Either::Right(_) => PushOutcome::Failed(BackendError::new(
                ErrorCode::Cancelled,
                "the account's session ended",
            )),
        }
    }

    /// Hands the account this device's push token: its pusher carries it
    /// from now on, or, with None, it has none.
    #[cfg(not(target_family = "wasm"))]
    pub(crate) fn set_push_target(&self, target: Option<Arc<pushers::Target>>) {
        self.inner.push.send_if_modified(|current| {
            let changed = *current != target;
            *current = target;
            changed
        });
    }

    /// Runs a command for the connection `conn`, which named the account
    /// `key` and, with `sign_in`, the sign-in it means. The command is bound
    /// to the session in force now (see `Bound`).
    pub fn request(
        &self,
        conn: &Arc<Connection>,
        id: u32,
        request: Request,
        key: Option<String>,
        sign_in: Option<String>,
    ) {
        // Someone asks for it: an account waiting to begin is restored now.
        self.begin();
        let inner = self.inner.clone();
        let conn = conn.clone();
        let bound = inner.bind(sign_in.as_deref());
        let direct = match &request {
            Request::MediaUpload(params) => Some(params.progress.clone()),
            Request::TimelineSendAttachment(params) if params.direct.is_some() => {
                Some(params.direct.clone())
            }
            _ => None,
        };
        if let Some(name) = direct {
            let (abort, registration) = futures_util::future::AbortHandle::new_pair();
            // A sign-out stops it, named or not.
            let command = inner.keep_command(abort.clone());
            let attempt = name
                .as_ref()
                .map(|name| inner.uploads.lock().unwrap().start(name.clone(), abort));
            spawn_small(async move {
                let key = key.unwrap_or_else(|| inner.slot.clone());
                let beat = Beat::new(conn.clone(), id);
                // Stopping drops the upload, and with it its request.
                let result = futures_util::future::Abortable::new(
                    Box::pin(async {
                        // Never given up for silence: an upload gets on by
                        // its progress, which its request does not wake, and
                        // may wait out a rate limit first.
                        watched(
                            beat.clone(),
                            None,
                            awake(inner.upload(&conn, &key, request, attempt, &beat, &bound)),
                        )
                        .await
                        .unwrap_or_else(|| Err(BackendError::internal("the upload was given up")))
                    }),
                    registration,
                )
                .await
                .unwrap_or_else(|_| {
                    // Stopped as the homeserver refused the session, which
                    // may take it again: said so, for the file to go again
                    // once it is back. Otherwise the user or a sign-out
                    // stopped it.
                    Err(if inner.shown_refused() {
                        upload_refused()
                    } else {
                        BackendError::new(ErrorCode::Cancelled, "the upload was canceled")
                    })
                });
                if let (Some(name), Some(attempt)) = (name, attempt) {
                    inner.uploads.lock().unwrap().end(&name, attempt);
                }
                inner.commands.lock().unwrap().running.remove(&command);
                conn.respond(id, result);
            });
            return;
        }
        if let Request::RoomStopMentions(params) = request {
            if let Some(abort) = inner.scans.lock().unwrap().remove(&params.scan) {
                abort.abort();
            }
            conn.respond(id, reply::<RoomStopMentions>(()));
            return;
        }
        if let Request::RoomMentions(params) = &request
            && let Some(name) = params.scan.clone()
        {
            let (abort, registration) = futures_util::future::AbortHandle::new_pair();
            let command = inner.keep_command(abort.clone());
            if let Some(old) = inner.scans.lock().unwrap().insert(name.clone(), abort) {
                old.abort();
            }
            spawn_small(async move {
                let asker = Asker::new(conn.clone(), id);
                // Stopping drops the look, and with it its requests.
                let result = futures_util::future::Abortable::new(
                    watched(
                        Beat::new(conn.clone(), id),
                        None,
                        inner.dispatch(request, &asker, &bound),
                    ),
                    registration,
                )
                .await
                .unwrap_or_else(|_| {
                    Some(Err(BackendError::new(
                        ErrorCode::Cancelled,
                        "the look through the history was stopped",
                    )))
                })
                .unwrap_or_else(|| Err(BackendError::internal("the look was given up")));
                inner.scans.lock().unwrap().remove(&name);
                inner.commands.lock().unwrap().running.remove(&command);
                conn.respond(id, result);
            });
            return;
        }
        // An edit is named when it arrives, before it is started, and a
        // cancel that follows it on the connection always finds it.
        if let Request::TimelineCancelEdit(params) = request {
            if let Some(cancel) = inner.edits.lock().unwrap().get(&params.edit_id) {
                cancel.send_replace(true);
            }
            conn.respond(id, reply::<TimelineCancelEdit>(()));
            return;
        }
        if let Request::TimelineEdit(params) = &request
            && let Some(name) = &params.edit_id
        {
            inner
                .edits
                .lock()
                .unwrap()
                .insert(name.clone(), watch::channel(false).0);
        }
        if let Request::MediaCancelUpload(params) = request {
            if let Some(abort) = inner.uploads.lock().unwrap().cancel(&params.progress) {
                abort.abort();
            }
            conn.respond(id, reply::<MediaCancelUpload>(()));
            return;
        }
        // Registered before it is spawned: a sign-out from here on stops it.
        let registered = ends_with_session(&request).then(|| {
            let (abort, registration) = futures_util::future::AbortHandle::new_pair();
            (inner.keep_command(abort), registration)
        });
        spawn_small(command(inner, conn, id, request, bound, registered));
    }

    /// Opens a stream for `conn`, bound, as a command is, to the session in
    /// force now and to the sign-in `sign_in` names.
    pub fn subscribe(
        &self,
        conn: &Arc<Connection>,
        id: u32,
        subscribe: Subscribe,
        sign_in: Option<String>,
    ) {
        // Someone asks for it: an account waiting to begin is restored now.
        self.begin();
        let inner = self.inner.clone();
        let emitter = Emitter::new(conn.clone(), id);
        let bound = inner.bind(sign_in.as_deref());
        let task = spawn_small(async move {
            if let Err(error) = inner.stream(subscribe, &emitter, &bound).await {
                emitter.end(error);
            }
            // Ended or done: the connection holds nothing more for it.
            emitter.connection().sub_finished(id);
        });
        conn.add_sub(id, task);
    }

    /// The content of a piece of media, for a host that serves media by URL.
    /// Waits for a session that is still being restored.
    pub fn media_content<'a>(
        &'a self,
        request: &'a matrix_sdk::media::MediaRequestParameters,
    ) -> impl std::future::Future<Output = Result<Vec<u8>>> + 'a {
        let bound = self.inner.bind(None);
        async move { self.inner.bound(&bound).await?.media_content(request).await }
    }

    /// What this device keeps for `request`, from the pre-fetch or the media
    /// cache, without asking the homeserver: `None` when it keeps nothing.
    /// Waits for a session that is still being restored.
    pub fn kept_media<'a>(
        &'a self,
        request: &'a matrix_sdk::media::MediaRequestParameters,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>>> + 'a {
        let bound = self.inner.bind(None);
        async move { self.inner.bound(&bound).await?.kept_media(request).await }
    }

    /// What the account's media cache holds for `request`, without asking
    /// the homeserver: `None` when it holds nothing.
    pub fn cached_media<'a>(
        &'a self,
        request: &'a matrix_sdk::media::MediaRequestParameters,
    ) -> impl std::future::Future<Output = Result<Option<Vec<u8>>>> + 'a {
        let bound = self.inner.bind(None);
        async move {
            let active = self.inner.bound(&bound).await?;
            active
                .client
                .media()
                .get_cached_media_content(request)
                .await
                .map_err(|e| {
                    dirac_protocol::BackendError::internal(format!("reading the media cache: {e}"))
                })
        }
    }

    /// Notes that the media of `source`, just served, were shown for `owner`
    /// (see [`MediaOwner`]), so that the media cache drops them once that
    /// event is deleted or the room is left, whether or not the event is
    /// still cached then. When the event was deleted already, they are
    /// dropped now. Ignored while the account does not run.
    pub async fn note_media_owner(
        &self,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        owner: &MediaOwner,
    ) {
        let Phase::Active(active) = self.inner.phase.borrow().clone() else {
            return;
        };
        if let Err(error) = active
            .client
            .media()
            .note_media_owner(source, &owner.room_id, owner.event_id.as_deref())
            .await
        {
            tracing::warn!(%error, "could not note what media were shown for");
        }
    }

    /// Whether the media of `source`, or what was shown for `owner`, belong
    /// to a message deleted while the account ran: a host keeps nothing of
    /// them in memory, and fetches them anew if asked.
    pub fn media_withdrawn(
        &self,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        owner: Option<&MediaOwner>,
    ) -> bool {
        let Phase::Active(active) = self.inner.phase.borrow().clone() else {
            return false;
        };
        let media = active.client.media();
        media.is_deleted_media(source)
            || owner.is_some_and(|owner| {
                owner
                    .event_id
                    .as_deref()
                    .is_some_and(|event_id| media.is_deleted_event(&owner.room_id, event_id))
            })
    }

    /// Whether the media asked for are those of a message deleted while the
    /// account ran, so that a host answers that they are gone instead of
    /// fetching them again: the message the address names (`owner`) was
    /// deleted, or, for an address that names none, a deleted message held
    /// these media. An address naming a message still there is served, also
    /// when the same media were in another message that was deleted (a
    /// forwarded picture).
    pub fn media_gone(
        &self,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        owner: Option<&MediaOwner>,
    ) -> bool {
        let Phase::Active(active) = self.inner.phase.borrow().clone() else {
            return false;
        };
        let media = active.client.media();
        match owner.and_then(|owner| Some((&owner.room_id, owner.event_id.as_deref()?))) {
            Some((room_id, event_id)) => media.is_deleted_event(room_id, event_id),
            None => media.is_deleted_media(source),
        }
    }

    /// Starts a download of a whole file, a part at a time, for a native host
    /// that writes it to disk. Waits for a session that is still being
    /// restored, and out a homeserver that refuses for a moment.
    #[cfg(not(target_family = "wasm"))]
    pub fn download<'a>(
        &'a self,
        source: &'a matrix_sdk::ruma::events::room::MediaSource,
        declared: Option<u64>,
    ) -> impl std::future::Future<Output = Result<download::MediaDownload>> + 'a {
        let bound = self.inner.bind(None);
        download::through_a_refusal(move || {
            let bound = bound.clone();
            async move {
                self.inner
                    .bound(&bound)
                    .await?
                    .download(source, declared)
                    .await
            }
        })
    }

    /// A whole file, as [`Self::media_content`] answers it, if it has at
    /// most `limit` bytes; a larger one is not fetched.
    #[cfg(not(target_family = "wasm"))]
    pub fn media_content_within<'a>(
        &'a self,
        request: &'a matrix_sdk::media::MediaRequestParameters,
        limit: u64,
        budget: Option<&'a Budget>,
    ) -> impl std::future::Future<Output = Result<download::Within>> + 'a {
        let bound = self.inner.bind(None);
        async move {
            self.inner
                .bound(&bound)
                .await?
                .media_content_within(request, limit, budget)
                .await
        }
    }

    /// The first `bytes` of a file, as [`crate::Backend::media_head`] says.
    #[cfg(not(target_family = "wasm"))]
    pub fn media_head<'a>(
        &'a self,
        request: &'a matrix_sdk::media::MediaRequestParameters,
        bytes: usize,
    ) -> impl std::future::Future<Output = Result<Vec<u8>>> + 'a {
        let bound = self.inner.bind(None);
        async move {
            self.inner
                .bound(&bound)
                .await?
                .media_head(request, bytes)
                .await
        }
    }

    /// The account's session, when it is logged in now.
    #[cfg(not(target_family = "wasm"))]
    pub fn session(&self) -> Option<download::Session> {
        let phase = self.inner.phase.borrow().clone();
        match phase {
            Phase::Active(active) => Some(download::Session::new(
                self.inner.phase.subscribe(),
                &active,
            )),
            _ => None,
        }
    }

    /// The homeserver's base URL, when the account is logged in now.
    #[cfg(not(target_family = "wasm"))]
    pub fn homeserver(&self) -> Option<String> {
        match &*self.inner.phase.borrow() {
            Phase::Active(active) => Some(active.client.homeserver().to_string()),
            _ => None,
        }
    }

    /// The addresses of the account's own call services (its homeserver's
    /// RTC transports, or its `.well-known` ones), when it is logged in now.
    #[cfg(not(target_family = "wasm"))]
    pub async fn call_services(&self) -> Option<Vec<String>> {
        let active = match &*self.inner.phase.borrow() {
            Phase::Active(active) => active.clone(),
            _ => return None,
        };
        let found = active.rtc_transports().await.ok()?;
        Some(
            found
                .transports
                .iter()
                .filter_map(|transport| {
                    transport
                        .get("livekit_service_url")
                        .or_else(|| transport.get("url"))
                        .and_then(|url| url.as_str())
                        .map(str::to_owned)
                })
                .collect(),
        )
    }

    #[cfg(not(target_family = "wasm"))]
    pub(crate) fn copy_access_token(
        &self,
        write_clipboard: impl FnOnce(String) -> Result<()>,
    ) -> Result<()> {
        let phase = self.inner.phase.borrow().clone();
        let Phase::Active(active) = phase else {
            return Err(BackendError::not_found("not logged in"));
        };
        if self.inner.closing() {
            return Err(BackendError::not_found("not logged in"));
        }
        let token = active
            .client
            .access_token()
            .ok_or_else(|| BackendError::not_found("no access token"))?;
        write_clipboard(token)
    }

    /// Whether the account is logged in, or may be once the session it
    /// stored is restored.
    pub fn may_be_logged_in(&self) -> bool {
        matches!(
            &*self.inner.phase.borrow(),
            Phase::Active(_) | Phase::Starting
        )
    }

    /// A file the send queue holds for a local echo, by the media ID of its
    /// `mxc://send-queue.localhost/...` address, with its media type when
    /// known. For a host whose media route cannot reach the stores itself.
    /// Bound to the session in force when it is called, and with `sign_in`
    /// to that sign-in.
    pub fn local_media(
        &self,
        media_id: String,
        sign_in: Option<&str>,
    ) -> impl std::future::Future<Output = Result<(Vec<u8>, Option<String>)>> + 'static {
        let inner = self.inner.clone();
        let bound = inner.bind(sign_in);
        async move { inner.bound(&bound).await?.local_media(&media_id).await }
    }

    /// The host's media route was refused the access token `refused`: the
    /// session is renewed, unless the client holds another token already,
    /// and the media route is handed the token the client holds then. Bound
    /// to the session in force when it is called, and with `sign_in` to
    /// that sign-in. The renewal is the one every request shares
    /// (`Client::refresh_access_token`).
    pub fn renew_media_session(
        &self,
        sign_in: Option<&str>,
        refused: String,
    ) -> impl std::future::Future<Output = Result<()>> + 'static {
        let inner = self.inner.clone();
        let bound = inner.bind(sign_in);
        async move {
            let active = inner.bound(&bound).await?;
            if active.client.access_token().as_deref() == Some(refused.as_str()) {
                // Looked at again under the refresh lock: a renewal that
                // ended since replaced the token already, and renewing the
                // pair it issued would spend its refresh token twice.
                active
                    .client
                    .refresh_access_token_replacing(&refused)
                    .await
                    .map_err(|error| BackendError::new(ErrorCode::Network, error.to_string()))?;
            }
            inner
                .publish_media_session(&active.sign_in, &active.client)
                .await;
            Ok(())
        }
    }

    /// Boxed, as everything large a host calls: the web host would get a
    /// copy of all the code behind it, in a module that has a size to keep.
    #[inline(never)]
    pub fn apply_takeover<'a>(
        &'a self,
        takeover: &'a crate::app::Takeover,
    ) -> BoxFuture<'a, Result<()>> {
        Box::pin(async move {
            self.begin();
            self.inner.apply_takeover(takeover).await
        })
    }

    /// Stops syncing. The stores stay. A restore or a login under way ends
    /// first, without starting the account.
    /// Wakes the account's presence to look at the app's background again.
    pub(crate) fn wake_presence(&self) {
        if let Phase::Active(active) = &*self.inner.phase.borrow() {
            active.presence.woken();
        }
    }

    /// Whether a renewal still needs this account to stay alive.
    pub fn renewing_session(&self) -> bool {
        self.inner.refresh_gate.in_flight()
    }

    /// Whether a renewal of the session is under way, as it changes: from
    /// its request until its answer is stored.
    pub fn renewals(&self) -> tokio::sync::watch::Receiver<bool> {
        self.inner.refresh_gate.renewals()
    }

    /// Waits for a renewal of the session under way to be stored, and lets
    /// none start after it: the process is about to be ended without a
    /// shutdown. A renewal the homeserver carried out whose answer was never
    /// stored would leave the session with tokens the homeserver no longer
    /// takes.
    pub async fn close_renewals(&self) {
        self.inner.refresh_gate.close().await;
    }

    /// Stops the account, for the process to exit or another worker to take
    /// its stores over: the sync, the send queue, the commands and the tasks.
    /// Once it returns, nothing of this run writes to the stores any more,
    /// unless something did not end in time, which is logged; it can make no
    /// request then.
    ///
    /// Nothing that hangs keeps it: each wait has a bound. What did not end
    /// in time is cut off where it stands, and stays as it was: a message in
    /// the queue goes out in the next run under the same transaction ID,
    /// which the homeserver takes once, and one that was not queued yet is
    /// still the page's, which hands it over again under its own ID.
    ///
    /// Boxed: see `apply_takeover`.
    #[inline(never)]
    pub fn shutdown(&self) -> BoxFuture<'_, ()> {
        Box::pin(self.shut_down())
    }

    async fn shut_down(&self) {
        self.inner.close(Closing::ShutDown);
        self.inner.refresh_gate.close().await;
        // A logout or a removal can take a while on a slow homeserver. The
        // process is exiting: past the patience, the sync is stopped
        // whatever else is under way.
        let _turn = matrix_sdk::timeout::timeout(self.inner.lifecycle.lock(), STOP_PATIENCE)
            .await
            .ok();
        let phase = self.inner.phase.borrow().clone();
        if let Phase::Active(active) = phase {
            // A call is left while the session still works.
            active.end_calls(LEAVE_PATIENCE).await;
            stop_sync(&active.sync).await;
            // What is queued stays for the next run; nothing more of it goes
            // out in this one.
            let queue = active.client.send_queue();
            queue.set_enabled(false).await;
            // A command that comes from here on waits, and is refused below.
            self.inner.phase.send_replace(Phase::Starting);
            // Before the wait too: a host may end the process during it.
            Box::pin(active.save_kept(true)).await;
            self.inner.finish_commands(FINISH_PATIENCE).await;
            // Before the tasks are waited for, some of which wait for an
            // answer of the homeserver.
            active.client.http_client().end_requests(ANSWERS_PATIENCE);
            active.stop_tasks_and_writes().await;
            // One of the tasks may have started a room's queue again.
            queue.set_enabled(false).await;
            active.search.close().await;
            let client = active.client.clone();
            drop((queue, active));
            cache::let_go(&client, LET_GO_PATIENCE).await;
        }
        self.inner.phase.send_replace(Phase::NoSession);
    }

    /// Ends the session on the homeserver if it can, then deletes everything
    /// this device stored for the account. Says whether the homeserver took
    /// the end of the session. One that fails part way can be called again
    /// to finish; the account does not start again either way.
    ///
    /// Boxed: see `apply_takeover`.
    #[inline(never)]
    pub fn wipe(&self) -> BoxFuture<'_, Result<bool>> {
        Box::pin(async move {
            // What it stored is found by its restore, as for any account.
            self.begin();
            self.inner.wipe().await
        })
    }
}

fn reply<C: Command>(result: C::Result) -> Result<Value> {
    to_json(&result)
}

impl Inner {
    /// Whether the account shows its session as refused by the homeserver
    /// (which may take it again), not signed out.
    fn shown_refused(&self) -> bool {
        matches!(
            self.summary.get().attention,
            Some(Attention::LoggedOut | Attention::SoftLogout)
        )
    }

    /// Stops every upload in flight, for a session that ends: nothing of it
    /// goes out anymore.
    pub(super) fn stop_uploads(&self) {
        let uploads = self.uploads.lock().unwrap().drain();
        for abort in uploads {
            abort.abort();
        }
    }

    fn keep_command(&self, abort: futures_util::future::AbortHandle) -> u64 {
        let mut commands = self.commands.lock().unwrap();
        commands.next += 1;
        let number = commands.next;
        commands.running.insert(number, abort);
        number
    }

    /// Stops every command in flight that works on the session, for a
    /// session that ended: none goes on with its client.
    pub(super) fn stop_commands(&self) {
        let commands: Vec<_> = self
            .commands
            .lock()
            .unwrap()
            .running
            .drain()
            .map(|(_, abort)| abort)
            .collect();
        for abort in commands {
            abort.abort();
        }
    }

    /// Waits for the commands in flight that work on the session to finish,
    /// for `patience` at most, then stops those still running: a clear of the
    /// cache and a shutdown let what they write reach the stores before they
    /// go on. Those that come meanwhile are not waited for: they wait for the
    /// account to run again.
    pub(super) async fn finish_commands(&self, patience: Duration) {
        let running: std::collections::HashSet<u64> = self
            .commands
            .lock()
            .unwrap()
            .running
            .keys()
            .copied()
            .collect();
        let pending = || {
            let commands = self.commands.lock().unwrap();
            running
                .iter()
                .any(|number| commands.running.contains_key(number))
        };
        let finished = async {
            while pending() {
                matrix_sdk::sleep::sleep(Duration::from_millis(50)).await;
            }
        };
        if matrix_sdk::timeout::timeout(finished, patience)
            .await
            .is_err()
        {
            let stopped: Vec<_> = {
                let mut commands = self.commands.lock().unwrap();
                running
                    .iter()
                    .filter_map(|number| commands.running.remove(number))
                    .collect()
            };
            tracing::warn!(
                commands = stopped.len(),
                "stopping the commands that did not finish in time"
            );
            for abort in stopped {
                abort.abort();
            }
        }
    }

    /// `media.upload`, or `timeline.sendAttachment` with `direct`. With a
    /// progress name, the connection that asked hears how far the upload got
    /// through `uploadProgress` events. `attempt` tells this attempt apart
    /// from others under the same name.
    async fn upload(
        &self,
        conn: &Arc<Connection>,
        key: &str,
        request: Request,
        attempt: Option<u64>,
        beat: &Arc<Beat>,
        bound: &Bound,
    ) -> Result<Value> {
        // Refused before a file is taken, and the session checked again
        // after: a file staged for one sign-in never goes out as another.
        self.bound(bound).await?;
        let take = |id: String| async move {
            self.host
                .take_file(&id)
                .await
                .ok_or_else(|| BackendError::not_found("the host does not have this file"))
        };
        let progress = SharedObservable::new(TransmissionProgress::default());
        let name = match &request {
            Request::MediaUpload(params) => params.progress.clone(),
            Request::TimelineSendAttachment(params) => params.direct.clone(),
            _ => None,
        };
        if let Some(name) = name {
            let mut updates = progress.subscribe();
            let conn = conn.clone();
            // Under the name the connection gave the account.
            let account = key.to_owned();
            let beat = beat.clone();
            // Ends with the upload, which drops the last observable.
            spawn(async move {
                while let Some(update) = updates.next().await {
                    // The upload got on, though its request was not woken.
                    beat.got_on();
                    // Nothing of it is on its way before it is tried again.
                    if update.total == 0 {
                        continue;
                    }
                    let data = UploadProgress {
                        progress: name.clone(),
                        current: update.current as u64,
                        total: update.total as u64,
                    };
                    if let Ok(data) = serde_json::to_value(data) {
                        conn.send(Down::Event {
                            account: Some(account.clone()),
                            kind: "uploadProgress".to_owned(),
                            data,
                        });
                    }
                }
            });
        }
        match request {
            Request::MediaUpload(params) => {
                let data = take(params.file.id.clone()).await?;
                let active = self.bound(bound).await?;
                reply::<MediaUpload>(active.upload(params, data, progress).await?)
            }
            Request::TimelineSendAttachment(params) => {
                let data = take(params.file.id.clone()).await?;
                let thumbnail = match &params.thumbnail {
                    Some(thumbnail) => Some(take(thumbnail.file.id.clone()).await?),
                    None => None,
                };
                let active = self.bound(bound).await?;
                let name = params.direct.clone();
                let claim = || match (name, attempt) {
                    (Some(name), Some(attempt)) => self.uploads.lock().unwrap().end(&name, attempt),
                    _ => true,
                };
                reply::<TimelineSendAttachment>(
                    active
                        .send_attachment_direct(params, data, thumbnail, progress, claim)
                        .await?,
                )
            }
            _ => Err(BackendError::internal("not an upload")),
        }
    }

    /// The session a command, stream or media read accepted now is bound
    /// to (see `Bound`); with `sign_in`, only if it is that sign-in's.
    pub(crate) fn bind(&self, sign_in: Option<&str>) -> Bound {
        match &*self.phase.borrow() {
            Phase::Active(active) if sign_in.is_none_or(|s| s == active.sign_in) => {
                Bound::Session(Arc::downgrade(active))
            }
            Phase::Active(_) => Bound::Refused(signed_out()),
            Phase::Starting => Bound::Restore(sign_in.map(str::to_owned)),
            Phase::NoSession if sign_in.is_some() => Bound::Refused(signed_out()),
            Phase::NoSession => Bound::Refused(BackendError::not_found("not logged in")),
            Phase::Failed(error) => Bound::Refused(BackendError::internal(format!(
                "session not restored: {error}"
            ))),
        }
    }

    /// The session `bound` names, while it runs.
    pub(crate) async fn bound(&self, bound: &Bound) -> Result<Arc<Active>> {
        match bound {
            Bound::Session(session) => match (session.upgrade(), &*self.phase.borrow()) {
                (Some(active), Phase::Active(now)) if Arc::ptr_eq(&active, now) => Ok(active),
                _ => Err(signed_out()),
            },
            Bound::Restore(sign_in) => {
                let active = self.active().await?;
                if !active.restored || sign_in.as_ref().is_some_and(|s| *s != active.sign_in) {
                    return Err(signed_out());
                }
                Ok(active)
            }
            Bound::Refused(error) => Err(error.clone()),
        }
    }

    /// Whether the session in force, if any, is the one `bound` names: a
    /// logout accepted for one session never ends a later one.
    fn still_bound(&self, bound: &Bound) -> bool {
        match (&*self.phase.borrow(), bound) {
            (Phase::Active(now), Bound::Session(session)) => session
                .upgrade()
                .is_some_and(|active| Arc::ptr_eq(&active, now)),
            (Phase::Active(now), Bound::Restore(sign_in)) => {
                now.restored && sign_in.as_ref().is_none_or(|s| *s == now.sign_in)
            }
            (Phase::Active(_), Bound::Refused(_)) => false,
            _ => true,
        }
    }

    /// The logged-in account, once a restore in progress has finished.
    pub(crate) async fn active(&self) -> Result<Arc<Active>> {
        let mut phase = self.phase.subscribe();
        loop {
            match phase.borrow_and_update().clone() {
                Phase::Active(active) => return Ok(active),
                Phase::NoSession => return Err(BackendError::not_found("not logged in")),
                Phase::Failed(error) => {
                    return Err(BackendError::internal(format!(
                        "session not restored: {error}"
                    )));
                }
                Phase::Starting => {}
            }
            if phase.changed().await.is_err() {
                return Err(BackendError::internal("account closed"));
            }
        }
    }

    fn closing(&self) -> bool {
        *self.closing.borrow() != Closing::Open
    }

    /// Marks the account as going: nothing starts it from now on.
    fn close(&self, how: Closing) {
        // An account that waits to begin: a shutdown leaves it as it is, a
        // removal finds what it stored by its restore.
        self.start.send_if_modified(|start| {
            let waiting = *start == Start::Waiting;
            if waiting {
                *start = match how {
                    Closing::Removed => Start::Begin,
                    _ => Start::Skip,
                };
            }
            waiting
        });
        self.closing.send_if_modified(|closing| {
            // A removal is not undone by the shutdown that may follow.
            if *closing == Closing::Removed || *closing == how {
                return false;
            }
            *closing = how;
            true
        });
    }

    /// Runs `work` unless the account is shut down or removed first, in
    /// which case it is dropped where it stands. A removal lets a request
    /// that may make a session come back first (`asking`): dropped, it would
    /// leave a device on the homeserver that nobody knows of. One that still
    /// waits to be sent, as the homeserver refuses requests for a while, is
    /// not sent any more.
    async fn unless_closing<T>(
        &self,
        asking: &Asking,
        work: impl std::future::Future<Output = Result<T>>,
    ) -> Result<T> {
        let mut closing = self.closing.subscribe();
        let mut out = asking.out.subscribe();
        let closed = async move {
            let how = match closing.wait_for(|c| *c != Closing::Open).await {
                Ok(how) => *how,
                // The account itself is gone.
                Err(_) => Closing::ShutDown,
            };
            if how == Closing::Removed {
                asking.client.http_client().end_requests(MADE_PATIENCE);
                let _ = out.wait_for(|out| !*out).await;
            }
            how
        };
        pin_mut!(work, closed);
        match select(work, closed).await {
            Either::Left((Err(error), _)) => {
                let removed = Some(*self.closing.borrow()).filter(|how| *how == Closing::Removed);
                Err(removed.and_then(Closing::error).unwrap_or(error))
            }
            Either::Left((result, _)) => result,
            Either::Right((how, _)) => Err(how.error().unwrap_or_else(|| {
                BackendError::new(ErrorCode::Cancelled, "the account was shut down")
            })),
        }
    }

    /// Changes the summary under its lock, so that changes made at the same
    /// time (the sync's state, a login's "Ready") never undo each other. `f`
    /// must not read the summary itself.
    pub(crate) fn update_summary(&self, f: impl FnOnce(&mut AccountSummary)) {
        self.summary.update_if(|summary| {
            let before = summary.clone();
            f(summary);
            *summary != before
        });
    }

    fn dispatch<'a>(
        self: &'a Arc<Self>,
        request: Request,
        asker: &'a Asker,
        bound: &'a Bound,
    ) -> Work<'a> {
        match request {
            Request::AuthDiscover(p) => op!(reply::<AuthDiscover>(self.discover(p).await?)),
            Request::AuthLoginPassword(p) => {
                op!(reply::<AuthLoginPassword>(self.login_password(p).await?))
            }
            Request::AuthSsoUrl(p) => op!(reply::<AuthSsoUrl>(self.sso_url(p).await?)),
            Request::AuthLoginToken(p) => op!(reply::<AuthLoginToken>(self.login_token(p).await?)),
            Request::AuthLoginSso(p) => op!(reply::<AuthLoginSso>(self.login_sso(p).await?)),
            Request::AuthLoginQr(p) => {
                op!(reply::<AuthLoginQr>(
                    Box::pin(self.login_qr(p, asker)).await?
                ))
            }
            Request::AuthQrCheckCode(p) => {
                op!(reply::<AuthQrCheckCode>(self.qr.check_code(&p).await?))
            }
            Request::AuthQrCancel(p) => op!({
                self.qr.cancel(p);
                reply::<AuthQrCancel>(())
            }),
            Request::DevicesLinkSupport(_) => op!(reply::<DevicesLinkSupport>(
                self.bound(bound).await?.link_support().await?
            )),
            Request::DevicesLink(p) => op!({
                let active = self.bound(bound).await?;
                Box::pin(active.link_device(p, asker)).await?;
                reply::<DevicesLink>(())
            }),
            Request::DevicesLinkCheckCode(p) => op!(reply::<DevicesLinkCheckCode>(
                self.bound(bound).await?.qr.check_code(&p).await?
            )),
            Request::DevicesLinkCancel(p) => op!({
                self.bound(bound).await?.qr.cancel(p);
                reply::<DevicesLinkCancel>(())
            }),
            Request::AuthRegisterFlows(p) => {
                op!(reply::<AuthRegisterFlows>(self.register_flows(p).await?))
            }
            Request::AuthRegister(p) => op!(reply::<AuthRegister>(self.register(p, asker).await?)),
            Request::AuthResetPassword(p) => op!(reply::<AuthResetPassword>(
                self.reset_password(p, asker).await?
            )),
            Request::AuthLogout(_) => op!(reply::<AuthLogout>(self.logout(bound).await?)),
            Request::PresenceInUse(_) => op!({
                self.bound(bound).await?.presence.in_use();
                reply::<dirac_protocol::PresenceInUse>(())
            }),
            Request::ProfileRefresh(_) => op!(reply::<dirac_protocol::ProfileRefresh>(
                self.bound(bound).await?.refresh_profile().await?
            )),
            Request::SessionNetworkChanged(_) => op!({
                self.bound(bound).await?.client.renew_sync();
                reply::<dirac_protocol::SessionNetworkChanged>(())
            }),
            Request::SessionSyncStalls(_) => op!(reply::<dirac_protocol::SessionSyncStalls>(
                stall::noted(&*self.host, &self.slot).await
            )),
            Request::AccountClearCache(_) => op!({
                // Only for the session the asker is bound to, let go at once,
                // since the clear waits for its client to go. An account that
                // failed has no session to be bound to: a clear left to finish
                // is finished then (`clear_cache` refuses anything else).
                let failed = matches!(*self.phase.borrow(), Phase::Failed(_));
                match bound {
                    Bound::Refused(_) if failed => {}
                    _ => drop(self.bound(bound).await?),
                }
                Box::pin(self.clear_cache()).await?;
                reply::<dirac_protocol::AccountClearCache>(())
            }),

            Request::TimelinePaginate(p) => op!(reply::<TimelinePaginate>(
                self.bound(bound).await?.paginate(p).await?
            )),
            Request::TimelineFillGap(p) => op!(reply::<TimelineFillGap>(
                self.bound(bound).await?.fill_gap(p).await?
            )),
            Request::ThreadsMore(p) => op!(reply::<ThreadsMore>(
                self.bound(bound).await?.more_threads(p).await?
            )),
            Request::TimelineSend(p) => {
                op!(reply::<TimelineSend>(
                    self.bound(bound).await?.send(p).await?
                ))
            }
            Request::TimelineSendConfirmed(p) => op!(reply::<TimelineSendConfirmed>(
                self.bound(bound).await?.send_confirmed(p).await?
            )),
            Request::TimelineSendAttachment(p) => op!({
                let take = |id: &str| {
                    let host = self.host.clone();
                    let id = id.to_owned();
                    async move {
                        host.take_file(&id).await.ok_or_else(|| {
                            BackendError::not_found("the host does not have this file")
                        })
                    }
                };
                let data = take(&p.file.id).await?;
                let thumbnail = match &p.thumbnail {
                    Some(thumbnail) => Some(take(&thumbnail.file.id).await?),
                    None => None,
                };
                reply::<TimelineSendAttachment>(
                    self.bound(bound)
                        .await?
                        .send_attachment(p, data, thumbnail)
                        .await?,
                )
            }),
            Request::TimelineEdit(p) => op!({
                let name = p.edit_id.clone();
                let cancel = name.as_ref().and_then(|name| {
                    let edits = self.edits.lock().unwrap();
                    edits.get(name).map(watch::Sender::subscribe)
                });
                let edited = Box::pin(self.bound(bound).await?.edit(p, cancel)).await;
                if let Some(name) = name {
                    self.edits.lock().unwrap().remove(&name);
                }
                reply::<TimelineEdit>(edited?)
            }),
            Request::TimelineRedact(p) => op!(reply::<TimelineRedact>(
                self.bound(bound).await?.redact(p).await?
            )),
            Request::TimelineReact(p) => {
                op!(reply::<TimelineReact>(
                    self.bound(bound).await?.react(p).await?
                ))
            }
            Request::EmojiImportUsage(p) => op!(reply::<EmojiImportUsage>(
                self.bound(bound).await?.import_emoji_usage(p).await?
            )),
            Request::TimelineRetry(p) => {
                op!(reply::<TimelineRetry>(
                    self.bound(bound).await?.retry(p).await?
                ))
            }
            Request::TimelineCancel(p) => op!(reply::<TimelineCancel>(
                self.bound(bound).await?.cancel(p).await?
            )),
            Request::TimelineMarkRead(p) => op!(reply::<TimelineMarkRead>(
                awake(self.bound(bound).await?.mark_read(p)).await?
            )),
            Request::EventDecryptionInfo(p) => op!(reply::<EventDecryptionInfo>(
                self.bound(bound).await?.event_decryption_info(p).await?
            )),
            Request::EventRaw(p) => {
                op!(reply::<EventRaw>(
                    self.bound(bound).await?.event_raw(p).await?
                ))
            }
            Request::EventItemGet(p) => op!(reply::<EventItemGet>(
                self.bound(bound).await?.one_event_item(p).await?
            )),

            Request::RoomCreate(p) => {
                op!(reply::<RoomCreate>(
                    self.bound(bound).await?.create(p).await?
                ))
            }
            Request::RoomJoin(p) => op!(reply::<RoomJoin>(self.bound(bound).await?.join(p).await?)),
            Request::RoomLeave(p) => {
                op!(reply::<RoomLeave>(self.bound(bound).await?.leave(p).await?))
            }
            #[cfg(not(target_family = "wasm"))]
            Request::PrefetchRoomChoice(p) => op!(reply::<dirac_protocol::PrefetchRoomChoice>(
                self.bound(bound).await?.room_prefetch(p)?
            )),
            #[cfg(not(target_family = "wasm"))]
            Request::PrefetchSetRoomChoice(p) => {
                op!(reply::<dirac_protocol::PrefetchSetRoomChoice>(
                    self.bound(bound).await?.set_room_prefetch(p).await?
                ))
            }
            #[cfg(not(target_family = "wasm"))]
            Request::PrefetchSetLinkPreviews(p) => {
                op!(reply::<dirac_protocol::PrefetchSetLinkPreviews>(
                    self.bound(bound).await?.set_link_previews(p).await?
                ))
            }
            #[cfg(target_family = "wasm")]
            Request::PrefetchRoomChoice(_)
            | Request::PrefetchSetRoomChoice(_)
            | Request::PrefetchSetLinkPreviews(_) => op!(Err(BackendError::unsupported(
                "the web app does not pre-fetch media"
            ))),
            Request::RoomForget(p) => {
                op!(reply::<RoomForget>(
                    self.bound(bound).await?.forget(p).await?
                ))
            }
            Request::RoomInvite(p) => {
                op!(reply::<RoomInvite>(
                    self.bound(bound).await?.invite(p).await?
                ))
            }
            Request::RoomKick(p) => op!(reply::<RoomKick>(self.bound(bound).await?.kick(p).await?)),
            Request::RoomBan(p) => op!(reply::<RoomBan>(self.bound(bound).await?.ban(p).await?)),
            Request::RoomUnban(p) => {
                op!(reply::<RoomUnban>(self.bound(bound).await?.unban(p).await?))
            }
            Request::RoomShareHistory(p) => op!(reply::<RoomShareHistory>(
                self.bound(bound).await?.share_history(p).await?
            )),
            Request::RoomSetState(p) => op!(reply::<RoomSetState>(
                self.bound(bound).await?.set_state(p).await?
            )),
            Request::RoomSetPinned(p) => op!(reply::<RoomSetPinned>(
                awake(self.bound(bound).await?.set_pinned(p)).await?
            )),
            Request::RoomGetState(p) => op!(reply::<RoomGetState>(
                self.bound(bound).await?.get_state(p).await?
            )),
            Request::RoomGetStates(p) => op!(reply::<RoomGetStates>(
                self.bound(bound).await?.get_states(p).await?
            )),
            Request::RoomDropTyping(p) => op!(reply::<RoomDropTyping>(
                self.bound(bound).await?.drop_typing(p)?
            )),
            Request::RoomSetTyping(p) => op!(reply::<RoomSetTyping>(
                self.bound(bound).await?.set_typing(p).await?
            )),
            Request::RoomPrepareToEncrypt(p) => op!(reply::<RoomPrepareToEncrypt>(
                self.bound(bound).await?.prepare_to_encrypt(p).await?
            )),
            Request::RoomLoadDeparted(p) => op!(reply::<RoomLoadDeparted>(
                self.bound(bound).await?.load_departed(p).await?
            )),
            Request::RoomVia(p) => op!(reply::<RoomVia>(self.bound(bound).await?.via(p).await?)),
            Request::RoomEventAt(p) => op!(reply::<RoomEventAt>(
                self.bound(bound).await?.event_at(p).await?
            )),
            Request::RoomMarkRead(p) => op!(reply::<RoomMarkRead>(
                awake(self.bound(bound).await?.mark_room_read(p)).await?
            )),
            Request::RoomsMarkRead(p) => op!(reply::<RoomsMarkRead>(
                awake(self.bound(bound).await?.mark_rooms_read(p)).await
            )),
            Request::RoomWarm(p) => op!(reply::<RoomWarm>(self.bound(bound).await?.warm(p).await?)),
            Request::RoomMentions(p) => op!(reply::<RoomMentions>(
                self.bound(bound).await?.mentions(p).await?
            )),
            Request::RoomMention(p) => {
                op!(reply::<RoomMention>(
                    self.bound(bound).await?.mention(p).await?
                ))
            }
            Request::RoomMentionsLoaded(p) => op!(reply::<RoomMentionsLoaded>(
                self.bound(bound).await?.mentions_loaded(p).await?
            )),
            Request::RoomMentionNames(p) => op!(reply::<RoomMentionNames>(
                self.bound(bound).await?.names_to_mention(p).await?
            )),
            // Answered before dispatch.
            Request::RoomStopMentions(_) => op!(reply::<RoomStopMentions>(())),
            Request::TimelineCancelEdit(_) => op!(reply::<TimelineCancelEdit>(())),
            Request::SearchMessages(p) => op!(reply::<SearchMessages>(
                self.bound(bound).await?.search_messages(p).await?
            )),
            Request::SearchCount(p) => op!(reply::<SearchCount>(
                self.bound(bound).await?.search_count(p).await?
            )),
            Request::SearchSuggest(p) => op!(reply::<SearchSuggest>(
                self.bound(bound).await?.search_suggest(p).await?
            )),
            Request::SearchEmoji(p) => op!(reply::<SearchEmoji>(
                self.bound(bound).await?.search_emoji(p).await?
            )),
            Request::SearchMessage(p) => op!(reply::<SearchMessage>(
                self.bound(bound).await?.search_message(p).await?
            )),
            Request::SearchPickRoom(p) => op!(reply::<SearchPickRoom>(
                self.bound(bound).await?.search_pick_room(p).await?
            )),
            Request::SearchForgetRoom(p) => op!(reply::<SearchForgetRoom>(
                self.bound(bound).await?.search_forget_room(p).await?
            )),
            Request::SearchReset(p) => op!(reply::<SearchReset>(
                self.bound(bound).await?.search_reset(p).await?
            )),
            Request::SearchSetIndexing(p) => op!(reply::<SearchSetIndexing>(
                self.bound(bound).await?.search_set_indexing(p).await?
            )),
            Request::RoomCheckMembership(p) => op!({
                let active = self.bound(bound).await?;
                let room_id = Active::room_id(&p.room_id)?;
                active.check_room(&room_id).await?;
                reply::<RoomCheckMembership>(())
            }),
            Request::NotificationsLocal(_) => op!(reply::<NotificationsLocal>(
                self.bound(bound).await?.local_notifications().await
            )),
            Request::NotificationsList(p) => op!(reply::<NotificationsList>(
                self.bound(bound).await?.list_notifications(p).await?
            )),
            Request::NotificationsStillUnread(p) => op!(reply::<NotificationsStillUnread>(
                self.bound(bound).await?.still_unread(p).await
            )),
            Request::NotificationsCanDeliver(p) => op!(reply::<NotificationsCanDeliver>(
                self.bound(bound).await?.can_deliver(p).await
            )),
            Request::NotificationsInFront(p) => op!({
                self.bound(bound).await?.in_front(p).await?;
                reply::<NotificationsInFront>(())
            }),
            Request::NotificationsSetRules(p) => op!(reply::<NotificationsSetRules>(
                self.set_unread_rules(p).await?
            )),
            Request::NotificationsMuteRoom(p) => op!(reply::<NotificationsMuteRoom>(
                self.bound(bound).await?.mute_room(p).await?
            )),
            Request::NotificationsSetBlockedMention(p) => {
                op!(reply::<NotificationsSetBlockedMention>(
                    self.bound(bound).await?.set_blocked_mention(p).await?
                ))
            }
            Request::NotificationsAck(p) => op!({
                self.bound(bound).await?.pushes.ack(p);
                reply::<NotificationsAck>(())
            }),
            Request::SettingsSet(p) => op!(reply::<SettingsSet>(
                self.bound(bound).await?.set_settings(p).await?
            )),
            Request::SettingsOffer(p) => op!(reply::<SettingsOffer>(
                self.bound(bound).await?.offer_settings(p).await?
            )),
            Request::SettingsChoose(p) => op!(reply::<SettingsChoose>(
                self.bound(bound).await?.choose_settings(p).await?
            )),
            Request::AccountSetData(p) => op!(reply::<AccountSetData>(
                self.bound(bound).await?.set_account_data(p).await?
            )),
            Request::AccountArrange(p) => op!(reply::<AccountArrange>(
                self.bound(bound).await?.arrange(p).await?
            )),
            Request::AccountListData(p) => op!(reply::<AccountListData>(
                self.bound(bound).await?.list_account_data(p).await?
            )),
            Request::CryptoRecover(p) => op!(reply::<CryptoRecover>(
                self.bound(bound).await?.recover(p).await?
            )),
            Request::CryptoEnableRecovery(p) => op!(reply::<CryptoEnableRecovery>(
                self.bound(bound).await?.enable_recovery(p).await?
            )),
            Request::AccountDeactivate(p) => op!(reply::<AccountDeactivate>(
                self.delete_account(bound, p, asker).await?
            )),
            Request::AccountDeletionCheck(_) => {
                op!(reply::<AccountDeletionCheck>(self.deletion_check().await))
            }
            Request::AccountFinishDeletion(_) => op!(reply::<AccountFinishDeletion>(
                self.finish_deletion().await?
            )),
            Request::AccountNotePageDeletion(p) => op!(reply::<AccountNotePageDeletion>(
                self.note_page_deletion(p).await?
            )),
            Request::CryptoResetIdentity(p) => op!(reply::<CryptoResetIdentity>(
                self.bound(bound).await?.reset_identity(p, asker).await?
            )),
            Request::CryptoChangeRecoveryKey(p) => op!(reply::<CryptoChangeRecoveryKey>(
                self.bound(bound).await?.change_recovery_key(p).await?
            )),
            Request::CryptoKeepRecoveryKey(p) => op!(reply::<CryptoKeepRecoveryKey>(
                self.bound(bound).await?.keep_recovery_key(p).await?
            )),
            Request::CryptoDropRecoveryKey(p) => op!(reply::<CryptoDropRecoveryKey>(
                self.bound(bound).await?.drop_recovery_key(p).await?
            )),
            Request::CryptoRequestDeviceVerification(p) => {
                op!(reply::<CryptoRequestDeviceVerification>(
                    self.bound(bound)
                        .await?
                        .request_device_verification(p)
                        .await?,
                ))
            }
            Request::CryptoCancelReset(p) => op!(reply::<CryptoCancelReset>(
                self.bound(bound).await?.cancel_reset(p).await?
            )),
            Request::CryptoStagedRecoveryKey(_) => op!(reply::<CryptoStagedRecoveryKey>(
                self.bound(bound).await?.staged_recovery_key().await?
            )),
            Request::CryptoBackupDeletionPlan(_) => op!(reply::<CryptoBackupDeletionPlan>(
                self.bound(bound).await?.backup_deletion_plan().await?,
            )),
            Request::CryptoDeleteBackup(p) => op!(reply::<CryptoDeleteBackup>(
                self.bound(bound).await?.delete_backup(p).await?
            )),
            Request::CryptoSetUpBackup(p) => op!(reply::<CryptoSetUpBackup>(
                self.bound(bound).await?.set_up_backup(p).await?
            )),
            Request::CryptoBackupInfo(_) => op!(reply::<CryptoBackupInfo>(
                self.bound(bound).await?.backup_info().await?
            )),
            Request::CryptoRestoreBackup(_) => op!(reply::<CryptoRestoreBackup>(
                self.bound(bound).await?.restore_backup().await?
            )),
            Request::CryptoExportKeys(p) => op!(reply::<CryptoExportKeys>(
                self.bound(bound).await?.export_keys(p, &self.host).await?
            )),
            Request::CryptoImportKeys(p) => op!({
                let file =
                    self.host.take_file(&p.file.id).await.ok_or_else(|| {
                        BackendError::not_found("the host does not have this file")
                    })?;
                reply::<CryptoImportKeys>(
                    self.bound(bound)
                        .await?
                        .import_keys(p, file, &self.host)
                        .await?,
                )
            }),
            Request::VerificationRequest(p) => op!(reply::<VerificationRequest>(
                self.bound(bound).await?.request_verification(p).await?
            )),
            Request::VerificationRequestUser(p) => op!(reply::<VerificationRequestUser>(
                self.bound(bound)
                    .await?
                    .request_user_verification(p)
                    .await?,
            )),
            Request::UserVerificationOf(p) => op!(reply::<UserVerificationOf>(
                self.bound(bound).await?.user_verification(p).await?
            )),
            Request::VerificationAccept(p) => op!(reply::<VerificationAccept>(
                self.bound(bound).await?.accept_verification(p).await?
            )),
            Request::VerificationStartSas(p) => op!(reply::<VerificationStartSas>(
                self.bound(bound).await?.start_sas_verification(p).await?
            )),
            Request::VerificationScan(p) => op!(reply::<VerificationScan>(
                self.bound(bound).await?.scan_verification(p).await?
            )),
            Request::VerificationConfirm(p) => op!(reply::<VerificationConfirm>(
                self.bound(bound).await?.confirm_verification(p).await?
            )),
            Request::VerificationCancel(p) => op!(reply::<VerificationCancel>(
                self.bound(bound).await?.cancel_verification(p).await?
            )),
            Request::DevicesRename(p) => op!(reply::<DevicesRename>(
                self.bound(bound).await?.rename_device(p).await?
            )),
            Request::DevicesDelete(p) => op!(reply::<DevicesDelete>(
                self.bound(bound).await?.delete_devices(p, asker).await?
            )),
            Request::DevicesAccountManagement(p) => {
                op!(reply::<dirac_protocol::DevicesAccountManagement>(
                    self.bound(bound).await?.account_management(p).await
                ))
            }
            Request::DevicesRefresh(_) => op!({
                let active = self.bound(bound).await?;
                let _ = active.devices_changed.send(());
                reply::<dirac_protocol::DevicesRefresh>(())
            }),
            // Goes through `Account::request`, which knows who asked.
            Request::MediaUpload(_) | Request::MediaCancelUpload(_) => {
                op!(Err(BackendError::internal("an upload went astray")))
            }
            Request::ProfileSetDisplayName(p) => op!({
                let active = self.bound(bound).await?;
                let name = active.set_display_name(p).await?;
                self.update_summary(|s| s.display_name = name);
                active.keep_profile(self).await;
                reply::<ProfileSetDisplayName>(())
            }),
            Request::ProfileSetAvatar(p) => op!({
                let active = self.bound(bound).await?;
                let url = active.set_avatar(p).await?;
                self.update_summary(|s| s.avatar_url = url);
                active.keep_profile(self).await;
                reply::<ProfileSetAvatar>(())
            }),
            Request::UserNamesShared(p) => op!(reply::<UserNamesShared>(
                self.bound(bound).await?.names_shared(p).await?
            )),
            Request::UserRoomsOf(p) => op!(reply::<UserRoomsOf>(
                self.bound(bound).await?.user_rooms(p).await?
            )),
            Request::UserIgnore(p) => op!(reply::<UserIgnore>(
                self.bound(bound).await?.ignore(p, true).await?
            )),
            Request::UserUnignore(p) => op!(reply::<UserUnignore>(
                self.bound(bound).await?.ignore(p, false).await?
            )),
            Request::UserGiveUpVerification(p) => op!(reply::<UserGiveUpVerification>(
                self.bound(bound).await?.give_up_verification(p).await?
            )),
            Request::HomeserverFeaturesOf(_) => op!(reply::<HomeserverFeaturesOf>(
                self.bound(bound).await?.homeserver_features().await?
            )),
            Request::RawRequest(p) => op!(reply::<RawRequest>(
                self.bound(bound).await?.page_raw_request(p).await?
            )),
            Request::CallFromWidget(p) => op!(reply::<CallFromWidget>(
                self.bound(bound)
                    .await?
                    .call_from_widget(p, asker.connection())
                    .await?,
            )),
            Request::CallDecline(p) => op!(reply::<CallDecline>(
                self.bound(bound).await?.call_decline(p).await?
            )),
            Request::CallTransports(_) => op!(reply::<CallTransports>(
                self.bound(bound).await?.rtc_transports().await?
            )),

            other => op!(Err(BackendError::bad_request(format!(
                "{} is not an account command",
                other.name()
            )))),
        }
    }

    async fn stream(
        self: &Arc<Self>,
        subscribe: Subscribe,
        emitter: &Emitter,
        bound: &Bound,
    ) -> Result<()> {
        // The one stream of an account that is not signed in yet.
        if let Subscribe::AuthQrStream(_) = subscribe {
            return self.qr.stream(emitter).await;
        }
        let active = &self.bound(bound).await?;
        // Readying rooms in the background waits while the page opens streams.
        warm::note_page_work();
        let run: Boxed<'_, Result<()>> = match subscribe {
            Subscribe::SessionStream(_) => work(move || active.session_stream(emitter)),
            Subscribe::KeyBackupStream(_) => work(move || active.key_backup_stream(emitter)),
            Subscribe::Rooms(_) => work(move || active.rooms_stream(emitter)),
            Subscribe::Spaces(_) => work(move || active.spaces_stream(emitter)),
            Subscribe::RoomStream(p) => work(move || active.room_stream(p, emitter)),
            Subscribe::Timeline(p) => work(move || active.timeline_stream(p, emitter)),
            Subscribe::Threads(p) => work(move || active.threads_stream(p, emitter)),
            Subscribe::Members(p) => work(move || active.members_stream(p, emitter)),
            Subscribe::MentionRecencyStream(p) => {
                work(move || active.mention_recency_stream(p, emitter))
            }
            Subscribe::RoomState(p) => work(move || active.room_state_stream(p, emitter)),
            Subscribe::Typing(p) => work(move || active.typing_stream(p, emitter)),
            Subscribe::EventChangesStream(p) => {
                work(move || active.event_changes_stream(p, emitter))
            }
            Subscribe::TypingRooms(_) => work(move || active.typing_rooms_stream(emitter)),
            Subscribe::Notifications(p) => work(move || active.notifications_stream(p, emitter)),
            #[cfg(not(target_family = "wasm"))]
            Subscribe::PushStream(_) => work(move || active.push_stream(emitter)),
            #[cfg(target_family = "wasm")]
            Subscribe::PushStream(_) => work(move || async move {
                emitter.snap(&dirac_protocol::push::PushState {
                    pusher: dirac_protocol::push::PusherState::NoToken,
                    error: None,
                    changed_at: None,
                    last_push_at: None,
                });
                std::future::pending().await
            }),
            Subscribe::ReadElsewhereStream(_) => {
                work(move || active.read_elsewhere_stream(emitter))
            }
            Subscribe::DevicesLinkStream(_) => work(move || active.qr.stream(emitter)),
            Subscribe::Devices(_) => work(move || active.devices_stream(emitter)),
            Subscribe::SearchIndexStream(_) => work(move || active.search_index_stream(emitter)),
            Subscribe::VerificationStream(_) => work(move || active.verification_stream(emitter)),
            Subscribe::UserVerificationStream(p) => {
                work(move || active.user_verification_stream(p, emitter))
            }
            Subscribe::ReplacedPeopleStream(p) => {
                work(move || active.replaced_people_stream(p, emitter))
            }
            Subscribe::HeldHistoryStream(p) => work(move || active.held_history_stream(p, emitter)),
            Subscribe::UserRoomsStream(p) => work(move || active.user_rooms_stream(p, emitter)),
            Subscribe::ReadersStream(p) => work(move || active.readers_stream(p, emitter)),
            Subscribe::SettingsStream(_) => work(move || active.settings_stream(emitter)),
            Subscribe::AccountData(p) => work(move || active.account_data_stream(p, emitter)),
            Subscribe::BlockedMentionsStream(_) => {
                work(move || active.blocked_mentions_stream(emitter))
            }
            Subscribe::AccountDataEvents(p) => {
                work(move || active.account_data_events_stream(p, emitter))
            }
            Subscribe::PresenceStream(p) => work(move || active.presence_stream(p, emitter)),
            Subscribe::OwnPresenceStream(_) => work(move || active.own_presence_stream(emitter)),
            Subscribe::InViewStream(_) => work(move || active.in_view_stream(emitter)),
            Subscribe::Call(p) => work(move || active.call_stream(p, emitter)),
            Subscribe::IncomingCalls(_) => work(move || active.incoming_calls_stream(emitter)),
            Subscribe::RecentEmojiStream(_) => work(move || active.recent_emoji_stream(emitter)),
            other => {
                return Err(BackendError::bad_request(format!(
                    "{} is not an account stream",
                    other.name()
                )));
            }
        };
        // A stream ends when the session it runs on does, so nothing keeps
        // the client and its stores open after that: when the account logs
        // out, and when another sign-in took its place, also one the phase
        // shows straight after this one.
        let mut phase = self.phase.subscribe();
        let logged_out = async {
            while matches!(&*phase.borrow_and_update(), Phase::Active(now) if Arc::ptr_eq(now, active))
            {
                if phase.changed().await.is_err() {
                    break;
                }
            }
        };
        pin_mut!(run, logged_out);
        // The end is looked at first: a stream whose session is over sends
        // nothing more, even what it has ready.
        match select(logged_out, run).await {
            Either::Left(_) => Err(BackendError::new(ErrorCode::Cancelled, "logged out")),
            Either::Right((result, _)) => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use matrix_sdk::executor::spawn;

    use super::{Tasks, Uploads, stop_within};

    #[test]
    fn an_upload_that_ends_leaves_a_later_one_under_its_name_alone() {
        let handle = || futures_util::future::AbortHandle::new_pair().0;
        let mut uploads = Uploads::default();
        let closed_tab = uploads.start("progress".into(), handle());
        // The tab that took over starts the upload again under the same name.
        let took_over = uploads.start("progress".into(), handle());

        // The first attempt fails late: the second keeps its handle, and
        // claims its result.
        assert!(!uploads.end("progress", closed_tab));
        assert!(uploads.end("progress", took_over));
        assert!(!uploads.end("progress", took_over), "claimed once");

        // A canceled upload cannot claim its result.
        let cancelled = uploads.start("other".into(), handle());
        assert!(uploads.cancel("other").is_some());
        assert!(!uploads.end("other", cancelled));
    }

    /// An account made while the app is in the background is in the
    /// background before its restore can start a sync.
    #[tokio::test]
    async fn an_account_made_in_the_background_starts_there() {
        use std::sync::Arc;

        let dir = std::env::temp_dir().join(format!("dirac-away-{}", crate::util::random_id()));
        let host: Arc<dyn crate::host::Host> =
            Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let app = crate::app::AppBackend::load(host.clone())
            .await
            .unwrap()
            .app;
        let away = super::AccountBackend::new_with(host.clone(), "away", app.clone(), true);
        assert!(*away.inner.background.borrow());
        let front = super::AccountBackend::new(host, "front", app);
        assert!(!*front.inner.background.borrow());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// What a spawned command holds inline stays small, whatever the
    /// commands are: each command's own future is on the heap. A task the
    /// size of the largest command overflowed a worker thread's stack in a
    /// debug build once the commands grew.
    #[tokio::test]
    async fn spawned_command_futures_stay_small() {
        use std::sync::Arc;

        use dirac_protocol::{Request, common::Empty};

        let dir = std::env::temp_dir().join(format!("dirac-size-{}", crate::util::random_id()));
        let host: Arc<dyn crate::host::Host> =
            Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
        let app = crate::app::AppBackend::load(host.clone())
            .await
            .unwrap()
            .app;
        let account = super::AccountBackend::new(host, "slot", app);
        let conn = crate::Connection::new(Arc::new(|_| {}));
        let bound = account.inner.bind(None);
        let task = super::command(
            account.inner.clone(),
            conn.clone(),
            1,
            Request::AuthLogout(Empty {}),
            bound.clone(),
            None,
        );
        let spawned = std::mem::size_of_val(&task);
        assert!(
            spawned <= super::SPAWNED_BUDGET,
            "a spawned command holds {spawned} bytes inline"
        );
        drop(task);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_task_handed_to_a_stopped_account_stops_at_once() {
        let tasks = Tasks::default();
        let (_hold, held) = tokio::sync::oneshot::channel::<()>();
        let before = spawn(async move {
            let _ = held.await;
        });
        let watched = before.abort_handle();
        tasks.keep(before);
        tasks.stop();
        // A task kept after the stop, as a verification's room can be.
        let (_hold_late, late) = tokio::sync::oneshot::channel::<()>();
        let after = spawn(async move {
            let _ = late.await;
        });
        let late_watch = after.abort_handle();
        tasks.keep(after);
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(watched.is_finished());
        assert!(
            late_watch.is_finished(),
            "a task kept after the stop runs on"
        );
    }

    #[tokio::test]
    async fn a_stop_that_never_ends_is_given_up() {
        let started = std::time::Instant::now();
        assert!(!stop_within(std::future::pending(), Duration::from_millis(200)).await);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[tokio::test]
    async fn a_stop_that_ends_is_waited_for() {
        let stop = tokio::time::sleep(Duration::from_millis(50));
        assert!(stop_within(stop, Duration::from_secs(5)).await);
    }
}
