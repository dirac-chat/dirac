//! The app's own system notifications: a follower of the backend that knows
//! every signed-in account, its rooms, what the backend announces and which
//! invitations are new. Each platform gives it an [`Output`]: D-Bus on Linux
//! (`src-tauri`), the app's Kotlin helper on Android ([`android`]), and iOS's
//! notification center on an iPhone or iPad ([`ios`]), where the system has
//! shown a push before the app hears of it ([`Output::shows_pushes`]).
//!
//! It never decides that an event notifies: the backend does, with this
//! device's rules, and announces it on the account's `notifications`
//! stream. The notifier decides whether to show it now, and when what it
//! showed goes:
//!
//! - nothing while notifications are off, nor for an account that stays
//!   quiet on this device;
//! - in the desktop app the page names each event to show ([`Trigger::Page`]),
//!   as it does in a browser, and dedupes them as it does there; on Android
//!   the notifier shows what the backend announces by itself
//!   ([`Trigger::Native`]), once per event, in this run or an earlier one
//!   (the [`ledger`]), except for the room the user has in front of them;
//! - a message's notification says what it says, or only who sent it while
//!   the user has "Show Message Content" off. One shown before its message
//!   could be decrypted gets the text once it can, while it still stands,
//!   and one whose message is deleted goes;
//! - a room's notification goes when the room is read (it had something
//!   unread and has nothing now) or left, or a push says it was read
//!   elsewhere; an account's when it signs out; every one when notifications
//!   go off. A verification request another device of the account sent is
//!   shown by the notifier on every platform whose output shows them, once,
//!   and goes when it was answered, given up or ran out. The backend
//!   announces an event only while it is unread, by the
//!   account's receipts, and checks it again before it tells it again.

#[cfg(target_os = "android")]
pub mod android;
#[cfg(any(target_os = "ios", test))]
pub mod apns;
#[cfg(any(target_os = "android", test))]
mod artwork;
#[cfg(target_os = "ios")]
pub mod ios;
pub mod ledger;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub mod wire;

/// `text` cut to a number of characters, for a system that shows less.
pub use dirac_core::cut_text;

use std::{
    collections::{HashMap, HashSet, VecDeque},
    future::Future,
    path::PathBuf,
    pin::Pin,
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use dirac_protocol::{
    Down, KeyedOp, Up,
    accounts::{AccountPhase, AccountSummary},
    calls::{IncomingCall, RingRef},
    notifications::Notification,
    push::ReadElsewhere,
    rooms::{Membership, RoomSummary},
    session::Session,
    verification::{Verification, VerificationPhase},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::NativeConnection;
use ledger::Ledger;

/// How many announced events each account keeps for the page to name.
const RECENT: usize = 64;
/// How long a request of the page waits for the backend's announcement of
/// its event to reach the notifier, which hears it at the same moment as the
/// page.
const ANNOUNCEMENT_PATIENCE: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(3)
};
/// How long after an account's first sync what an earlier run left is
/// checked against the room counts, which settle shortly after it.
const LEFT_OVER_DELAY: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(15)
};
/// How long the first new try at a lost connection or an ended stream
/// waits; each further one waits twice as long, up to `RETRY_MAX`.
const RETRY_FIRST: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(1)
};
const RETRY_MAX: Duration = Duration::from_secs(60);
const LEDGER_FILE: &str = "notifier-ledger.json";
const SETTINGS_FILE: &str = "notifier-settings.json";
const COUNTS_FILE: &str = "notifier-counts.json";
/// The type of an event announced before it could be decrypted.
const SEALED: &str = "m.room.encrypted";

/// The streams the notifier follows for each account, and in Native mode
/// the ones it follows besides.
const PAGE_STREAMS: &[&str] = &[
    "rooms",
    "notifications",
    "verification",
    "session",
    "incomingCalls",
    "readElsewhere",
];
const NATIVE_STREAMS: &[&str] = &[
    "rooms",
    "notifications",
    "verification",
    "session",
    "incomingCalls",
    "readElsewhere",
];

/// What receives everything the backend sends the notifier.
pub type Sink = Arc<dyn Fn(Down) + Send + Sync>;
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
/// Makes a connection to the process's backend that sends to the sink;
/// called again when a connection fails or ends.
pub type Connect =
    Box<dyn Fn(Sink) -> BoxFuture<'static, Result<NativeConnection, String>> + Send + Sync>;

/// What one notification stands for: one per room, one for each account's
/// invitations, one for the verification request another device of the
/// account sent, and one per call that rings.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Key {
    Room {
        account: String,
        room_id: String,
    },
    Invites {
        account: String,
    },
    SignIn {
        account: String,
    },
    /// `call` is the caller's call ([`call_of`]): its next ring replaces the
    /// last.
    Call {
        account: String,
        call: String,
    },
}

impl Key {
    pub fn account(&self) -> &str {
        match self {
            Key::Room { account, .. }
            | Key::Invites { account }
            | Key::SignIn { account }
            | Key::Call { account, .. } => account,
        }
    }

    /// The room its tap opens, when it stands for one.
    pub fn room(&self) -> Option<&str> {
        match self {
            Key::Room { room_id, .. } => Some(room_id),
            // As `call_of` writes it: the caller's ID starts with an `@`.
            Key::Call { call, .. } => call.split_once("|@").map(|(room, _)| room),
            Key::Invites { .. } | Key::SignIn { .. } => None,
        }
    }
}

/// Which notifications go.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Close {
    /// These rooms': read or left.
    Rooms {
        account: String,
        room_ids: Vec<String>,
    },
    /// The account's invitations: none is left.
    Invites { account: String },
    /// The account's verification request: it was answered, given up or ran
    /// out.
    SignIn { account: String },
    /// The ring of a call: it ended, or was answered or declined.
    Call { account: String, call: String },
    /// The account's that can be read: it was read elsewhere. Its
    /// verification request and the calls that ring stay.
    Read { account: String },
    /// The account's: it signed out or stopped.
    Account { account: String },
    /// One event's message in its room's notification: it turned out not
    /// to notify, or was redacted (Android, from a push).
    Event {
        account: String,
        room_id: String,
        event_id: String,
    },
    /// Every one: notifications went off.
    All,
    /// Every one of the accounts not among `accounts`: they were signed out
    /// or removed, perhaps while the notifier did not run (Android).
    Except { accounts: Vec<String> },
    /// The account's room notifications an earlier run left (posted before
    /// `before`, in milliseconds since the epoch) for rooms that have
    /// nothing unread now. Only where notifications outlive the app
    /// (Android).
    LeftOver {
        account: String,
        unread: Vec<String>,
        before: u64,
    },
}

impl Close {
    /// Whether a notification this run showed goes.
    pub fn matches(&self, key: &Key) -> bool {
        match (self, key) {
            (Close::All, _) => true,
            (Close::Except { accounts }, key) => !accounts.iter().any(|a| a == key.account()),
            (Close::Account { account }, key) => key.account() == account,
            (
                Close::Rooms { account, room_ids },
                Key::Room {
                    account: a,
                    room_id,
                },
            ) => a == account && room_ids.contains(room_id),
            (Close::Invites { account }, Key::Invites { account: a }) => a == account,
            (Close::SignIn { account }, Key::SignIn { account: a }) => a == account,
            (Close::Read { account }, key) => {
                key.account() == account && !matches!(key, Key::SignIn { .. } | Key::Call { .. })
            }
            (
                Close::Call { account, call },
                Key::Call {
                    account: a,
                    call: c,
                },
            ) => a == account && c == call,
            _ => false,
        }
    }
}

/// Which conversations the system no longer lists (Android, whose launcher
/// offers the chats last told of beside the app's icon): it lists only rooms
/// joined, of accounts signed in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Forget {
    /// The account's: it signed out or was removed.
    Account { account: String },
    /// These rooms': left.
    Rooms {
        account: String,
        room_ids: Vec<String>,
    },
    /// The account's for rooms not among `joined`: left while the notifier
    /// did not run.
    Except {
        account: String,
        joined: Vec<String>,
    },
}

/// One notification to show, or to put in place of the one shown for its
/// key.
#[derive(Clone, Debug, PartialEq)]
pub enum Shown {
    Message {
        account: String,
        sign_in: Option<String>,
        /// The account's display name or user ID.
        account_name: String,
        /// What names the account beside each of its notifications, when
        /// more than one account is signed in.
        account_label: Option<String>,
        /// The room's name, when the room is known.
        room_name: Option<String>,
        direct: bool,
        /// What the room's count shows.
        unread: u32,
        notification: Box<Notification>,
        /// It puts what an event says in place of the "Encrypted message"
        /// shown for it, without a sound, and only while that is shown.
        replaces: bool,
    },
    Invites {
        account: String,
        account_name: String,
        account_label: Option<String>,
        /// The names of the rooms that invited the account since the last
        /// such notification.
        new: Vec<String>,
    },
    /// Another device of the account asks this one to verify with it.
    SignIn {
        account: String,
        account_label: Option<String>,
        request: SignInRequest,
    },
    /// A call rings the account.
    Call {
        account: String,
        account_label: Option<String>,
        ring: RingRef,
        /// Who calls, and where, as the page names them.
        title: String,
        /// When it stops ringing, in milliseconds since the epoch.
        expires_at: u64,
    },
    /// The notification Settings shows when asked to test.
    Test,
}

/// The caller's call `ring` is of: its notification is replaced by the one
/// of the call's next ring.
fn call_of(ring: &RingRef) -> String {
    format!("{}|{}|{}", ring.room_id, ring.caller, ring.caller_device)
}

/// Whether `incoming` is the ring `ring` names.
fn is_ring(incoming: &IncomingCall, ring: &RingRef) -> bool {
    incoming.room_id == ring.room_id
        && incoming.sender == ring.caller
        && incoming.caller_device == ring.caller_device
        && incoming.generation == ring.generation
        && incoming.notification == ring.notification
}

/// The verification request another device of the account sent to this one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignInRequest {
    pub flow_id: String,
    /// What the device that asks calls itself.
    pub device_name: Option<String>,
    /// Whether this device is verified, and so verifies the other; else the
    /// other verifies this one.
    pub verifies: bool,
    /// When it can no longer be answered, in milliseconds since the epoch.
    pub expires_at: Option<u64>,
}

impl SignInRequest {
    /// Whether another device of `account` sent it. Another user's request is
    /// no sign-in, though it can come from device to device too.
    fn is(verification: &Verification, account: &str) -> bool {
        verification.incoming
            && verification.other_user_id == account
            && verification.room_id.is_none()
    }

    /// The request of `verification` that waits for the user of `account`,
    /// if there is one.
    fn waiting(
        verification: Option<&Verification>,
        account: &str,
        verifies: bool,
        now: u64,
    ) -> Option<Self> {
        let verification = verification?;
        let waits = Self::is(verification, account)
            && verification.phase == VerificationPhase::Requested
            && verification.expires_at.is_none_or(|at| at > now);
        waits.then(|| SignInRequest {
            flow_id: verification.flow_id.clone(),
            device_name: verification
                .other_device_name
                .clone()
                .filter(|name| !name.trim().is_empty())
                .or_else(|| verification.other_device_id.clone()),
            verifies,
            expires_at: verification.expires_at,
        })
    }

    /// What the notification says.
    pub fn title(&self) -> &'static str {
        if self.verifies {
            "New sign-in to verify"
        } else {
            "Verify this device"
        }
    }

    pub fn text(&self) -> String {
        let device = name_in_words(self.device_name.as_deref().unwrap_or("Another device"));
        if self.verifies {
            format!("{device} signed in to your account. If it is you, verify it.")
        } else {
            format!("{device} asks to verify this device.")
        }
    }
}

impl Shown {
    pub fn key(&self) -> Option<Key> {
        match self {
            Shown::Message {
                account,
                notification,
                ..
            } => Some(Key::Room {
                account: account.clone(),
                room_id: notification.room_id.clone(),
            }),
            Shown::Invites { account, .. } => Some(Key::Invites {
                account: account.clone(),
            }),
            Shown::SignIn { account, .. } => Some(Key::SignIn {
                account: account.clone(),
            }),
            Shown::Call { account, ring, .. } => Some(Key::Call {
                account: account.clone(),
                call: call_of(ring),
            }),
            Shown::Test => None,
        }
    }
}

/// The device's switches, which the page sets and the notifier keeps for
/// when the page does not run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// "Desktop Notifications" (`showNotifications`).
    pub enabled: bool,
    /// "Notification Sound" (`isNotificationSounds`).
    pub sound: bool,
    /// Whether a notification shows what the message says.
    pub content: bool,
    /// Whether a notification shows the pictures of people and rooms, which
    /// are fetched for it.
    pub pictures: bool,
}

impl Settings {
    /// The switches as a run kept them. What cannot be read shows no
    /// message content and fetches no pictures: the user may have turned them
    /// off. An earlier version kept nothing about pictures and showed them.
    fn kept(bytes: Option<&[u8]>) -> Settings {
        let value: Option<Value> = bytes.and_then(|bytes| serde_json::from_slice(bytes).ok());
        let switch = |name: &str, otherwise: bool| {
            value
                .as_ref()
                .and_then(|value| value.get(name))
                .and_then(Value::as_bool)
                .unwrap_or(otherwise)
        };
        Settings {
            enabled: switch("enabled", true),
            sound: switch("sound", true),
            content: switch("content", false),
            pictures: switch("pictures", bytes.is_none() || value.is_some()),
        }
    }
}

/// What a run keeps for the next one: the switches, and the accounts that
/// stay quiet on this device.
#[derive(Serialize)]
struct Kept<'a> {
    #[serde(flatten)]
    settings: Settings,
    quiet: Vec<&'a String>,
}

/// The accounts that stay quiet, as a run kept them. An account not among
/// them notifies, also when the list cannot be read.
fn kept_quiet(bytes: Option<&[u8]>) -> HashSet<String> {
    #[derive(Deserialize)]
    struct Quiet {
        quiet: HashSet<String>,
    }
    bytes
        .and_then(|bytes| serde_json::from_slice(bytes).ok())
        .map(|Quiet { quiet }| quiet)
        .unwrap_or_default()
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: true,
            sound: true,
            content: true,
            pictures: true,
        }
    }
}

/// What the page has in front of the user.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Focus {
    pub account: Option<String>,
    pub room_id: Option<String>,
    /// The notifications page of the inbox.
    pub inbox: bool,
}

/// Who decides that an event is shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Trigger {
    /// The page names each event (the desktop app).
    Page,
    /// The notifier shows what the backend announces (Android).
    Native,
}

/// Where a notification goes: D-Bus on Linux, the Kotlin helper on Android.
pub trait Output: Send + Sync + 'static {
    /// Shows `shown`, in place of what is shown for its key.
    fn show<'a>(
        &'a self,
        shown: &'a Shown,
        settings: Settings,
    ) -> BoxFuture<'a, Result<(), String>>;
    /// Takes away what `close` picks: done once the system no longer shows
    /// it.
    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>>;
    /// Takes away the conversations `forget` picks, where the system lists
    /// conversations apart from notifications.
    fn forget<'a>(&'a self, _forget: &'a Forget) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    /// Whether the system itself shows each push, before the app hears of
    /// it, by the room it names (iOS). The notifier then also closes what an
    /// invitation left once it was answered, and keeps the number on the
    /// app's icon.
    fn shows_pushes(&self) -> bool {
        false
    }
    /// Whether any account is signed in, whenever the backend says (iOS).
    fn signed_in(&self, _any: bool) {}
    /// Puts the number on the app's icon (iOS); none for zero.
    fn badge(&self, _count: u32) {}
    /// Takes what messages say out of every notification shown, as the user
    /// turned off showing message content.
    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
    /// Whether the app is on the screen now.
    fn in_front(&self) -> bool {
        false
    }
    /// The notifier reached the backend, which this process alone runs:
    /// what an earlier run left may be cleaned up. Before anything of this
    /// connection is shown.
    fn connected(&self) -> BoxFuture<'_, ()> {
        Box::pin(async {})
    }
}

/// What one room tells the notifier.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RoomKnown {
    pub name: String,
    pub joined: bool,
    pub invited: bool,
    pub direct: bool,
    pub space: bool,
    /// Anything that notifies is unread.
    pub unread: bool,
    pub count: u32,
    /// When the newest event the room holds was sent.
    pub latest: Option<u64>,
    /// The newest event the room holds.
    pub latest_id: Option<String>,
    /// The highest `seq` of the room's notifications its unread state takes
    /// in (`Unread::told`).
    pub told: Option<u64>,
    /// The account's receipt is past every message: a read, where a count
    /// that only dropped for a moment (a homeserver's sample) is not.
    pub read_all: bool,
}

impl From<&RoomSummary> for RoomKnown {
    fn from(room: &RoomSummary) -> Self {
        RoomKnown {
            name: room.name.clone(),
            joined: room.membership == Membership::Joined,
            invited: room.membership == Membership::Invited,
            direct: room.is_direct,
            space: room.is_space,
            unread: room.unread.notifications > 0 || room.unread.mentions > 0,
            count: room.unread.notifications.max(room.unread.mentions),
            latest: room
                .latest
                .as_ref()
                .filter(|latest| !latest.local)
                .map(|latest| latest.ts),
            latest_id: room
                .latest
                .as_ref()
                .filter(|latest| !latest.local)
                .and_then(|latest| latest.event_id.clone()),
            told: room.unread.told,
            read_all: room.unread.messages == 0,
        }
    }
}

/// Whether a room's notification goes, now that the room reads `now`: it
/// was read (it had something unread, and has nothing now), or left.
pub fn room_settled(before: Option<&RoomKnown>, now: Option<&RoomKnown>) -> bool {
    match (before, now) {
        (_, None) => true,
        (Some(before), Some(now)) => {
            (before.unread && !now.unread) || (before.joined && !now.joined)
        }
        (None, Some(_)) => false,
    }
}

#[derive(Debug, Default)]
struct AccountKnown {
    /// The sign-in its streams are bound to.
    sign_in: Option<String>,
    /// What names it in the ledger.
    slot: String,
    name: String,
    /// The subscription of each stream it follows.
    subs: HashMap<&'static str, u32>,
    /// How many times in a row each stream ended.
    retries: HashMap<&'static str, u32>,
    rooms: HashMap<String, RoomKnown>,
    /// The invitations already announced, or there before the first
    /// snapshot of the rooms: not news.
    seen_invites: HashSet<String>,
    rooms_known: bool,
    recent: VecDeque<Notification>,
    /// Whether this device is verified, as the backend said last.
    verified: Option<bool>,
    /// The account's verification, as the backend shows it.
    verification: Option<Verification>,
    /// The flow ID of the verification request shown last in this run.
    sign_in_shown: Option<String>,
    /// The last one that ended, whose notification was taken down.
    sign_in_ended: Option<String>,
    /// The calls that ring the account, as the backend said last.
    rings: Vec<IncomingCall>,
    /// The rings shown in this run that have not gone.
    rings_shown: Vec<RingRef>,
    /// The first sync of this run was applied.
    loaded: bool,
    /// Per room, the newest event it held each time it was read, the
    /// latest few: read, by the account's receipts. Its announcement can
    /// reach the notifier after the read's update of the room (two
    /// streams): it is old news then.
    read_events: HashMap<String, VecDeque<String>>,
    /// Per room, the highest `seq` a state of it that reads everything
    /// took in: a notification numbered up to it was read, whenever its
    /// announcement arrives (the backend numbers what it tells in order).
    read_through: HashMap<String, u64>,
    /// The latest events taken back one by one (deleted, or read): one that
    /// is announced only after that, on another stream, is not shown (the
    /// desktop app).
    withdrawn: VecDeque<String>,
    /// The latest events shown before they could be read, to put in what
    /// they say (the desktop app; Android has the ledger).
    sealed: VecDeque<String>,
}

/// How many events `AccountKnown::withdrawn` and `AccountKnown::sealed` keep.
const EVENTS_KEPT: usize = 64;

/// Puts `event_id` at the end of `kept`, which holds the latest few.
fn keep_event(kept: &mut VecDeque<String>, event_id: &str) {
    if !kept.iter().any(|kept| kept == event_id) {
        kept.push_back(event_id.to_owned());
        if kept.len() > EVENTS_KEPT {
            kept.pop_front();
        }
    }
}

/// How many events read `AccountKnown::read_events` keeps per room.
const READ_EVENTS_KEPT: usize = 8;

impl AccountKnown {
    /// What counts for the number on the app's icon.
    fn counted(&self) -> u32 {
        let counts = |room: &&RoomKnown| room.invited || (room.joined && room.count > 0);
        self.rooms.values().filter(counts).count() as u32
    }

    fn invites(&self) -> usize {
        self.rooms.values().filter(|room| room.invited).count()
    }

    fn new_invites(&self) -> Vec<String> {
        let mut new: Vec<String> = self
            .rooms
            .iter()
            .filter(|(id, room)| room.invited && !self.seen_invites.contains(*id))
            .map(|(id, _)| id.clone())
            .collect();
        new.sort();
        new
    }

    /// Takes every invitation there now as seen, with those seen before
    /// (an invitation a push told, which the rooms may not show yet).
    fn see_invites(&mut self) {
        let invited: Vec<String> = self
            .rooms
            .iter()
            .filter(|(_, room)| room.invited)
            .map(|(id, _)| id.clone())
            .collect();
        self.seen_invites.extend(invited);
    }

    /// The room was read or left: what was announced of it is old news, and
    /// the page's requests for it are void. What is announced after is
    /// news: the backend announces only what is unread when it announces
    /// it, by the account's receipts, never by the time an event carries
    /// (the clocks of homeservers differ).
    fn settle(&mut self, room_id: &str, newest: Option<String>) {
        tracing::debug!(room = %room_id, "notifier: room read or left");
        self.recent.retain(|n| n.room_id != room_id);
        if let Some(newest) = newest {
            let read = self.read_events.entry(room_id.to_owned()).or_default();
            if !read.contains(&newest) {
                read.push_back(newest);
                if read.len() > READ_EVENTS_KEPT {
                    read.pop_front();
                }
            }
        }
    }

    /// The rooms told of since a take-down was decided, which said so by
    /// the number of the newest notification then: what was read is older.
    fn told_since(&self, through: Option<u64>) -> Vec<String> {
        let Some(through) = through else {
            return Vec::new();
        };
        let mut rooms = Vec::new();
        for n in &self.recent {
            if n.seq.is_some_and(|seq| seq > through) && !rooms.contains(&n.room_id) {
                rooms.push(n.room_id.clone());
            }
        }
        rooms
    }

    /// Whether the room was read past the notification: numbered at or
    /// below what a state of the room that reads everything took in, or the
    /// event the room's newest when it was read.
    fn read_already(&self, notification: &Notification) -> bool {
        let numbered = notification.seq.is_some_and(|seq| {
            self.read_through
                .get(&notification.room_id)
                .is_some_and(|through| seq <= *through)
        });
        numbered
            || self
                .read_events
                .get(&notification.room_id)
                .is_some_and(|read| read.contains(&notification.event_id))
    }
}

/// What a change of an account's rooms asks for.
#[derive(Debug, Default, PartialEq, Eq)]
struct RoomsChange {
    settled: Vec<String>,
    /// Those of them the account was in and is no longer.
    left: Vec<String>,
    invites_gone: bool,
    /// The invitations that are none any more: accepted, declined or taken
    /// back.
    answered: Vec<String>,
}

/// Takes in a snapshot (`data`) or a diff (`ops`) of an account's rooms.
fn apply_rooms(known: &mut AccountKnown, data: Option<Value>, ops: Vec<Value>) -> RoomsChange {
    let invites_before = known.invites();
    let mut changes: Vec<(String, Option<RoomKnown>)> = Vec::new();
    if let Some(data) = data {
        let rooms: HashMap<String, RoomKnown> = serde_json::from_value::<Vec<RoomSummary>>(data)
            .unwrap_or_default()
            .iter()
            .map(|room| (room.room_id.clone(), RoomKnown::from(room)))
            .collect();
        for room_id in known.rooms.keys() {
            if !rooms.contains_key(room_id) {
                changes.push((room_id.clone(), None));
            }
        }
        changes.extend(rooms.into_iter().map(|(id, room)| (id, Some(room))));
    }
    for op in ops {
        match serde_json::from_value::<KeyedOp<RoomSummary>>(op) {
            Ok(KeyedOp::Upsert { value }) => {
                changes.push((value.room_id.clone(), Some(RoomKnown::from(&value))))
            }
            Ok(KeyedOp::Remove { key }) => changes.push((key, None)),
            Err(_) => {}
        }
    }
    let mut settled = Vec::new();
    let mut left = Vec::new();
    let mut answered = Vec::new();
    for (room_id, now) in changes {
        let before = known.rooms.get(&room_id);
        let invited = before.is_some_and(|room| room.invited);
        if before.is_some_and(|room| room.joined) && !now.as_ref().is_some_and(|room| room.joined) {
            left.push(room_id.clone());
        }
        if room_settled(before, now.as_ref()) {
            // Only a real read or a leave holds back what comes later for
            // what the room held: a count that dropped while a message is
            // still unread closes what is shown, and nothing more.
            if now.as_ref().is_some_and(|room| !room.read_all) {
                tracing::debug!(room = %room_id, "notifier: count dropped, messages still unread");
            }
            if now.as_ref().is_none_or(|room| room.read_all) {
                let newest = now
                    .as_ref()
                    .and_then(|room| room.latest_id.clone())
                    .or_else(|| before.and_then(|room| room.latest_id.clone()));
                known.settle(&room_id, newest);
            }
            settled.push(room_id.clone());
        }
        if !now.as_ref().is_some_and(|room| room.invited) {
            if invited {
                answered.push(room_id.clone());
            }
            known.seen_invites.remove(&room_id);
        }
        if let Some(room) = &now
            && room.read_all
            && !room.unread
            && let Some(told) = room.told
        {
            let through = known.read_through.entry(room_id.clone()).or_default();
            *through = (*through).max(told);
        }
        match now {
            Some(room) => known.rooms.insert(room_id, room),
            None => known.rooms.remove(&room_id),
        };
    }
    if !known.rooms_known {
        known.rooms_known = true;
        known.see_invites();
    }
    RoomsChange {
        settled,
        left,
        invites_gone: invites_before > 0 && known.invites() == 0,
        answered,
    }
}

/// One account as the accounts stream shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct AccountSeen {
    slot: String,
    sign_in: Option<String>,
    name: String,
    ready: bool,
    /// It is being signed out: what is kept of it goes.
    leaving: bool,
}

impl From<&AccountSummary> for AccountSeen {
    fn from(summary: &AccountSummary) -> Self {
        AccountSeen {
            slot: summary.slot.clone(),
            sign_in: summary.sign_in.clone(),
            name: summary
                .display_name
                .clone()
                .filter(|name| !name.trim().is_empty())
                .or_else(|| summary.user_id.clone())
                .unwrap_or_else(|| summary.account.clone()),
            ready: summary.phase == AccountPhase::Ready,
            leaving: summary.cleaning.is_some(),
        }
    }
}

/// What a snapshot or diff of the accounts says: each account named, as it
/// is now (`None`: gone), and on a snapshot the slots of every account that
/// stays.
type AccountsChange = (Vec<(String, Option<AccountSeen>)>, Option<HashSet<String>>);

fn apply_accounts(
    followed: impl Iterator<Item = String>,
    data: Option<Value>,
    ops: Vec<Value>,
) -> AccountsChange {
    let mut seen: Vec<(String, Option<AccountSeen>)> = Vec::new();
    let mut staying = None;
    if let Some(data) = data {
        let summaries = serde_json::from_value::<Vec<AccountSummary>>(data).unwrap_or_default();
        let named: HashSet<&str> = summaries.iter().map(|s| s.account.as_str()).collect();
        for account in followed {
            if !named.contains(account.as_str()) {
                seen.push((account, None));
            }
        }
        staying = Some(
            summaries
                .iter()
                .filter(|summary| summary.cleaning.is_none())
                .map(|summary| summary.slot.clone())
                .collect(),
        );
        seen.extend(
            summaries
                .iter()
                .map(|summary| (summary.account.clone(), Some(AccountSeen::from(summary)))),
        );
    }
    for op in ops {
        match serde_json::from_value::<KeyedOp<AccountSummary>>(op) {
            Ok(KeyedOp::Upsert { value }) => {
                seen.push((value.account.clone(), Some(AccountSeen::from(&value))))
            }
            Ok(KeyedOp::Remove { key }) => seen.push((key, None)),
            Err(_) => {}
        }
    }
    (seen, staying)
}

/// What the notifier does with an event the backend announced, when it
/// decides alone.
#[derive(Debug, PartialEq)]
enum Decision {
    Show(Shown),
    /// The user has it in front of them: it is not shown, now or later.
    Seen,
    Skip,
}

fn decide(
    state: &State,
    account: &str,
    notification: &Notification,
    in_front: bool,
    now: u64,
) -> Decision {
    if !state.notifies(account) {
        return Decision::Skip;
    }
    let Some(known) = state.accounts.get(account) else {
        return Decision::Skip;
    };
    // An event shown before is shown again only to say what it could not
    // say then.
    let replaces = match state.ledger.get(&known.slot, &notification.event_id, now) {
        Some(entry) if entry.sealed && notification.event_type != SEALED => true,
        Some(_) => return Decision::Skip,
        None => false,
    };
    // Announced before the read, heard after it.
    if known.read_already(notification) {
        return Decision::Skip;
    }
    let room = known.rooms.get(&notification.room_id);
    if room.is_some_and(|room| room.space) {
        return Decision::Skip;
    }
    let focus = &state.focus;
    if in_front
        && focus.account.as_deref() == Some(account)
        && (focus.inbox || focus.room_id.as_deref() == Some(notification.room_id.as_str()))
    {
        return Decision::Seen;
    }
    Decision::Show(message(state, account, known, notification, replaces))
}

/// What names `account` beside its notifications: nothing while it is the
/// only account followed; its display name otherwise, or its Matrix ID
/// where another account has the same display name.
/// Whether the backend told an invitation (from a push) rather than a
/// message.
fn is_invitation(notification: &Notification) -> bool {
    notification.event_type == "m.room.member" && notification.content["membership"] == "invite"
}

fn account_label(state: &State, account: &str) -> Option<String> {
    if state.accounts.len() < 2 {
        return None;
    }
    let name = &state.accounts.get(account)?.name;
    let shared = state
        .accounts
        .iter()
        .any(|(other, known)| other != account && known.name == *name);
    Some(if shared || name.trim().is_empty() {
        account.to_owned()
    } else {
        name.clone()
    })
}

/// The notification for the verification request of `account` that waits for
/// the user, once it is known whether this device is verified.
fn sign_in_request(state: &State, account: &str, now: u64) -> Option<Shown> {
    let known = state.accounts.get(account)?;
    let request =
        SignInRequest::waiting(known.verification.as_ref(), account, known.verified?, now)?;
    Some(Shown::SignIn {
        account: account.to_owned(),
        account_label: account_label(state, account),
        request,
    })
}

fn message(
    state: &State,
    account: &str,
    known: &AccountKnown,
    notification: &Notification,
    replaces: bool,
) -> Shown {
    let room = known.rooms.get(&notification.room_id);
    Shown::Message {
        account: account.to_owned(),
        sign_in: known.sign_in.clone(),
        account_name: known.name.clone(),
        account_label: account_label(state, account),
        room_name: room
            .map(|room| room.name.clone())
            .or_else(|| notification.room_name.clone())
            .filter(|name| !name.trim().is_empty()),
        direct: room.is_some_and(|room| room.direct),
        unread: room.map(|room| room.count).unwrap_or(0).max(1),
        notification: Box::new(notification.clone()),
        replaces,
    }
}

/// What the notifier asked of Android and must ask again until it is done:
/// what it shows must not keep private text, nor anything of an account no
/// longer signed in.
#[derive(Debug, Default)]
struct Owed {
    /// Message content is off: what shows must lose its text.
    scrub: bool,
    /// Everything of the accounts not among these goes.
    except: Option<Vec<String>>,
}

/// How long the notifier waits before it asks Android again for what it
/// owes.
const OWED_RETRY: Duration = if cfg!(test) {
    Duration::from_millis(50)
} else {
    Duration::from_secs(30)
};

#[derive(Clone, Debug)]
enum Sub {
    Accounts,
    Account(String, &'static str),
}

#[derive(Default)]
struct State {
    accounts: HashMap<String, AccountKnown>,
    /// The slot of every account the accounts stream named, ready or not.
    slots: HashMap<String, String>,
    /// Those of them that are signed in: not a login still to be made, nor
    /// an account being signed out.
    signed_in: HashSet<String>,
    subs: HashMap<u32, Sub>,
    next_sub: u32,
    next_req: u32,
    ledger: Ledger,
    settings: Settings,
    /// The accounts whose news this device does not show.
    quiet: HashSet<String>,
    focus: Focus,
    /// What each account has unread, for the number on the app's icon (iOS).
    counts: Counts,
}

/// The number on the app's icon: what the accounts here have unread, each as
/// its homeserver counts it for a phone, one for every room with something
/// that notifies and for every invitation. An account's is known from its
/// rooms while it syncs, and from its pushes while it does not.
#[derive(Debug, Default)]
struct Counts {
    accounts: HashMap<String, u32>,
    /// The number the icon was given last, unless the system may have
    /// changed it since.
    shown: Option<u32>,
}

impl State {
    /// Whether the news of `account` shows on this device.
    fn notifies(&self, account: &str) -> bool {
        self.settings.enabled && !self.quiet.contains(account)
    }

    fn subscribe(&mut self, sub: Sub) -> u32 {
        self.next_sub += 1;
        let id = self.next_sub;
        self.subs.insert(id, sub);
        id
    }
}

/// A name for a sentence: it runs its own way, from the right too, and the
/// words around it run theirs. The web client does the same
/// (`nameInWords.ts`).
pub fn name_in_words(name: &str) -> String {
    let turns = |sign| {
        matches!(sign,
            '\u{590}'..='\u{8FF}' | '\u{200F}' | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}' | '\u{FB1D}'..='\u{FDFF}' | '\u{FE70}'..='\u{FEFC}'
            | '\u{10800}'..='\u{10FFF}' | '\u{1E800}'..='\u{1EFFF}')
    };
    if !name.contains(turns) {
        return name.to_owned();
    }
    // What is set apart in the name ends in it, and nothing in it ends the name.
    let mut open = 0;
    let mut apart = String::from('\u{2068}');
    for sign in name.chars() {
        match sign {
            '\u{2066}'..='\u{2068}' => open += 1,
            '\u{2069}' if open == 0 => continue,
            '\u{2069}' => open -= 1,
            _ => {}
        }
        apart.push(sign);
    }
    apart.extend(std::iter::repeat_n('\u{2069}', open + 1));
    apart
}

/// The name of who sent the message, or the local part of their ID.
pub fn sender_name(notification: &Notification) -> String {
    name_or_id(notification.sender_name.as_deref(), &notification.sender)
}

fn name_or_id(name: Option<&str>, user_id: &str) -> String {
    name.filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| {
            let id = user_id.trim_start_matches('@');
            id.split(':').next().unwrap_or_default()
        })
        .to_owned()
}

pub struct Notifier {
    output: Arc<dyn Output>,
    trigger: Trigger,
    state: Mutex<State>,
    /// Woken whenever the backend announces an event or a room changes.
    announced: tokio::sync::Notify,
    /// Held from deciding to show to recording what was shown, and while
    /// closing: notifications that come together replace each other in
    /// order. Every show checks the switch again once it holds the turn.
    turn: tokio::sync::Mutex<()>,
    connection: Mutex<Option<NativeConnection>>,
    /// Where the ledger and the switches are kept (Android).
    ledger_file: Option<PathBuf>,
    settings_file: Option<PathBuf>,
    /// Where the accounts' counts are kept, for a run a push starts (iOS).
    counts_file: Option<PathBuf>,
    /// The switches changed and could not be written (nor the old ones
    /// removed): written again before anything more is shown.
    settings_unsaved: std::sync::atomic::AtomicBool,
    /// What Android has not confirmed yet and is asked again until it does
    /// (Android only).
    owed: Mutex<Owed>,
    /// When this run began, in milliseconds since the epoch.
    began: u64,
    /// What the notifier sent, for the tests.
    #[cfg(test)]
    sent: Mutex<Vec<Up>>,
}

impl Notifier {
    /// A notifier that shows through `output`. On Android (`Native`) it keeps
    /// its ledger and the switches in `dir`, the backend's root; the Linux
    /// app (`Page`) keeps nothing, and starts with notifications off until
    /// the page says.
    pub fn new(output: Arc<dyn Output>, trigger: Trigger, dir: Option<PathBuf>) -> Arc<Self> {
        let began = now_ms();
        let counts_file = dir
            .as_ref()
            .filter(|_| output.shows_pushes())
            .map(|dir| dir.join(COUNTS_FILE));
        let counts = Counts {
            accounts: counts_file
                .as_ref()
                .and_then(|file| std::fs::read(file).ok())
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default(),
            shown: None,
        };
        let (ledger_file, settings_file) = match (trigger, dir) {
            (Trigger::Native, Some(dir)) => {
                (Some(dir.join(LEDGER_FILE)), Some(dir.join(SETTINGS_FILE)))
            }
            _ => (None, None),
        };
        let kept = settings_file
            .as_ref()
            .and_then(|file| std::fs::read(file).ok());
        let settings = match (&settings_file, trigger) {
            (Some(_), _) => Settings::kept(kept.as_deref()),
            (None, Trigger::Page) => Settings {
                enabled: false,
                ..Settings::default()
            },
            (None, Trigger::Native) => Settings::default(),
        };
        let ledger = ledger_file
            .as_deref()
            .map(|file| Ledger::load(file, began))
            .unwrap_or_default();
        Arc::new(Notifier {
            output,
            trigger,
            state: Mutex::new(State {
                ledger,
                settings,
                quiet: kept_quiet(kept.as_deref()),
                counts,
                ..State::default()
            }),
            announced: tokio::sync::Notify::new(),
            turn: tokio::sync::Mutex::default(),
            connection: Mutex::default(),
            ledger_file,
            settings_file,
            counts_file,
            settings_unsaved: std::sync::atomic::AtomicBool::new(false),
            owed: Mutex::default(),
            began,
            #[cfg(test)]
            sent: Mutex::default(),
        })
    }

    /// Starts following the backend: the accounts, their rooms and the
    /// events it announces. A connection that fails or ends is made again,
    /// later each time, and followed from a fresh start.
    pub fn start(self: &Arc<Self>, connect: Connect) {
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            // What an earlier run left while notifications were off goes.
            if this.trigger == Trigger::Native {
                let _turn = this.turn.lock().await;
                let settings = this.settings();
                if !settings.enabled {
                    let _ = this.output.close(&Close::All).await;
                } else if !settings.content {
                    // An earlier run may have stopped before it took the
                    // text out.
                    this.owed.lock().unwrap().scrub = true;
                    this.pay_owed().await;
                }
                let quiet: Vec<String> = {
                    let state = this.state.lock().unwrap();
                    state.quiet.iter().cloned().collect()
                };
                for account in quiet {
                    let _ = this.output.close(&Close::Account { account }).await;
                }
                // Asked again until Android has done it.
                let again = this.clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(OWED_RETRY).await;
                        let owes = {
                            let owed = again.owed.lock().unwrap();
                            owed.scrub || owed.except.is_some()
                        };
                        if owes {
                            let _turn = again.turn.lock().await;
                            again.pay_owed().await;
                        }
                    }
                });
            }
            let mut wait = RETRY_FIRST;
            loop {
                let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Down>();
                let sink: Sink = Arc::new(move |down| {
                    let _ = tx.send(down);
                });
                match connect(sink).await {
                    Ok(connection) => {
                        wait = RETRY_FIRST;
                        this.output.connected().await;
                        let id = {
                            let mut state = this.state.lock().unwrap();
                            state.subs.clear();
                            state.accounts.clear();
                            state.subscribe(Sub::Accounts)
                        };
                        connection.send(subscription(id, None, None, "accounts", Trigger::Page));
                        *this.connection.lock().unwrap() = Some(connection);
                        while let Some(down) = rx.recv().await {
                            this.take_in(down).await;
                        }
                        tracing::warn!("notifications lost the backend; following it again");
                        this.connection.lock().unwrap().take();
                    }
                    Err(error) => {
                        tracing::warn!("notifications cannot follow the backend yet: {error}");
                    }
                }
                tokio::time::sleep(wait).await;
                wait = (wait * 2).min(RETRY_MAX);
            }
        });
    }

    fn send(&self, up: Up) {
        #[cfg(test)]
        self.sent.lock().unwrap().push(up.clone());
        if let Some(connection) = self.connection.lock().unwrap().as_ref() {
            connection.send(up);
        }
    }

    pub fn settings(&self) -> Settings {
        self.state.lock().unwrap().settings
    }

    /// The accounts that stay quiet on this device.
    pub fn quiet(&self) -> Vec<String> {
        let state = self.state.lock().unwrap();
        let mut quiet: Vec<String> = state.quiet.iter().cloned().collect();
        quiet.sort();
        quiet
    }

    /// Takes the device's switches, at once: a show that waits for its turn
    /// finds them off. Off then takes away what is shown.
    pub async fn set_settings(&self, settings: Settings) {
        let before = {
            let mut state = self.state.lock().unwrap();
            let before = std::mem::replace(&mut state.settings, settings);
            // Invitations that came while notifications were off are not
            // news once they are on again.
            if settings.enabled && !before.enabled {
                state
                    .accounts
                    .values_mut()
                    .for_each(AccountKnown::see_invites);
            }
            before
        };
        // Written when they changed, and when no readable copy is kept: the
        // page's word is what a later run must find, also when it matches
        // what this run assumed.
        let kept = self
            .settings_file
            .as_ref()
            .and_then(|file| std::fs::read(file).ok())
            .is_some_and(|bytes| serde_json::from_slice::<Value>(&bytes).is_ok());
        if before != settings || !kept {
            self.settings_unsaved
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        self.keep_settings();
        self.show_count();
        let _turn = self.turn.lock().await;
        // A later call may have changed them again meanwhile.
        let now = self.settings();
        if !now.enabled {
            let _ = self.output.close(&Close::All).await;
        } else if before.content && !now.content {
            match self.trigger {
                Trigger::Native => {
                    self.owed.lock().unwrap().scrub = true;
                    self.pay_owed().await;
                }
                Trigger::Page => {
                    if let Err(error) = self.output.hide_text().await {
                        tracing::warn!("notifications still show messages: {error}");
                    }
                }
            }
        }
    }

    /// Takes the accounts that stay quiet on this device, at once: a show
    /// that waits for its turn finds them so. What is shown of one that
    /// became quiet then goes.
    pub async fn set_quiet(&self, accounts: Vec<String>) {
        let quieted: Vec<String> = {
            let mut state = self.state.lock().unwrap();
            let before = std::mem::replace(&mut state.quiet, accounts.into_iter().collect());
            if before == state.quiet {
                return;
            }
            let State {
                accounts, quiet, ..
            } = &mut *state;
            // Invitations that came while an account was quiet are not news
            // once it notifies again.
            for account in before.difference(quiet) {
                if let Some(known) = accounts.get_mut(account) {
                    known.see_invites();
                }
            }
            quiet.difference(&before).cloned().collect()
        };
        self.settings_unsaved
            .store(true, std::sync::atomic::Ordering::SeqCst);
        self.keep_settings();
        self.show_count();
        let _turn = self.turn.lock().await;
        for account in quieted {
            // A later call may have changed it again meanwhile.
            if self.state.lock().unwrap().quiet.contains(&account) {
                let _ = self.output.close(&Close::Account { account }).await;
            }
        }
    }

    /// The account has `count` unread, as one of its pushes says: the system
    /// may have put that on the icon already.
    pub fn counted(&self, account: &str, count: u32) {
        {
            let mut state = self.state.lock().unwrap();
            state.counts.accounts.insert(account.to_owned(), count);
            state.counts.shown = None;
            self.save_counts(&state);
        }
        self.show_count();
    }

    /// Has the icon show the number again: pushes may have changed it while
    /// the app heard nothing.
    pub fn show_count_again(&self) {
        self.state.lock().unwrap().counts.shown = None;
        self.show_count();
    }

    /// Takes the account's count from its rooms, once this run's first sync
    /// is in: before it they say what an earlier run knew.
    fn recount(&self, account: &str) {
        if !self.output.shows_pushes() {
            return;
        }
        {
            let mut state = self.state.lock().unwrap();
            let known = state.accounts.get(account).filter(|known| known.loaded);
            let Some(count) = known.map(AccountKnown::counted) else {
                return;
            };
            if state.counts.accounts.insert(account.to_owned(), count) == Some(count) {
                return;
            }
            self.save_counts(&state);
        }
        self.show_count();
    }

    /// Puts the number on the app's icon, where it has one: none while
    /// notifications are off, nor for an account that stays quiet.
    fn show_count(&self) {
        if !self.output.shows_pushes() {
            return;
        }
        let mut state = self.state.lock().unwrap();
        let counts = &state.counts.accounts;
        let notifying = counts.iter().filter(|(account, _)| state.notifies(account));
        let count = notifying.map(|(_, count)| count).sum();
        if state.counts.shown.replace(count) != Some(count) {
            self.output.badge(count);
        }
    }

    fn save_counts(&self, state: &State) {
        if let Some(file) = &self.counts_file
            && let Err(error) = serde_json::to_vec(&state.counts.accounts)
                .map_err(std::io::Error::other)
                .and_then(|bytes| ledger::write_private(file, &bytes))
        {
            tracing::warn!("the accounts' unread counts were not kept: {error}");
        }
    }

    /// Whether the system may show a push for `room_id` of `account` while
    /// the app is on screen: not for what the user has in front of them.
    pub fn may_show_over_the_app(&self, account: &str, room_id: Option<&str>) -> bool {
        let state = self.state.lock().unwrap();
        let focus = &state.focus;
        let in_front = self.output.in_front()
            && focus.account.as_deref() == Some(account)
            && (focus.inbox || (room_id.is_some() && focus.room_id.as_deref() == room_id));
        state.notifies(account) && !in_front
    }

    /// Whether the event was told, or was in front of the user. Of an account
    /// the notifier does not know yet it says yes: what cannot be told stays.
    pub fn was_told(&self, account: &str, event_id: &str) -> bool {
        let state = self.state.lock().unwrap();
        state
            .slots
            .get(account)
            .is_none_or(|slot| state.ledger.get(slot, event_id, now_ms()).is_some())
    }

    /// Whether `room_id` is an invitation of `account`; None when the room is
    /// not known (yet).
    pub fn is_invited(&self, account: &str, room_id: &str) -> Option<bool> {
        let state = self.state.lock().unwrap();
        let room = state.accounts.get(account)?.rooms.get(room_id)?;
        Some(room.invited)
    }

    /// Takes away the notification of an event that turned out not to notify.
    pub async fn take_down(&self, account: &str, room_id: &str, event_id: &str) {
        let _turn = self.turn.lock().await;
        let close = Close::Event {
            account: account.to_owned(),
            room_id: room_id.to_owned(),
            event_id: event_id.to_owned(),
        };
        let _ = self.output.close(&close).await;
    }

    /// Whether the news of `account` may show now, or why not.
    fn may_show(&self, account: &str) -> Result<(), String> {
        let state = self.state.lock().unwrap();
        if !state.settings.enabled {
            return Err("notifications are off".to_owned());
        }
        if !state.notifies(account) {
            return Err("the account stays quiet on this device".to_owned());
        }
        Ok(())
    }

    /// Whether the switches are kept for the next run.
    pub fn settings_kept(&self) -> bool {
        !self
            .settings_unsaved
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Asks Android again for what it has not confirmed. Called in the
    /// notifier's turn.
    async fn pay_owed(&self) {
        if self.trigger != Trigger::Native {
            return;
        }
        let (scrub, except) = {
            let mut owed = self.owed.lock().unwrap();
            // Turned on again meanwhile: nothing to take out.
            if self.settings().content {
                owed.scrub = false;
            }
            (owed.scrub, owed.except.clone())
        };
        if scrub {
            match self.output.hide_text().await {
                Ok(()) => self.owed.lock().unwrap().scrub = false,
                Err(error) => {
                    tracing::warn!("what notifications said was not all taken out: {error}");
                }
            }
        }
        if let Some(accounts) = except {
            match self
                .output
                .close(&Close::Except {
                    accounts: accounts.clone(),
                })
                .await
            {
                Ok(()) => {
                    let mut owed = self.owed.lock().unwrap();
                    // Only when no newer list took its place meanwhile.
                    if owed.except.as_ref() == Some(&accounts) {
                        owed.except = None;
                    }
                }
                Err(error) => {
                    tracing::warn!("what signed-out accounts left was not all closed: {error}");
                }
            }
        }
    }

    /// Writes the switches if they changed since they were last written. A
    /// write that fails removes the old ones, so that a later run that reads
    /// none shows no message content; when neither works, the next show
    /// tries again.
    fn keep_settings(&self) {
        use std::sync::atomic::Ordering;
        let Some(file) = &self.settings_file else {
            return;
        };
        if !self.settings_unsaved.swap(false, Ordering::SeqCst) {
            return;
        }
        let bytes = {
            let state = self.state.lock().unwrap();
            let mut quiet: Vec<&String> = state.quiet.iter().collect();
            quiet.sort();
            serde_json::to_vec(&Kept {
                settings: state.settings,
                quiet,
            })
            .map_err(std::io::Error::other)
        };
        let written = bytes
            .as_ref()
            .map_err(|error| std::io::Error::other(error.to_string()))
            .and_then(|bytes| ledger::write_private(file, bytes));
        let Err(error) = written else {
            return;
        };
        tracing::warn!("the notification switches were not kept: {error}");
        // The folder may take no new file while the file itself can still be
        // written over.
        let in_place = bytes.and_then(|bytes| {
            use std::io::Write;
            let mut out = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(file)?;
            out.write_all(&bytes)?;
            out.sync_all()
        });
        if in_place.is_ok() {
            return;
        }
        match std::fs::remove_file(file) {
            Ok(()) => {}
            Err(gone) if gone.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                tracing::warn!("the old notification switches stay: {error}");
                self.settings_unsaved.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Turns notifications on or off.
    #[cfg(test)]
    async fn set_enabled(&self, enabled: bool) {
        let settings = Settings {
            enabled,
            ..self.settings()
        };
        self.set_settings(settings).await;
    }

    /// What the page has in front of the user now.
    pub fn set_focus(&self, focus: Focus) {
        self.state.lock().unwrap().focus = focus;
    }

    async fn take_in(self: &Arc<Self>, down: Down) {
        let (sub, data, ops) = match down {
            Down::Snap { sub, data, .. } => (sub, Some(data), Vec::new()),
            Down::Diff { sub, ops, .. } => (sub, None, ops),
            Down::End { sub, error } => {
                let what = self.state.lock().unwrap().subs.get(&sub).cloned();
                tracing::warn!(
                    ?what,
                    "a stream notifications follow ended: {}",
                    error.message
                );
                self.ended(sub);
                return;
            }
            _ => return,
        };
        let Some(what) = self.state.lock().unwrap().subs.get(&sub).cloned() else {
            return;
        };
        match what {
            Sub::Accounts => self.accounts(data, ops).await,
            Sub::Account(account, stream) => {
                if let Some(known) = self.state.lock().unwrap().accounts.get_mut(&account) {
                    known.retries.remove(stream);
                }
                match stream {
                    "rooms" => self.rooms(&account, data, ops).await,
                    "notifications" => {
                        let Some(Ok(Some(notification))) =
                            data.map(serde_json::from_value::<Option<Notification>>)
                        else {
                            return;
                        };
                        self.announced_event(&account, notification).await;
                    }
                    "verification" => self.verification(&account, data).await,
                    "session" => self.session(&account, data).await,
                    "incomingCalls" => self.incoming_calls(&account, data).await,
                    "readElsewhere" => {
                        let Some(Ok(Some(read))) =
                            data.map(serde_json::from_value::<Option<ReadElsewhere>>)
                        else {
                            return;
                        };
                        self.read_elsewhere(&account, read).await;
                    }
                    _ => {}
                }
            }
        }
    }

    /// A stream ended: it is followed again, later each time, while its
    /// account still runs the same sign-in.
    fn ended(self: &Arc<Self>, sub: u32) {
        let (account, stream, sign_in, wait) = {
            let mut state = self.state.lock().unwrap();
            match state.subs.remove(&sub) {
                Some(Sub::Account(account, stream)) => {
                    let Some(known) = state.accounts.get_mut(&account) else {
                        return;
                    };
                    if known.subs.get(stream) != Some(&sub) {
                        return;
                    }
                    known.subs.remove(stream);
                    let tries = known.retries.entry(stream).or_default();
                    let wait = RETRY_FIRST
                        .saturating_mul(1 << (*tries).min(6))
                        .min(RETRY_MAX);
                    *tries += 1;
                    (Some(account), stream, known.sign_in.clone(), wait)
                }
                Some(Sub::Accounts) => (None, "accounts", None, RETRY_FIRST),
                None => return,
            }
        };
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(wait).await;
            let up = {
                let mut state = this.state.lock().unwrap();
                match &account {
                    Some(account) => {
                        let still = state.accounts.get(account).is_some_and(|known| {
                            known.sign_in == sign_in && !known.subs.contains_key(stream)
                        });
                        if !still {
                            return;
                        }
                        let id = state.subscribe(Sub::Account(account.clone(), stream));
                        if let Some(known) = state.accounts.get_mut(account) {
                            known.subs.insert(stream, id);
                        }
                        subscription(id, Some(account.clone()), sign_in, stream, this.trigger)
                    }
                    None => {
                        let id = state.subscribe(Sub::Accounts);
                        subscription(id, None, None, "accounts", Trigger::Page)
                    }
                }
            };
            this.send(up);
        });
    }

    async fn accounts(&self, data: Option<Value>, ops: Vec<Value>) {
        let followed: Vec<String> = self
            .state
            .lock()
            .unwrap()
            .accounts
            .keys()
            .cloned()
            .collect();
        // On a snapshot: the accounts that stay signed in. Whatever else
        // shows goes, also what an account removed while the notifier did
        // not run left (Android).
        let snapshot = data.is_some();
        let signed_in: Option<Vec<String>> = data.as_ref().map(|data| {
            serde_json::from_value::<Vec<AccountSummary>>(data.clone())
                .unwrap_or_default()
                .into_iter()
                .filter(|summary| summary.cleaning.is_none())
                .map(|summary| summary.account)
                .collect()
        });
        let (seen, staying) = apply_accounts(followed.into_iter(), data, ops);
        // What is kept of an account that signed out goes first, also when it
        // went while the notifier did not run.
        {
            let mut state = self.state.lock().unwrap();
            if snapshot {
                state.signed_in.clear();
            }
            let mut changed = staying
                .as_ref()
                .is_some_and(|staying| state.ledger.keep_only(staying));
            for (account, now) in &seen {
                let slot = match now {
                    Some(now) if now.leaving => Some(now.slot.clone()),
                    None => state.slots.get(account).cloned(),
                    Some(_) => None,
                };
                if let Some(slot) = slot {
                    changed |= state.ledger.forget(&slot);
                }
                match now {
                    Some(now) => state.slots.insert(account.clone(), now.slot.clone()),
                    None => state.slots.remove(account),
                };
                // Before its login an account goes by `pending:<slot>`.
                let there = now.as_ref().is_some_and(|now| !now.leaving);
                if there && !account.starts_with("pending:") {
                    state.signed_in.insert(account.clone());
                } else {
                    state.signed_in.remove(account);
                }
            }
            if changed {
                self.save_ledger(&state);
            }
            // An account no longer here counts for nothing.
            let State { counts, slots, .. } = &mut *state;
            let before = counts.accounts.len();
            counts
                .accounts
                .retain(|account, _| slots.contains_key(account));
            if counts.accounts.len() != before {
                self.save_counts(&state);
            }
        }
        self.show_count();
        let any = !self.state.lock().unwrap().signed_in.is_empty();
        self.output.signed_in(any);
        if self.trigger == Trigger::Native
            && let Some(accounts) = signed_in
        {
            let _turn = self.turn.lock().await;
            self.owed.lock().unwrap().except = Some(accounts);
            self.pay_owed().await;
        }
        for (account, now) in seen {
            let (follow, drop) = {
                let state = self.state.lock().unwrap();
                let known = state.accounts.get(&account);
                match (&now, known) {
                    (Some(now), Some(known)) if now.ready && !now.leaving => {
                        // A new sign-in of the account is followed anew.
                        let other = known.sign_in != now.sign_in || known.slot != now.slot;
                        (other, other)
                    }
                    (Some(now), None) => (now.ready && !now.leaving, false),
                    (_, Some(_)) => (false, true),
                    (None, None) => (false, false),
                }
            };
            if drop {
                tracing::debug!(account, "notifier: no longer following");
                // Signed out, or no longer running: its notifications go.
                let gone = self.state.lock().unwrap().accounts.remove(&account);
                if let Some(gone) = gone {
                    for id in gone.subs.into_values() {
                        self.state.lock().unwrap().subs.remove(&id);
                        self.send(Up::Unsub { id });
                    }
                }
                let _turn = self.turn.lock().await;
                let _ = self
                    .output
                    .close(&Close::Account {
                        account: account.clone(),
                    })
                    .await;
            }
            if now.as_ref().is_none_or(|now| now.leaving) {
                let _turn = self.turn.lock().await;
                self.forget(Forget::Account {
                    account: account.clone(),
                })
                .await;
            }
            match now {
                Some(now) if follow => self.follow(&account, now),
                Some(now) => {
                    if let Some(known) = self.state.lock().unwrap().accounts.get_mut(&account) {
                        known.name = now.name;
                    }
                }
                None => {}
            }
        }
    }

    /// Has the system list no more the conversations `forget` picks. What it
    /// did not take is asked again when the account is next followed.
    async fn forget(&self, forget: Forget) {
        if let Err(error) = self.output.forget(&forget).await {
            tracing::warn!("conversations that are no more are still listed: {error}");
        }
    }

    fn follow(&self, account: &str, now: AccountSeen) {
        // A close still owed for the accounts signed out spares this one.
        if let Some(except) = self.owed.lock().unwrap().except.as_mut()
            && !except.iter().any(|a| a == account)
        {
            except.push(account.to_owned());
        }
        tracing::debug!(account, sign_in = ?now.sign_in, "notifier: following");
        let streams = match self.trigger {
            Trigger::Page => PAGE_STREAMS,
            Trigger::Native => NATIVE_STREAMS,
        };
        let ups: Vec<Up> = {
            let mut state = self.state.lock().unwrap();
            let mut subs = HashMap::new();
            let ups = streams
                .iter()
                .map(|stream| {
                    let id = state.subscribe(Sub::Account(account.to_owned(), stream));
                    subs.insert(*stream, id);
                    subscription(
                        id,
                        Some(account.to_owned()),
                        now.sign_in.clone(),
                        stream,
                        self.trigger,
                    )
                })
                .collect();
            state.accounts.insert(
                account.to_owned(),
                AccountKnown {
                    sign_in: now.sign_in,
                    slot: now.slot,
                    name: now.name,
                    subs,
                    ..AccountKnown::default()
                },
            );
            ups
        };
        for up in ups {
            self.send(up);
        }
    }

    async fn rooms(&self, account: &str, data: Option<Value>, ops: Vec<Value>) {
        let (change, new_invites) = {
            let mut state = self.state.lock().unwrap();
            let enabled = state.notifies(account);
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            let change = apply_rooms(known, data, ops);
            let new_invites = match self.trigger {
                Trigger::Page => Vec::new(),
                // Invitations are news only once this run's first sync is
                // in, and not while notifications are off.
                Trigger::Native if !known.loaded || !enabled => {
                    known.see_invites();
                    Vec::new()
                }
                Trigger::Native => known.new_invites(),
            };
            (change, new_invites)
        };
        self.announced.notify_waiters();
        self.recount(account);
        if self.output.shows_pushes() && !change.answered.is_empty() {
            let _turn = self.turn.lock().await;
            let _ = self
                .output
                .close(&Close::Rooms {
                    account: account.to_owned(),
                    room_ids: change.answered,
                })
                .await;
        }
        if !change.settled.is_empty() {
            let _turn = self.turn.lock().await;
            let _ = self
                .output
                .close(&Close::Rooms {
                    account: account.to_owned(),
                    room_ids: change.settled,
                })
                .await;
            if !change.left.is_empty() {
                self.forget(Forget::Rooms {
                    account: account.to_owned(),
                    room_ids: change.left,
                })
                .await;
            }
        }
        if change.invites_gone {
            let _turn = self.turn.lock().await;
            let _ = self
                .output
                .close(&Close::Invites {
                    account: account.to_owned(),
                })
                .await;
        }
        if !new_invites.is_empty() {
            let _ = self.show_new_invites(account, new_invites).await;
        }
    }

    async fn session(self: &Arc<Self>, account: &str, data: Option<Value>) {
        // A value stream sends its value whole each time.
        let Some(Ok(session)) = data.map(serde_json::from_value::<Session>) else {
            return;
        };
        let role_known = {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            let before = known.verified;
            known.verified = session.verified.or(before);
            before.is_none() && known.verified.is_some()
        };
        if role_known {
            self.sign_in_changed(account).await;
        }
        if self.trigger == Trigger::Page {
            return;
        }
        if !session.room_list_loaded {
            return;
        }
        let sign_in = {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            if std::mem::replace(&mut known.loaded, true) {
                return;
            }
            // What the cached room list held before the first sync is not
            // news either.
            known.see_invites();
            known.sign_in.clone()
        };
        self.recount(account);
        // What an earlier run of the app left goes for rooms that were read
        // meanwhile, once the counts of this run have settled.
        let this = self.clone();
        let account = account.to_owned();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LEFT_OVER_DELAY).await;
            let _turn = this.turn.lock().await;
            let (close, forget) = {
                let state = this.state.lock().unwrap();
                let Some(known) = state
                    .accounts
                    .get(&account)
                    .filter(|known| known.sign_in == sign_in)
                else {
                    return;
                };
                let rooms = |picked: fn(&RoomKnown) -> bool| {
                    known
                        .rooms
                        .iter()
                        .filter(|(_, room)| picked(room))
                        .map(|(id, _)| id.clone())
                        .collect::<Vec<String>>()
                };
                (
                    Close::LeftOver {
                        account: account.clone(),
                        unread: rooms(|room| room.unread),
                        before: this.began,
                    },
                    Forget::Except {
                        account: account.clone(),
                        joined: rooms(|room| room.joined),
                    },
                )
            };
            let _ = this.output.close(&close).await;
            this.forget(forget).await;
        });
    }

    /// The account's verification changed: a request that waits for the user
    /// is told, one that no longer does goes.
    async fn verification(self: &Arc<Self>, account: &str, data: Option<Value>) {
        let Some(Ok(verification)) = data.map(serde_json::from_value::<Option<Verification>>)
        else {
            return;
        };
        {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            known.verification = verification;
        }
        self.sign_in_changed(account).await;
    }

    /// Takes the account's request down where it waits no more; on Android
    /// shows one that does, unless it was shown, or the account is in front
    /// of the user, whose page shows it.
    async fn sign_in_changed(self: &Arc<Self>, account: &str) {
        self.announced.notify_waiters();
        let _turn = self.turn.lock().await;
        let now = now_ms();
        let (waiting, shown) = {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            let waiting = SignInRequest::waiting(known.verification.as_ref(), account, true, now);
            let shown = waiting.is_none() && known.sign_in_shown.take().is_some();
            // One an earlier run showed can end before this run was told
            // that it waits.
            let ended = known.verification.as_ref().filter(|ended| {
                waiting.is_none()
                    && SignInRequest::is(ended, account)
                    && known.sign_in_ended.as_ref() != Some(&ended.flow_id)
            });
            let ended = ended.map(|ended| ended.flow_id.clone());
            let slot = known.slot.clone();
            if ended.is_some() {
                known.sign_in_ended.clone_from(&ended);
            }
            let left = ended.is_some_and(|id| state.ledger.get(&slot, &id, now).is_some());
            (waiting, shown || left)
        };
        // One an earlier run left stays until the backend has taken it up
        // again; it goes by itself when it runs out.
        if shown {
            let close = Close::SignIn {
                account: account.to_owned(),
            };
            let _ = self.output.close(&close).await;
        }
        let Some(SignInRequest {
            flow_id,
            expires_at,
            ..
        }) = waiting
        else {
            return;
        };
        if self.trigger == Trigger::Page {
            return;
        }
        let in_front = self.output.in_front();
        let (shown, slot) = {
            let state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get(account) else {
                return;
            };
            let slot = known.slot.clone();
            if known.sign_in_shown.as_ref() == Some(&flow_id)
                || state.ledger.get(&slot, &flow_id, now).is_some()
                || !state.notifies(account)
                || (in_front && state.focus.account.as_deref() == Some(account))
            {
                (None, slot)
            } else if known.verified.is_none() {
                // Told once it is known which of the two is verified.
                return;
            } else {
                (sign_in_request(&state, account, now), slot)
            }
        };
        if let Some(shown) = shown {
            let settings = self.settings();
            if let Err(error) = self.output.show(&shown, settings).await {
                tracing::warn!("a verification request was not shown: {error}");
                return;
            }
            self.record(&slot, &flow_id, now, false);
            if let Some(expires_at) = expires_at {
                self.sign_in_expires(account, expires_at.saturating_sub(now));
            }
        }
        if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
            known.sign_in_shown = Some(flow_id.clone());
        }
        self.ack(account, vec![flow_id], Vec::new());
    }

    /// Looks at the account's request again once it ran out.
    fn sign_in_expires(self: &Arc<Self>, account: &str, left: u64) {
        let this = Arc::downgrade(self);
        let account = account.to_owned();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(left + 1)).await;
            if let Some(this) = this.upgrade() {
                let again: BoxFuture<'_, ()> = Box::pin(this.sign_in_changed(&account));
                again.await;
            }
        });
    }

    /// Shows the verification request of `account` that waits for the user,
    /// as the page asks (the desktop app).
    pub async fn show_sign_in(self: &Arc<Self>, account: &str) -> Result<(), String> {
        self.may_show(account)?;
        let lookup = || sign_in_request(&self.state.lock().unwrap(), account, now_ms());
        let none = || "the account has no verification request".to_owned();
        wait_for_announcement(&self.announced, lookup)
            .await
            .ok_or_else(none)?;
        let _turn = self.turn.lock().await;
        self.may_show(account)?;
        let settings = self.settings();
        // Looked up again in its turn: it may have been answered meanwhile.
        let shown = lookup().ok_or_else(none)?;
        self.output.show(&shown, settings).await?;
        let Shown::SignIn { request, .. } = shown else {
            return Ok(());
        };
        if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
            known.sign_in_shown = Some(request.flow_id);
        }
        if let Some(expires_at) = request.expires_at {
            self.sign_in_expires(account, expires_at.saturating_sub(now_ms()));
        }
        Ok(())
    }

    /// The calls that ring the account changed: the notification of one that
    /// rings no more goes, and a new one is told (Android).
    async fn incoming_calls(self: &Arc<Self>, account: &str, data: Option<Value>) {
        let Some(Ok(rings)) = data.map(serde_json::from_value::<Vec<IncomingCall>>) else {
            return;
        };
        {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            known.rings = rings;
        }
        self.announced.notify_waiters();
        let _turn = self.turn.lock().await;
        let over = {
            let state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get(account) else {
                return;
            };
            let rings = |shown: &&RingRef| !known.rings.iter().any(|ring| is_ring(ring, shown));
            known.rings_shown.iter().filter(rings).cloned().collect()
        };
        self.rings_over(account, over).await;
        if self.trigger == Trigger::Native {
            self.tell_rings(account).await;
        }
    }

    /// Shows the calls that ring `account`, unless the app is in front: the
    /// page shows them there. Each once, however often it is told of. Called
    /// in the notifier's turn.
    async fn tell_rings(self: &Arc<Self>, account: &str) {
        if self.output.in_front() || self.may_show(account).is_err() {
            return;
        }
        let now = now_ms();
        let new: Vec<IncomingCall> = {
            let state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get(account) else {
                return;
            };
            let told = |ring: &IncomingCall| known.rings_shown.iter().any(|one| is_ring(ring, one));
            known
                .rings
                .iter()
                .filter(|ring| ring.expires_ts > now && !told(ring))
                .cloned()
                .collect()
        };
        for ring in new {
            let title = name_or_id(ring.sender_name.as_deref(), &ring.sender);
            let ends = ring.expires_ts;
            let named = RingRef {
                room_id: ring.room_id,
                caller: ring.sender,
                caller_device: ring.caller_device,
                generation: ring.generation,
                notification: ring.notification,
            };
            if let Err(error) = self.show_ring(account, &named, &title, ends).await {
                tracing::warn!("a call was not told: {error}");
            }
        }
    }

    /// The app came on screen, where the page shows what rings, or left it
    /// (Android). Whether the system counts it as in front, which follows a
    /// little later: until then this is to be asked again, as what rings
    /// meanwhile goes by that.
    pub async fn app_moved(self: &Arc<Self>, on_screen: bool) -> bool {
        let _turn = self.turn.lock().await;
        let in_front = self.output.in_front();
        let shown: Vec<(String, Vec<RingRef>)> = {
            let state = self.state.lock().unwrap();
            let accounts = state.accounts.iter();
            accounts
                .map(|(account, known)| (account.clone(), known.rings_shown.clone()))
                .collect()
        };
        for (account, rings) in shown {
            if on_screen {
                self.rings_over(&account, rings).await;
            } else {
                self.tell_rings(&account).await;
            }
        }
        in_front
    }

    /// Takes down the notifications of `over`. Called in the notifier's
    /// turn.
    async fn rings_over(&self, account: &str, over: Vec<RingRef>) {
        for ring in over {
            {
                let mut state = self.state.lock().unwrap();
                let Some(known) = state.accounts.get_mut(account) else {
                    return;
                };
                let shown = known.rings_shown.len();
                known.rings_shown.retain(|one| *one != ring);
                if known.rings_shown.len() == shown {
                    continue;
                }
            }
            let close = Close::Call {
                account: account.to_owned(),
                call: call_of(&ring),
            };
            let _ = self.output.close(&close).await;
        }
    }

    /// Shows that a call rings `account`, as the page asks (the desktop
    /// app), until it rings no more.
    pub async fn show_call(
        self: &Arc<Self>,
        account: &str,
        ring: &RingRef,
        title: &str,
    ) -> Result<(), String> {
        self.may_show(account)?;
        let ends = || {
            let state = self.state.lock().unwrap();
            let known = state.accounts.get(account)?;
            let incoming = known.rings.iter().find(|one| is_ring(one, ring))?;
            (incoming.expires_ts > now_ms()).then_some(incoming.expires_ts)
        };
        let none = || "the call does not ring".to_owned();
        wait_for_announcement(&self.announced, ends)
            .await
            .ok_or_else(none)?;
        let _turn = self.turn.lock().await;
        self.may_show(account)?;
        // Looked up again in its turn: it may have ended meanwhile.
        let ends = ends().ok_or_else(none)?;
        self.show_ring(account, ring, title, ends).await
    }

    /// Shows a ring until `ends`. Called in the notifier's turn.
    async fn show_ring(
        self: &Arc<Self>,
        account: &str,
        ring: &RingRef,
        title: &str,
        ends: u64,
    ) -> Result<(), String> {
        let shown = Shown::Call {
            account: account.to_owned(),
            account_label: account_label(&self.state.lock().unwrap(), account),
            ring: ring.clone(),
            title: title.to_owned(),
            expires_at: ends,
        };
        self.output.show(&shown, self.settings()).await?;
        if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
            // A newer ring of the call has taken its place.
            known
                .rings_shown
                .retain(|one| call_of(one) != call_of(ring));
            known.rings_shown.push(ring.clone());
        }
        let this = Arc::downgrade(self);
        let (account, ring) = (account.to_owned(), ring.clone());
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(ends.saturating_sub(now_ms()))).await;
            if let Some(this) = this.upgrade() {
                this.hide_call(&account, &ring).await;
            }
        });
        Ok(())
    }

    /// The page stopped ringing for `ring`: it was answered, or ended by
    /// the page's own clock.
    pub async fn hide_call(&self, account: &str, ring: &RingRef) {
        let _turn = self.turn.lock().await;
        self.rings_over(account, vec![ring.clone()]).await;
    }

    async fn announced_event(self: &Arc<Self>, account: &str, notification: Notification) {
        let mut replaces = false;
        if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
            tracing::debug!(
                event = %notification.event_id,
                room = %notification.room_id,
                "notifier: announced"
            );
            // An event of a room read since is no request the page can make,
            // nor is one taken back.
            if !known.read_already(&notification)
                && !known.withdrawn.contains(&notification.event_id)
            {
                known.recent.push_back(notification.clone());
                replaces = notification.event_type != SEALED
                    && known.sealed.contains(&notification.event_id);
            }
            while known.recent.len() > RECENT {
                known.recent.pop_front();
            }
        }
        self.announced.notify_waiters();
        match self.trigger {
            Trigger::Native => self.consider(account, &notification).await,
            Trigger::Page if replaces => self.unseal(account, notification),
            Trigger::Page => {}
        }
    }

    /// Puts what an event says into the notification shown for it before it
    /// could be read, if that still stands (the desktop app). Not waited
    /// for: Windows takes the change only once the popup has gone.
    fn unseal(self: &Arc<Self>, account: &str, notification: Notification) {
        let this = self.clone();
        let account = account.to_owned();
        tauri::async_runtime::spawn(async move {
            let turn = this.turn.lock().await;
            let settings = this.settings();
            let shown = {
                let mut state = this.state.lock().unwrap();
                let Some(known) = state.accounts.get_mut(&account) else {
                    return;
                };
                known.sealed.retain(|id| *id != notification.event_id);
                // Read, left or deleted while this waited for its turn.
                let stands = known
                    .recent
                    .iter()
                    .any(|recent| recent.event_id == notification.event_id);
                if !settings.content || !stands || !state.notifies(&account) {
                    return;
                }
                message(
                    &state,
                    &account,
                    &state.accounts[&account],
                    &notification,
                    true,
                )
            };
            drop(turn);
            if let Err(error) = this.output.show(&shown, settings).await {
                tracing::warn!("a notification does not say what its message says: {error}");
            }
        });
    }

    /// A push said the account's notifications of a room, or all of them,
    /// were read elsewhere, which the room counts cannot say while the sync
    /// does not run.
    async fn read_elsewhere(&self, account: &str, read: ReadElsewhere) {
        let close = {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            let since = known.told_since(read.through);
            match (read.room_id, read.event_id) {
                // One event, which is not to be told after all.
                (Some(room_id), Some(event_id)) => {
                    known.recent.retain(|n| n.event_id != event_id);
                    keep_event(&mut known.withdrawn, &event_id);
                    Close::Event {
                        account: account.to_owned(),
                        room_id,
                        event_id,
                    }
                }
                // Something of the room was told meanwhile, and its
                // notification shows that too: not applied, and not
                // acknowledged, so that the backend looks again.
                (Some(room_id), None) if since.contains(&room_id) => return,
                (Some(room_id), None) => {
                    let newest = known
                        .rooms
                        .get(&room_id)
                        .and_then(|room| room.latest_id.clone());
                    known.settle(&room_id, newest);
                    Close::Rooms {
                        account: account.to_owned(),
                        room_ids: vec![room_id],
                    }
                }
                (None, _) if read.unread_rooms.is_empty() && since.is_empty() => {
                    known.recent.clear();
                    Close::Read {
                        account: account.to_owned(),
                    }
                }
                // Read everywhere but in rooms told of since: their
                // notifications stay.
                (None, _) => {
                    let mut unread = read.unread_rooms;
                    unread.extend(since);
                    known.recent.retain(|n| unread.contains(&n.room_id));
                    Close::LeftOver {
                        account: account.to_owned(),
                        unread,
                        before: u64::MAX,
                    }
                }
            }
        };
        let _turn = self.turn.lock().await;
        // Acknowledged only once the system no longer shows it: a push of
        // the read is handed over again otherwise.
        if let Err(error) = self.output.close(&close).await {
            tracing::warn!("a read elsewhere was not applied: {error}");
            return;
        }
        self.ack(account, Vec::new(), vec![read.seq]);
    }

    /// Tells the backend what the notifier took for good: a push that
    /// brought it counts as handled.
    fn ack(&self, account: &str, event_ids: Vec<String>, read_elsewhere: Vec<u64>) {
        if self.trigger != Trigger::Native {
            return;
        }
        let up = {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get(account) else {
                return;
            };
            let sign_in = known.sign_in.clone();
            state.next_req += 1;
            Up::Req {
                id: state.next_req,
                account: Some(account.to_owned()),
                sign_in,
                method: "notifications.ack".to_owned(),
                params: serde_json::json!({
                    "eventIds": event_ids,
                    "readElsewhere": read_elsewhere,
                }),
            }
        };
        self.send(up);
    }

    /// Shows an event the backend announced, unless it is not news to the
    /// user (Android). It is posted, then recorded, then acknowledged: a run
    /// that ends before the record is told the event again, and posting it
    /// again changes nothing that shows. What is not to be shown is
    /// acknowledged too; a post Android refused is not, so that a push of it
    /// is handed over again.
    async fn consider(&self, account: &str, notification: &Notification) {
        if is_invitation(notification) {
            return self.consider_invitation(account, notification).await;
        }
        let _turn = self.turn.lock().await;
        self.keep_settings();
        self.pay_owed().await;
        let in_front = self.output.in_front();
        let now = now_ms();
        let (decision, slot) = {
            let state = self.state.lock().unwrap();
            let decision = decide(&state, account, notification, in_front, now);
            let slot = state.accounts.get(account).map(|known| known.slot.clone());
            (decision, slot)
        };
        let Some(slot) = slot else {
            return;
        };
        // What decided it, without what was said or who said it: for the
        // device's log.
        tracing::info!(
            kind = %notification.event_type,
            shield = ?notification.shield,
            show = matches!(decision, Decision::Show(_)),
            "notifier: an announced event"
        );
        match decision {
            Decision::Show(shown) => {
                let settings = self.settings();
                if let Err(error) = self.output.show(&shown, settings).await {
                    tracing::warn!("a notification was not shown: {error}");
                    return;
                }
                let sealed = notification.event_type == SEALED;
                self.record(&slot, &notification.event_id, now, sealed);
            }
            Decision::Seen => self.record(&slot, &notification.event_id, now, false),
            Decision::Skip => {}
        }
        self.ack(account, vec![notification.event_id.clone()], Vec::new());
    }

    /// Shows an invitation a push told (the account did not sync), as the
    /// account's invitations, unless it was shown already, from the push or
    /// from the rooms; recorded, then acknowledged, as a message is.
    async fn consider_invitation(&self, account: &str, notification: &Notification) {
        let _turn = self.turn.lock().await;
        let now = now_ms();
        let shown = {
            let mut state = self.state.lock().unwrap();
            let enabled = state.notifies(account);
            let label = account_label(&state, account);
            let shown_before = |state: &State, slot: &str| {
                state
                    .ledger
                    .get(slot, &notification.event_id, now)
                    .is_some()
            };
            match state.accounts.get(account).map(|known| known.slot.clone()) {
                None => return,
                Some(slot) if !enabled || shown_before(&state, &slot) => Err(()),
                Some(slot) => {
                    let known = state.accounts.get_mut(account).expect("followed");
                    if known.seen_invites.insert(notification.room_id.clone()) {
                        let name = known
                            .rooms
                            .get(&notification.room_id)
                            .map(|room| room.name.clone())
                            .or_else(|| notification.room_name.clone())
                            .filter(|name| !name.trim().is_empty())
                            .unwrap_or_else(|| notification.room_id.clone());
                        Ok((
                            slot,
                            Shown::Invites {
                                account: account.to_owned(),
                                account_name: known.name.clone(),
                                account_label: label,
                                new: vec![name],
                            },
                        ))
                    } else {
                        Err(())
                    }
                }
            }
        };
        // Not to be shown (off, or shown already): only acknowledged.
        if let Ok((slot, shown)) = shown {
            let settings = self.settings();
            if let Err(error) = self.output.show(&shown, settings).await {
                tracing::warn!("an invitation was not shown: {error}");
                // Shown by the next push of it.
                if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
                    known.seen_invites.remove(&notification.room_id);
                }
                return;
            }
            self.record(&slot, &notification.event_id, now, false);
        }
        self.ack(account, vec![notification.event_id.clone()], Vec::new());
    }

    fn record(&self, slot: &str, event_id: &str, now: u64, sealed: bool) {
        let mut state = self.state.lock().unwrap();
        state.ledger.record(slot, event_id, now, sealed);
        self.save_ledger(&state);
    }

    fn save_ledger(&self, state: &State) {
        if let Some(file) = &self.ledger_file
            && let Err(error) = state.ledger.save(file)
        {
            // The next change writes the whole ledger again.
            tracing::warn!("the notification ledger was not written: {error}");
        }
    }

    async fn show_new_invites(&self, account: &str, new: Vec<String>) -> Result<(), String> {
        let _turn = self.turn.lock().await;
        self.may_show(account)?;
        let shown = {
            let state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get(account) else {
                return Err("the account is signed out".to_owned());
            };
            // Only those still there and still unseen.
            let new: Vec<&String> = new
                .iter()
                .filter(|id| {
                    known.rooms.get(*id).is_some_and(|room| room.invited)
                        && !known.seen_invites.contains(*id)
                })
                .collect();
            if new.is_empty() {
                return Err("the account has no new invitations".to_owned());
            }
            Shown::Invites {
                account: account.to_owned(),
                account_name: known.name.clone(),
                account_label: account_label(&state, account),
                new: new
                    .iter()
                    .map(|id| {
                        known
                            .rooms
                            .get(*id)
                            .map(|room| room.name.clone())
                            .filter(|name| !name.trim().is_empty())
                            .unwrap_or_else(|| (*id).clone())
                    })
                    .collect(),
            }
        };
        if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
            known.seen_invites.extend(new);
        }
        let settings = self.settings();
        self.output.show(&shown, settings).await
    }

    /// Shows the notification for an event the backend announced to
    /// `account` in `room_id`, as the page asks (the desktop app). A room read
    /// or left since takes the request back.
    pub async fn show_event(
        self: &Arc<Self>,
        account: &str,
        room_id: &str,
        event_id: &str,
    ) -> Result<(), String> {
        self.may_show(account)?;
        let lookup = || {
            let state = self.state.lock().unwrap();
            let known = state.accounts.get(account)?;
            let notification = known
                .recent
                .iter()
                .rev()
                .find(|n| n.event_id == event_id && n.room_id == room_id)?;
            Some(message(&state, account, known, notification, false))
        };
        wait_for_announcement(&self.announced, lookup)
            .await
            .ok_or_else(|| {
                tracing::debug!(event = %event_id, "notifier: the page named an event not announced");
                "the backend announced no such event".to_owned()
            })?;
        let _turn = self.turn.lock().await;
        self.may_show(account)?;
        let settings = self.settings();
        // Looked up again in its turn: a read, a leave or a sign-out that
        // came while it waited wins.
        let shown = lookup().ok_or_else(|| {
            tracing::debug!(event = %event_id, "notifier: read or left before its turn");
            "the room was read or left".to_owned()
        })?;
        self.output.show(&shown, settings).await?;
        if let Shown::Message { notification, .. } = &shown
            && notification.event_type == SEALED
        {
            let readable = {
                let mut state = self.state.lock().unwrap();
                let Some(known) = state.accounts.get_mut(account) else {
                    return Ok(());
                };
                keep_event(&mut known.sealed, event_id);
                // Announced while it was shown.
                let newest = known.recent.iter().rev().find(|n| n.event_id == event_id);
                newest.filter(|newest| newest.event_type != SEALED).cloned()
            };
            if let Some(readable) = readable {
                self.unseal(account, readable);
            }
        }
        Ok(())
    }

    /// Shows how many invitations `account` has, when it has new ones, as
    /// the page asks (the desktop app).
    pub async fn show_invites(&self, account: &str) -> Result<(), String> {
        self.may_show(account)?;
        let new = wait_for_announcement(&self.announced, || {
            let state = self.state.lock().unwrap();
            let new = state.accounts.get(account)?.new_invites();
            (!new.is_empty()).then_some(new)
        })
        .await
        .ok_or_else(|| "the account has no new invitations".to_owned())?;
        self.show_new_invites(account, new).await
    }

    /// Shows a notification that says notifications work.
    pub async fn test(&self) -> Result<(), String> {
        let _turn = self.turn.lock().await;
        let settings = self.settings();
        self.output.show(&Shown::Test, settings).await
    }
}

fn subscription(
    id: u32,
    account: Option<String>,
    sign_in: Option<String>,
    stream: &str,
    trigger: Trigger,
) -> Up {
    // On Android the notifier keeps a record of what it took, and says so:
    // a push counts as handled only once it acknowledged its result.
    let params = if trigger == Trigger::Native && stream == "notifications" {
        serde_json::json!({ "acknowledges": true })
    } else {
        Value::Null
    };
    Up::Sub {
        id,
        account,
        sign_in,
        stream: stream.to_owned(),
        params,
    }
}

/// The process's notifier, for what only has a reference to it.
static INSTANCE: std::sync::OnceLock<Arc<Notifier>> = std::sync::OnceLock::new();

/// Makes `notifier` the process's notifier, if none is.
pub fn install(notifier: Arc<Notifier>) -> Arc<Notifier> {
    INSTANCE.get_or_init(|| notifier).clone()
}

/// The process's notifier, once one is installed.
pub fn get() -> Option<Arc<Notifier>> {
    INSTANCE.get().cloned()
}

/// Starts the notifier of the Android app, once per process, on the
/// process's backend (`process.rs`), which the plugin's setup made or found.
#[cfg(target_os = "android")]
pub fn start_android() {
    let Some(process) = crate::process::current() else {
        tracing::warn!("notifications have no backend to follow");
        return;
    };
    android::start(process.root().to_path_buf(), process_connect());
}

/// A connection to the process's backend, with or without a window.
#[cfg_attr(not(any(target_os = "android", target_os = "ios")), allow(dead_code))]
pub(crate) fn process_connect() -> Connect {
    Box::new(|sink| Box::pin(async move { crate::connect_process(move |down| sink(down)).await }))
}

/// Waits a little for the backend's announcement of what the page asks to
/// show: the page and the notifier receive it on separate streams.
async fn wait_for_announcement<T>(
    announced: &tokio::sync::Notify,
    lookup: impl Fn() -> Option<T>,
) -> Option<T> {
    let deadline = Instant::now() + ANNOUNCEMENT_PATIENCE;
    loop {
        let waiting = announced.notified();
        if let Some(value) = lookup() {
            return Some(value);
        }
        let left = deadline.checked_duration_since(Instant::now())?;
        tokio::time::timeout(left, waiting).await.ok()?;
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_millis() as u64)
        .unwrap_or_default()
}

#[cfg(test)]
mod tests;
