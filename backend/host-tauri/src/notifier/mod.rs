//! The app's own system notifications: a follower of the backend that knows
//! every signed-in account, its rooms, what the backend announces and which
//! invitations are new, and keeps a ledger of what it showed. Each platform
//! gives it an [`Output`]: D-Bus on Linux (`src-tauri`), the app's Kotlin
//! helper on Android ([`android`]).
//!
//! It never decides that an event notifies: the backend does, with this
//! device's rules, and announces it on the account's `notifications`
//! stream. The notifier decides whether to show it now, and when what it
//! showed goes:
//!
//! - nothing while notifications are off, and nothing for an event it showed
//!   already, in this run or an earlier one (the ledger);
//! - in the Linux app the page names each event to show ([`Trigger::Page`]),
//!   as it does in a browser; on Android the notifier shows what the backend
//!   announces by itself ([`Trigger::Native`]), except for the room the user
//!   has in front of them;
//! - a room's notification goes when the room is read (it had something
//!   unread and has nothing now) or left; an account's when it signs out;
//!   every one when notifications go off.

#[cfg(target_os = "android")]
pub mod android;
pub mod ledger;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub mod text;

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
    notifications::Notification,
    rooms::{Membership, RoomSummary},
    session::Session,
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
const ANNOUNCEMENT_PATIENCE: Duration = Duration::from_secs(3);
/// How long after an account's first sync what an earlier run left is
/// checked against the room counts, which settle shortly after it.
const LEFT_OVER_DELAY: Duration = Duration::from_secs(15);
const LEDGER_FILE: &str = "notifier-ledger.json";
const SETTINGS_FILE: &str = "notifier-settings.json";

/// What receives everything the backend sends the notifier.
pub type Sink = Arc<dyn Fn(Down) + Send + Sync>;
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
/// Makes a connection to the process's backend that sends to the sink.
pub type Connect =
    Box<dyn FnOnce(Sink) -> BoxFuture<'static, Result<NativeConnection, String>> + Send>;

/// What one notification stands for: one per room, and one for each
/// account's invitations.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Key {
    Room { account: String, room_id: String },
    Invites { account: String },
}

impl Key {
    pub fn account(&self) -> &str {
        match self {
            Key::Room { account, .. } | Key::Invites { account } => account,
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
    /// The account's: it signed out or stopped.
    Account { account: String },
    /// Every one: notifications went off.
    All,
    /// The account's room notifications an earlier run left, for rooms that
    /// have nothing unread now. Only where notifications outlive the app
    /// (Android); `shown_here` are those this run showed.
    LeftOver {
        account: String,
        unread: Vec<String>,
        shown_here: Vec<String>,
    },
}

impl Close {
    /// Whether a notification this run showed goes.
    pub fn matches(&self, key: &Key) -> bool {
        match (self, key) {
            (Close::All, _) => true,
            (Close::Account { account }, key) => key.account() == account,
            (
                Close::Rooms { account, room_ids },
                Key::Room {
                    account: a,
                    room_id,
                },
            ) => a == account && room_ids.contains(room_id),
            (Close::Invites { account }, Key::Invites { account: a }) => a == account,
            _ => false,
        }
    }
}

/// One notification to show, or to put in place of the one shown for its
/// key.
#[derive(Clone, Debug, PartialEq)]
pub enum Shown {
    Message {
        account: String,
        /// The account's display name or user ID.
        account_name: String,
        /// The room's name, when the room is known.
        room_name: Option<String>,
        direct: bool,
        /// What the room's count shows.
        unread: u32,
        notification: Box<Notification>,
    },
    Invites {
        account: String,
        account_name: String,
        /// The names of the rooms that invited the account since the last
        /// such notification.
        new: Vec<String>,
    },
    /// The notification Settings shows when asked to test.
    Test,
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
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            enabled: true,
            sound: true,
            content: true,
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
    /// The page names each event (the Linux app).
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
    /// Takes away what `close` picks.
    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, ()>;
    /// Whether the app is on the screen now.
    fn in_front(&self) -> bool {
        false
    }
}

/// What one room tells the notifier.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RoomKnown {
    pub name: String,
    pub invited: bool,
    pub direct: bool,
    pub space: bool,
    /// Anything that notifies is unread.
    pub unread: bool,
    pub count: u32,
}

impl From<&RoomSummary> for RoomKnown {
    fn from(room: &RoomSummary) -> Self {
        RoomKnown {
            name: room.name.clone(),
            invited: room.membership == Membership::Invited,
            direct: room.is_direct,
            space: room.is_space,
            unread: room.unread.notifications > 0 || room.unread.mentions > 0,
            count: room.unread.notifications.max(room.unread.mentions),
        }
    }
}

/// Whether a room's notification goes, now that the room reads `now`: it
/// was read (it had something unread, and has nothing now), or left.
pub fn room_settled(before: Option<&RoomKnown>, now: Option<&RoomKnown>) -> bool {
    match (before, now) {
        (_, None) => true,
        (Some(before), Some(now)) => before.unread && !now.unread,
        (None, Some(_)) => false,
    }
}

#[derive(Debug, Default)]
struct AccountKnown {
    subs: Vec<u32>,
    name: String,
    rooms: HashMap<String, RoomKnown>,
    /// The invitations already announced, or there before the first
    /// snapshot of the rooms: not news.
    seen_invites: HashSet<String>,
    rooms_known: bool,
    recent: VecDeque<Notification>,
    /// The first sync of this run was applied.
    loaded: bool,
    /// The rooms this run showed a notification for.
    shown_here: HashSet<String>,
}

impl AccountKnown {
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
}

/// What a change of an account's rooms asks for.
#[derive(Debug, Default, PartialEq, Eq)]
struct RoomsChange {
    settled: Vec<String>,
    invites_gone: bool,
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
    for (room_id, now) in changes {
        if room_settled(known.rooms.get(&room_id), now.as_ref()) {
            settled.push(room_id.clone());
        }
        if !now.as_ref().is_some_and(|room| room.invited) {
            known.seen_invites.remove(&room_id);
        }
        match now {
            Some(room) => known.rooms.insert(room_id, room),
            None => known.rooms.remove(&room_id),
        };
    }
    if !known.rooms_known {
        known.rooms_known = true;
        known.seen_invites = known
            .rooms
            .iter()
            .filter(|(_, room)| room.invited)
            .map(|(id, _)| id.clone())
            .collect();
    }
    for room_id in &settled {
        known.shown_here.remove(room_id);
    }
    RoomsChange {
        settled,
        invites_gone: invites_before > 0 && known.invites() == 0,
    }
}

/// Which accounts a snapshot or diff of the accounts says are running, and
/// which were removed.
fn apply_accounts(
    followed: impl Iterator<Item = String>,
    data: Option<Value>,
    ops: Vec<Value>,
) -> (HashMap<String, Option<String>>, HashSet<String>) {
    // `Some(name)`: ready; `None`: not ready (or gone).
    let mut ready: HashMap<String, Option<String>> = followed
        .map(|account| (account, Some(String::new())))
        .collect();
    let mut removed = HashSet::new();
    let name = |summary: &AccountSummary| {
        summary
            .display_name
            .clone()
            .filter(|name| !name.trim().is_empty())
            .or_else(|| summary.user_id.clone())
            .unwrap_or_else(|| summary.account.clone())
    };
    if let Some(data) = data {
        ready.clear();
        for summary in serde_json::from_value::<Vec<AccountSummary>>(data).unwrap_or_default() {
            let is_ready = summary.phase == AccountPhase::Ready;
            ready.insert(summary.account.clone(), is_ready.then(|| name(&summary)));
        }
    }
    for op in ops {
        match serde_json::from_value::<KeyedOp<AccountSummary>>(op) {
            Ok(KeyedOp::Upsert { value }) => {
                let is_ready = value.phase == AccountPhase::Ready;
                ready.insert(value.account.clone(), is_ready.then(|| name(&value)));
            }
            Ok(KeyedOp::Remove { key }) => {
                ready.insert(key.clone(), None);
                removed.insert(key);
            }
            Err(_) => {}
        }
    }
    (ready, removed)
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

fn decide(state: &State, account: &str, notification: &Notification, in_front: bool) -> Decision {
    if !state.settings.enabled {
        return Decision::Skip;
    }
    let Some(known) = state.accounts.get(account) else {
        return Decision::Skip;
    };
    if state.ledger.has(account, &notification.event_id) {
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
    Decision::Show(Shown::Message {
        account: account.to_owned(),
        account_name: known.name.clone(),
        room_name: room
            .map(|room| room.name.clone())
            .filter(|name| !name.trim().is_empty()),
        direct: room.is_some_and(|room| room.direct),
        unread: room.map(|room| room.count).unwrap_or(0).max(1),
        notification: Box::new(notification.clone()),
    })
}

#[derive(Debug)]
enum Sub {
    Accounts,
    Rooms(String),
    Notifications(String),
    Session(String),
}

#[derive(Default)]
struct State {
    accounts: HashMap<String, AccountKnown>,
    subs: HashMap<u32, Sub>,
    next_sub: u32,
    ledger: Ledger,
    settings: Settings,
    focus: Focus,
}

impl State {
    fn subscribe(&mut self, sub: Sub) -> u32 {
        self.next_sub += 1;
        let id = self.next_sub;
        self.subs.insert(id, sub);
        id
    }
}

pub struct Notifier {
    output: Arc<dyn Output>,
    trigger: Trigger,
    state: Mutex<State>,
    /// Woken whenever the backend announces an event or a room changes.
    announced: tokio::sync::Notify,
    /// Held from deciding to show to recording what was shown, and while
    /// closing: notifications that come together replace each other in
    /// order, and none outlives a switch that turned them off.
    turn: tokio::sync::Mutex<()>,
    connection: Mutex<Option<NativeConnection>>,
    ledger_file: Option<PathBuf>,
    settings_file: Option<PathBuf>,
}

impl Notifier {
    /// A notifier that shows through `output` and keeps its ledger, and on
    /// Android its settings, in `dir`. In the Linux app it starts with
    /// notifications off, until the page says.
    pub fn new(output: Arc<dyn Output>, trigger: Trigger, dir: Option<PathBuf>) -> Arc<Self> {
        let ledger_file = dir.as_ref().map(|dir| dir.join(LEDGER_FILE));
        let settings_file = match trigger {
            Trigger::Native => dir.as_ref().map(|dir| dir.join(SETTINGS_FILE)),
            Trigger::Page => None,
        };
        let settings = match (&settings_file, trigger) {
            (Some(file), _) => std::fs::read(file)
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default(),
            (None, Trigger::Page) => Settings {
                enabled: false,
                ..Settings::default()
            },
            (None, Trigger::Native) => Settings::default(),
        };
        Arc::new(Notifier {
            output,
            trigger,
            state: Mutex::new(State {
                ledger: Ledger::load(ledger_file.as_ref()),
                settings,
                ..State::default()
            }),
            announced: tokio::sync::Notify::new(),
            turn: tokio::sync::Mutex::default(),
            connection: Mutex::default(),
            ledger_file,
            settings_file,
        })
    }

    /// Starts following the backend: the accounts, their rooms and the
    /// events it announces.
    pub fn start(self: &Arc<Self>, connect: Connect) {
        let this = self.clone();
        tauri::async_runtime::spawn(async move {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Down>();
            let sink: Sink = Arc::new(move |down| {
                let _ = tx.send(down);
            });
            let connection = match connect(sink).await {
                Ok(connection) => connection,
                Err(error) => {
                    tracing::warn!("notifications cannot follow the backend: {error}");
                    return;
                }
            };
            let id = this.state.lock().unwrap().subscribe(Sub::Accounts);
            connection.send(Up::Sub {
                id,
                account: None,
                sign_in: None,
                stream: "accounts".to_owned(),
                params: Value::Null,
            });
            *this.connection.lock().unwrap() = Some(connection);
            while let Some(down) = rx.recv().await {
                this.take_in(down).await;
            }
        });
    }

    fn send(&self, up: Up) {
        if let Some(connection) = self.connection.lock().unwrap().as_ref() {
            connection.send(up);
        }
    }

    pub fn settings(&self) -> Settings {
        self.state.lock().unwrap().settings
    }

    /// Takes the device's switches. Off takes away what is shown.
    pub async fn set_settings(&self, settings: Settings) {
        let _turn = self.turn.lock().await;
        let before = std::mem::replace(&mut self.state.lock().unwrap().settings, settings);
        if let Some(file) = &self.settings_file
            && before != settings
        {
            if let Some(dir) = file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            if let Ok(bytes) = serde_json::to_vec(&settings) {
                let _ = std::fs::write(file, bytes);
            }
        }
        if !settings.enabled {
            self.output.close(&Close::All).await;
        }
    }

    /// Turns notifications on or off, as the user's setting says.
    pub async fn set_enabled(&self, enabled: bool) {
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
                tracing::warn!("a stream notifications follow ended: {}", error.message);
                self.state.lock().unwrap().subs.remove(&sub);
                return;
            }
            _ => return,
        };
        let what = {
            let state = self.state.lock().unwrap();
            match state.subs.get(&sub) {
                Some(Sub::Accounts) => Sub::Accounts,
                Some(Sub::Rooms(account)) => Sub::Rooms(account.clone()),
                Some(Sub::Notifications(account)) => Sub::Notifications(account.clone()),
                Some(Sub::Session(account)) => Sub::Session(account.clone()),
                None => return,
            }
        };
        match what {
            Sub::Accounts => self.accounts(data, ops).await,
            Sub::Rooms(account) => self.rooms(&account, data, ops).await,
            Sub::Notifications(account) => {
                let Some(Ok(Some(notification))) =
                    data.map(serde_json::from_value::<Option<Notification>>)
                else {
                    return;
                };
                if let Some(known) = self.state.lock().unwrap().accounts.get_mut(&account) {
                    known.recent.push_back(notification.clone());
                    while known.recent.len() > RECENT {
                        known.recent.pop_front();
                    }
                }
                self.announced.notify_waiters();
                if self.trigger == Trigger::Native {
                    self.consider(&account, &notification).await;
                }
            }
            Sub::Session(account) => self.session(&account, data),
        }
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
        let (ready, removed) = apply_accounts(followed.into_iter(), data, ops);
        for (account, name) in ready {
            let followed = self.state.lock().unwrap().accounts.contains_key(&account);
            match name {
                Some(name) if !followed => {
                    let mut streams = vec!["rooms", "notifications"];
                    if self.trigger == Trigger::Native {
                        streams.push("session");
                    }
                    let subs: Vec<(u32, &str)> = {
                        let mut state = self.state.lock().unwrap();
                        let subs = streams
                            .iter()
                            .map(|stream| {
                                let sub = match *stream {
                                    "rooms" => Sub::Rooms(account.clone()),
                                    "notifications" => Sub::Notifications(account.clone()),
                                    _ => Sub::Session(account.clone()),
                                };
                                (state.subscribe(sub), *stream)
                            })
                            .collect::<Vec<_>>();
                        state.accounts.insert(
                            account.clone(),
                            AccountKnown {
                                subs: subs.iter().map(|(id, _)| *id).collect(),
                                name,
                                ..AccountKnown::default()
                            },
                        );
                        subs
                    };
                    for (id, stream) in subs {
                        self.send(Up::Sub {
                            id,
                            account: Some(account.clone()),
                            sign_in: None,
                            stream: stream.to_owned(),
                            params: Value::Null,
                        });
                    }
                }
                Some(name) => {
                    if !name.is_empty()
                        && let Some(known) = self.state.lock().unwrap().accounts.get_mut(&account)
                    {
                        known.name = name;
                    }
                }
                None if followed => {
                    // Signed out, or no longer running: its notifications go.
                    let gone = self.state.lock().unwrap().accounts.remove(&account);
                    if let Some(gone) = gone {
                        for id in gone.subs {
                            self.state.lock().unwrap().subs.remove(&id);
                            self.send(Up::Unsub { id });
                        }
                    }
                    let _turn = self.turn.lock().await;
                    self.output
                        .close(&Close::Account {
                            account: account.clone(),
                        })
                        .await;
                }
                None => {}
            }
            if removed.contains(&account) {
                let mut state = self.state.lock().unwrap();
                state.ledger.forget(&account);
                state.ledger.save(self.ledger_file.as_ref());
            }
        }
    }

    async fn rooms(&self, account: &str, data: Option<Value>, ops: Vec<Value>) {
        let (change, new_invites) = {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            let knew_rooms = known.rooms_known;
            let change = apply_rooms(known, data, ops);
            let new_invites = if knew_rooms && self.trigger == Trigger::Native {
                known.new_invites()
            } else {
                Vec::new()
            };
            (change, new_invites)
        };
        self.announced.notify_waiters();
        if !change.settled.is_empty() {
            let _turn = self.turn.lock().await;
            self.output
                .close(&Close::Rooms {
                    account: account.to_owned(),
                    room_ids: change.settled,
                })
                .await;
        }
        if change.invites_gone {
            let _turn = self.turn.lock().await;
            self.output
                .close(&Close::Invites {
                    account: account.to_owned(),
                })
                .await;
        }
        if !new_invites.is_empty() {
            let _ = self.show_new_invites(account, new_invites).await;
        }
    }

    fn session(self: &Arc<Self>, account: &str, data: Option<Value>) {
        // A value stream sends its value whole each time.
        let Some(Ok(session)) = data.map(serde_json::from_value::<Session>) else {
            return;
        };
        if !session.room_list_loaded {
            return;
        }
        {
            let mut state = self.state.lock().unwrap();
            let Some(known) = state.accounts.get_mut(account) else {
                return;
            };
            if std::mem::replace(&mut known.loaded, true) {
                return;
            }
        }
        // What an earlier run of the app left goes for rooms that were read
        // meanwhile, once the counts of this run have settled.
        let this = self.clone();
        let account = account.to_owned();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LEFT_OVER_DELAY).await;
            let close = {
                let state = this.state.lock().unwrap();
                let Some(known) = state.accounts.get(&account) else {
                    return;
                };
                Close::LeftOver {
                    account: account.clone(),
                    unread: known
                        .rooms
                        .iter()
                        .filter(|(_, room)| room.unread)
                        .map(|(id, _)| id.clone())
                        .collect(),
                    shown_here: known.shown_here.iter().cloned().collect(),
                }
            };
            let _turn = this.turn.lock().await;
            this.output.close(&close).await;
        });
    }

    /// Shows an event the backend announced, unless it is not news to the
    /// user (Android).
    async fn consider(&self, account: &str, notification: &Notification) {
        let _turn = self.turn.lock().await;
        let in_front = self.output.in_front();
        let decision = decide(&self.state.lock().unwrap(), account, notification, in_front);
        match decision {
            Decision::Show(shown) => {
                let settings = self.settings();
                match self.output.show(&shown, settings).await {
                    Ok(()) => self.shown(account, &notification.event_id, Some(&shown)),
                    Err(error) => tracing::warn!("a notification was not shown: {error}"),
                }
            }
            Decision::Seen => self.shown(account, &notification.event_id, None),
            Decision::Skip => {}
        }
    }

    fn shown(&self, account: &str, event_id: &str, shown: Option<&Shown>) {
        let mut state = self.state.lock().unwrap();
        state.ledger.record(account, event_id, now_ms());
        state.ledger.save(self.ledger_file.as_ref());
        if let (Some(Key::Room { room_id, .. }), Some(known)) =
            (shown.and_then(Shown::key), state.accounts.get_mut(account))
        {
            known.shown_here.insert(room_id);
        }
    }

    async fn show_new_invites(&self, account: &str, new: Vec<String>) -> Result<(), String> {
        let _turn = self.turn.lock().await;
        let shown = {
            let state = self.state.lock().unwrap();
            if !state.settings.enabled {
                return Err("notifications are off".to_owned());
            }
            let Some(known) = state.accounts.get(account) else {
                return Err("the account is signed out".to_owned());
            };
            Shown::Invites {
                account: account.to_owned(),
                account_name: known.name.clone(),
                new: new
                    .iter()
                    .map(|id| {
                        known
                            .rooms
                            .get(id)
                            .map(|room| room.name.clone())
                            .filter(|name| !name.trim().is_empty())
                            .unwrap_or_else(|| id.clone())
                    })
                    .collect(),
            }
        };
        let settings = self.settings();
        self.output.show(&shown, settings).await?;
        if let Some(known) = self.state.lock().unwrap().accounts.get_mut(account) {
            known.seen_invites.extend(new);
        }
        Ok(())
    }

    /// Shows the notification for an event the backend announced to
    /// `account` in `room_id`, as the page asks (the Linux app).
    pub async fn show_event(
        &self,
        account: &str,
        room_id: &str,
        event_id: &str,
    ) -> Result<(), String> {
        if !self.settings().enabled {
            return Err("notifications are off".to_owned());
        }
        let shown = wait_for_announcement(&self.announced, || {
            let state = self.state.lock().unwrap();
            let known = state.accounts.get(account)?;
            let notification = known
                .recent
                .iter()
                .rev()
                .find(|n| n.event_id == event_id && n.room_id == room_id)?;
            let room = known.rooms.get(room_id);
            Some(Shown::Message {
                account: account.to_owned(),
                account_name: known.name.clone(),
                room_name: room.map(|room| room.name.clone()),
                direct: room.is_some_and(|room| room.direct),
                unread: room.map(|room| room.count).unwrap_or(0).max(1),
                notification: Box::new(notification.clone()),
            })
        })
        .await
        .ok_or_else(|| "the backend announced no such event".to_owned())?;
        let _turn = self.turn.lock().await;
        let settings = self.settings();
        if !settings.enabled {
            return Err("notifications are off".to_owned());
        }
        if !self.state.lock().unwrap().accounts.contains_key(account) {
            return Err("the account is signed out".to_owned());
        }
        self.output.show(&shown, settings).await?;
        self.shown(account, event_id, Some(&shown));
        Ok(())
    }

    /// Shows how many invitations `account` has, when it has new ones, as
    /// the page asks (the Linux app).
    pub async fn show_invites(&self, account: &str) -> Result<(), String> {
        if !self.settings().enabled {
            return Err("notifications are off".to_owned());
        }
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

/// Starts the notifier of the Android app, once per process.
#[cfg(target_os = "android")]
pub fn start_android<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    let Ok(dir) = app.path().app_data_dir() else {
        tracing::warn!("notifications have no place for their ledger");
        return;
    };
    let app = app.clone();
    android::start(
        dir,
        Box::new(move |sink| {
            Box::pin(async move { crate::connect_native(&app, move |down| sink(down)).await })
        }),
    );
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
