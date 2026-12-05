//! The desktop app's own system notifications on Linux, where WebKitGTK
//! shows none of the page's.
//!
//! The page asks for a notification by what it is about: an event the
//! backend announced to the account, or the account's invitations. This side
//! decides. It shows nothing while notifications are off, nothing for an
//! event the backend did not announce, and it writes the text itself from
//! what the backend says: the room's name, and "New inbox notification from" the
//! sender, never anything from the message. Every notification goes over one
//! connection to the session bus, each call with a deadline, off the UI
//! thread. A room has one notification at most, which a newer one replaces,
//! and only `MAX_LIVE` are shown at once. One listener follows the clicks and
//! closes for all of them. A click brings the window forward and has the
//! page open the account's notifications or invitations.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use dirac_host_tauri::protocol::{
    accounts::{AccountPhase, AccountSummary},
    notifications::Notification,
    rooms::{Membership, RoomSummary},
    Down, KeyedOp, Up,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

const BUS_NAME: &str = "org.freedesktop.Notifications";
const OBJECT_PATH: &str = "/org/freedesktop/Notifications";
const INTERFACE: &str = "org.freedesktop.Notifications";
const CLICKED_EVENT: &str = "notification-clicked";
const SHOWN_FILE: &str = "linux-notifications.json";

/// How long one call to the notification server may take. A server that
/// takes the call and never answers holds nothing up for longer.
const DEADLINE: Duration = Duration::from_secs(5);
/// How long a server that let a call run out its deadline is left alone.
const COOL_DOWN: Duration = Duration::from_secs(30);
/// How many notifications are shown at once at most; past it the oldest
/// is closed.
pub(crate) const MAX_LIVE: usize = 10;
/// How many announced events each account keeps for the page to ask about.
const RECENT: usize = 64;
/// How long a request waits for the backend's announcement of its event to
/// reach this side, which hears it at the same moment as the page.
const ANNOUNCEMENT_PATIENCE: Duration = Duration::from_secs(3);

/// What one notification stands for: one per room, and one for each
/// account's invitations.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum Key {
    Room { account: String, room_id: String },
    Invites { account: String },
}

impl Key {
    fn account(&self) -> &str {
        match self {
            Key::Room { account, .. } | Key::Invites { account } => account,
        }
    }
}

/// What the page is told about a click.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Clicked {
    account: String,
    /// `notifications` or `invites`.
    opens: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    room_id: Option<String>,
}

impl From<&Key> for Clicked {
    fn from(key: &Key) -> Self {
        match key {
            Key::Room { account, room_id } => Clicked {
                account: account.clone(),
                opens: "notifications",
                room_id: Some(room_id.clone()),
            },
            Key::Invites { account } => Clicked {
                account: account.clone(),
                opens: "invites",
                room_id: None,
            },
        }
    }
}

/// The notifications shown now, oldest first.
#[derive(Debug, Default)]
pub(crate) struct Live {
    daemon: Option<Daemon>,
    shown: VecDeque<(u32, Key)>,
}

impl Live {
    fn use_daemon(&mut self, daemon: &Daemon) -> bool {
        if self.daemon.as_ref() == Some(daemon) {
            return false;
        }
        self.shown.clear();
        self.daemon = Some(daemon.clone());
        true
    }

    /// The notification a new one for `key` replaces.
    pub(crate) fn replaces(&self, key: &Key) -> Option<u32> {
        self.shown.iter().find(|(_, k)| k == key).map(|(id, _)| *id)
    }

    /// Records that `id` now shows `key`; says which notifications to close
    /// to stay within `MAX_LIVE`.
    pub(crate) fn shown(&mut self, id: u32, key: Key) -> Vec<u32> {
        self.shown.retain(|(i, k)| *i != id && *k != key);
        self.shown.push_back((id, key));
        let mut over = Vec::new();
        while self.shown.len() > MAX_LIVE {
            if let Some((id, _)) = self.shown.pop_front() {
                over.push(id);
            }
        }
        over
    }

    /// Forgets `id`, which the server closed; says what it showed.
    pub(crate) fn closed(&mut self, id: u32) -> Option<Key> {
        let at = self.shown.iter().position(|(i, _)| *i == id)?;
        self.shown.remove(at).map(|(_, key)| key)
    }

    pub(crate) fn key(&self, id: u32) -> Option<&Key> {
        self.shown.iter().find(|(i, _)| *i == id).map(|(_, k)| k)
    }

    /// Takes every notification `matches` picks.
    pub(crate) fn take(&mut self, matches: impl Fn(&Key) -> bool) -> Vec<u32> {
        let (taken, kept): (VecDeque<_>, VecDeque<_>) =
            self.shown.drain(..).partition(|(_, k)| matches(k));
        self.shown = kept;
        taken.into_iter().map(|(id, _)| id).collect()
    }

    fn ids(&self) -> Vec<u32> {
        self.shown.iter().map(|(id, _)| *id).collect()
    }
}

/// What the server's notifications read as markup, as `GetCapabilities`
/// says: the body is escaped for those alone.
pub(crate) fn body_text(body: &str, markup: bool) -> String {
    if !markup {
        return body.to_owned();
    }
    body.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The body of a message notification: who sent it, never what it says.
pub(crate) fn message_body(notification: &Notification) -> String {
    let name = notification
        .sender_name
        .as_deref()
        .filter(|name| !name.trim().is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            notification
                .sender
                .trim_start_matches('@')
                .split(':')
                .next()
                .unwrap_or_default()
                .to_owned()
        });
    format!("New inbox notification from {name}")
}

pub(crate) fn invites_body(count: usize) -> String {
    format!("You have {count} new invitation request.")
}

/// What one room tells this side.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct RoomKnown {
    name: String,
    invited: bool,
    /// Anything that notifies is unread.
    unread: bool,
}

impl From<&RoomSummary> for RoomKnown {
    fn from(room: &RoomSummary) -> Self {
        RoomKnown {
            name: room.name.clone(),
            invited: room.membership == Membership::Invited,
            unread: room.unread.notifications > 0 || room.unread.mentions > 0,
        }
    }
}

/// Whether a room's notification goes, now that the room reads `now`: it
/// was read (it had something unread, and has nothing now), or left.
pub(crate) fn room_settled(before: Option<&RoomKnown>, now: Option<&RoomKnown>) -> bool {
    match (before, now) {
        (_, None) => true,
        (Some(before), Some(now)) => before.unread && !now.unread,
        (None, Some(_)) => false,
    }
}

#[derive(Debug, Default)]
struct AccountKnown {
    rooms_sub: u32,
    notifications_sub: u32,
    rooms: HashMap<String, RoomKnown>,
    /// The invitations already announced, or there before the first
    /// snapshot of the rooms: not news.
    seen_invites: HashSet<String>,
    rooms_known: bool,
    recent: VecDeque<Notification>,
}

impl AccountKnown {
    fn invites(&self) -> usize {
        self.rooms.values().filter(|room| room.invited).count()
    }

    fn new_invites(&self) -> Vec<String> {
        self.rooms
            .iter()
            .filter(|(id, room)| room.invited && !self.seen_invites.contains(*id))
            .map(|(id, _)| id.clone())
            .collect()
    }
}

#[derive(Debug)]
enum Sub {
    Accounts,
    Rooms(String),
    Notifications(String),
}

#[derive(Default)]
struct Known {
    accounts: HashMap<String, AccountKnown>,
    subs: HashMap<u32, Sub>,
    next_sub: u32,
}

/// Notification IDs belong to one unique connection on one session bus.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Daemon {
    server: String,
    owner: String,
}

impl Daemon {
    async fn lookup(connection: &zbus::Connection) -> Result<Self, zbus::Error> {
        let owner = connection
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "GetNameOwner",
                &(BUS_NAME,),
            )
            .await?
            .body()
            .deserialize()?;
        Ok(Self {
            server: connection.server_guid().to_string(),
            owner,
        })
    }

    async fn call(
        &self,
        connection: &zbus::Connection,
        method: &str,
        body: &(impl serde::Serialize + zbus::DynamicType + Sync),
    ) -> Result<zbus::Message, zbus::Error> {
        connection
            .call_method(
                Some(self.owner.as_str()),
                OBJECT_PATH,
                Some(INTERFACE),
                method,
                body,
            )
            .await
    }
}

/// The connection to the notification server, with what it said it can do.
#[derive(Clone)]
struct Bus {
    daemon: Daemon,
    connection: zbus::Connection,
    markup: bool,
    listener: Arc<tauri::async_runtime::JoinHandle<()>>,
}

#[derive(Default)]
struct BusSlot {
    bus: Option<Bus>,
    /// Calls fail at once until then: the server let one run out its
    /// deadline.
    resting_until: Option<Instant>,
}

pub struct LinuxNotifications {
    enabled: AtomicBool,
    known: Mutex<Known>,
    /// Woken whenever the backend announces an event.
    announced: tokio::sync::Notify,
    live: Mutex<Live>,
    /// Held while a notification is shown, from looking up the one it
    /// replaces to recording it: requests that come together replace each
    /// other instead of each showing one. Every call has its deadline, and
    /// a stuck server is left alone at once, so none waits long.
    showing: tokio::sync::Mutex<()>,
    bus: tokio::sync::Mutex<BusSlot>,
    /// The activation token the server gave for a notification, which comes
    /// just before the click on it.
    tokens: Mutex<HashMap<u32, String>>,
    connection: Mutex<Option<dirac_host_tauri::NativeConnection>>,
    shown_file: Option<PathBuf>,
}

impl LinuxNotifications {
    pub fn new(app: &AppHandle) -> Self {
        LinuxNotifications {
            enabled: AtomicBool::new(false),
            known: Mutex::default(),
            announced: tokio::sync::Notify::new(),
            live: Mutex::default(),
            showing: tokio::sync::Mutex::default(),
            bus: tokio::sync::Mutex::default(),
            tokens: Mutex::default(),
            connection: Mutex::default(),
            shown_file: app
                .path()
                .app_cache_dir()
                .ok()
                .map(|dir| dir.join(SHOWN_FILE)),
        }
    }

    /// Starts following the backend: the accounts, their rooms and the
    /// events it announces.
    pub fn start(app: &AppHandle) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Down>();
            let sink = move |down| {
                let _ = tx.send(down);
            };
            let connection = match dirac_host_tauri::connect_native(&app, sink).await {
                Ok(connection) => connection,
                Err(error) => {
                    eprintln!("notifications cannot follow the backend: {error}");
                    return;
                }
            };
            let this = app.state::<LinuxNotifications>();
            let id = this.subscribe(Sub::Accounts);
            connection.send(Up::Sub {
                id,
                account: None,
                sign_in: None,
                stream: "accounts".to_owned(),
                params: Value::Null,
            });
            *this.connection.lock().unwrap() = Some(connection);
            // What the last run left on the screen has no one to answer a
            // click on it.
            this.close_left_over().await;
            while let Some(down) = rx.recv().await {
                this.take_in(&app, down).await;
            }
        });
    }

    fn subscribe(&self, sub: Sub) -> u32 {
        let mut known = self.known.lock().unwrap();
        known.next_sub += 1;
        let id = known.next_sub;
        known.subs.insert(id, sub);
        id
    }

    fn send(&self, up: Up) {
        if let Some(connection) = self.connection.lock().unwrap().as_ref() {
            connection.send(up);
        }
    }

    async fn take_in(&self, app: &AppHandle, down: Down) {
        let (sub, data, ops) = match down {
            Down::Snap { sub, data, .. } => (sub, Some(data), Vec::new()),
            Down::Diff { sub, ops, .. } => (sub, None, ops),
            Down::End { sub, error } => {
                eprintln!("a stream notifications follow ended: {}", error.message);
                self.known.lock().unwrap().subs.remove(&sub);
                return;
            }
            _ => return,
        };
        let what = {
            let known = self.known.lock().unwrap();
            match known.subs.get(&sub) {
                Some(Sub::Accounts) => Sub::Accounts,
                Some(Sub::Rooms(account)) => Sub::Rooms(account.clone()),
                Some(Sub::Notifications(account)) => Sub::Notifications(account.clone()),
                None => return,
            }
        };
        match what {
            Sub::Accounts => self.accounts(app, data, ops).await,
            Sub::Rooms(account) => self.rooms(app, &account, data, ops).await,
            Sub::Notifications(account) => {
                let Some(Ok(Some(notification))) =
                    data.map(serde_json::from_value::<Option<Notification>>)
                else {
                    return;
                };
                if let Some(known) = self.known.lock().unwrap().accounts.get_mut(&account) {
                    known.recent.push_back(notification);
                    while known.recent.len() > RECENT {
                        known.recent.pop_front();
                    }
                }
                self.announced.notify_waiters();
            }
        }
    }

    async fn accounts(&self, app: &AppHandle, data: Option<Value>, ops: Vec<Value>) {
        let mut ready: HashMap<String, bool> = {
            let known = self.known.lock().unwrap();
            known.accounts.keys().map(|a| (a.clone(), true)).collect()
        };
        if let Some(data) = data {
            ready.clear();
            for summary in serde_json::from_value::<Vec<AccountSummary>>(data).unwrap_or_default() {
                ready.insert(summary.account, summary.phase == AccountPhase::Ready);
            }
        }
        for op in ops {
            match serde_json::from_value::<KeyedOp<AccountSummary>>(op) {
                Ok(KeyedOp::Upsert { value }) => {
                    ready.insert(value.account, value.phase == AccountPhase::Ready);
                }
                Ok(KeyedOp::Remove { key }) => {
                    ready.insert(key, false);
                }
                Err(_) => {}
            }
        }
        for (account, is_ready) in ready {
            let followed = self.known.lock().unwrap().accounts.contains_key(&account);
            if is_ready && !followed {
                let rooms_sub = self.subscribe(Sub::Rooms(account.clone()));
                let notifications_sub = self.subscribe(Sub::Notifications(account.clone()));
                self.known.lock().unwrap().accounts.insert(
                    account.clone(),
                    AccountKnown {
                        rooms_sub,
                        notifications_sub,
                        ..AccountKnown::default()
                    },
                );
                for (id, stream) in [(rooms_sub, "rooms"), (notifications_sub, "notifications")] {
                    self.send(Up::Sub {
                        id,
                        account: Some(account.clone()),
                        sign_in: None,
                        stream: stream.to_owned(),
                        params: Value::Null,
                    });
                }
            } else if !is_ready && followed {
                // Signed out, or no longer running: its notifications go.
                let gone = self.known.lock().unwrap().accounts.remove(&account);
                if let Some(gone) = gone {
                    for id in [gone.rooms_sub, gone.notifications_sub] {
                        self.known.lock().unwrap().subs.remove(&id);
                        self.send(Up::Unsub { id });
                    }
                }
                self.close(app, |key| key.account() == account).await;
            }
        }
    }

    async fn rooms(&self, app: &AppHandle, account: &str, data: Option<Value>, ops: Vec<Value>) {
        let mut settled = Vec::new();
        let invites_gone = {
            let mut known = self.known.lock().unwrap();
            let Some(known) = known.accounts.get_mut(account) else {
                return;
            };
            let invites_before = known.invites();
            let mut changes: Vec<(String, Option<RoomKnown>)> = Vec::new();
            if let Some(data) = data {
                let rooms: HashMap<String, RoomKnown> =
                    serde_json::from_value::<Vec<RoomSummary>>(data)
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
            invites_before > 0 && known.invites() == 0
        };
        self.announced.notify_waiters();
        if !settled.is_empty() {
            self.close(app, |key| {
                matches!(key, Key::Room { account: a, room_id } if a == account && settled.contains(room_id))
            })
            .await;
        }
        if invites_gone {
            self.close(
                app,
                |key| matches!(key, Key::Invites { account: a } if a == account),
            )
            .await;
        }
    }

    /// Turns notifications on or off, as the user's setting says. Off
    /// closes what is shown.
    pub async fn set_enabled(&self, app: &AppHandle, enabled: bool) {
        self.enabled.store(enabled, Ordering::SeqCst);
        if !enabled {
            self.close(app, |_| true).await;
        }
    }

    /// Shows the notification for an event the backend announced to
    /// `account` in `room_id`.
    pub async fn show_event(
        &self,
        app: &AppHandle,
        account: &str,
        room_id: &str,
        event_id: &str,
    ) -> Result<(), String> {
        if !self.enabled.load(Ordering::SeqCst) {
            return Err("notifications are off".to_owned());
        }
        let (notification, room_name) = wait_for_announcement(&self.announced, || {
            let known = self.known.lock().unwrap();
            let known = known.accounts.get(account)?;
            let notification = known
                .recent
                .iter()
                .rev()
                .find(|n| n.event_id == event_id && n.room_id == room_id)?;
            let name = known.rooms.get(room_id).map(|room| room.name.clone());
            Some((notification.clone(), name))
        })
        .await
        .ok_or_else(|| "the backend announced no such event".to_owned())?;
        let title = room_name.unwrap_or_else(|| "Dirac".to_owned());
        self.show(
            app,
            Key::Room {
                account: account.to_owned(),
                room_id: room_id.to_owned(),
            },
            &title,
            &message_body(&notification),
        )
        .await
    }

    /// Shows how many invitations `account` has, when it has any.
    pub async fn show_invites(&self, app: &AppHandle, account: &str) -> Result<(), String> {
        if !self.enabled.load(Ordering::SeqCst) {
            return Err("notifications are off".to_owned());
        }
        let new = wait_for_announcement(&self.announced, || {
            let known = self.known.lock().unwrap();
            let new = known.accounts.get(account)?.new_invites();
            (!new.is_empty()).then_some(new)
        })
        .await
        .ok_or_else(|| "the account has no new invitations".to_owned())?;
        self.show(
            app,
            Key::Invites {
                account: account.to_owned(),
            },
            "Invitation",
            &invites_body(new.len()),
        )
        .await?;
        if let Some(known) = self.known.lock().unwrap().accounts.get_mut(account) {
            known.seen_invites.extend(new);
        }
        Ok(())
    }

    /// The connection to the server, opened on first use and again after a
    /// failure.
    async fn bus(&self, app: &AppHandle) -> Result<Bus, String> {
        let mut slot = self.bus.lock().await;
        if let Some(until) = slot.resting_until {
            if Instant::now() < until {
                return Err("the notification server does not answer".to_owned());
            }
            slot.resting_until = None;
        }
        let opened = tokio::time::timeout(DEADLINE, async {
            let connection = match &slot.bus {
                Some(bus) => bus.connection.clone(),
                None => zbus::Connection::session().await?,
            };
            let daemon = Daemon::lookup(&connection).await?;
            if let Some(bus) = slot.bus.as_ref().filter(|bus| bus.daemon == daemon) {
                return Ok(bus.clone());
            }
            let capabilities: Vec<String> = daemon
                .call(&connection, "GetCapabilities", &())
                .await?
                .body()
                .deserialize()?;
            let rule = zbus::MatchRule::builder()
                .msg_type(zbus::message::Type::Signal)
                .sender(daemon.owner.as_str())
                .path(OBJECT_PATH)
                .interface(INTERFACE)
                .build()?;
            let signals = zbus::MessageStream::for_match_rule(rule, &connection, None).await?;
            let listener = tauri::async_runtime::spawn(listen(app.clone(), signals));
            Ok::<_, zbus::Error>(Bus {
                daemon,
                connection,
                markup: capabilities.iter().any(|c| c == "body-markup"),
                listener: Arc::new(listener),
            })
        })
        .await;
        match opened {
            Ok(Ok(bus)) => {
                if self.live.lock().unwrap().use_daemon(&bus.daemon) {
                    self.tokens.lock().unwrap().clear();
                    self.remember_shown();
                    if let Some(previous) = &slot.bus {
                        previous.listener.abort();
                    }
                }
                slot.bus = Some(bus.clone());
                Ok(bus)
            }
            Ok(Err(error)) => {
                if matches!(error, zbus::Error::MethodError(..) | zbus::Error::FDO(_)) {
                    return Err(format!("no notification server: {error}"));
                }
                if let Some(bus) = slot.bus.take() {
                    bus.listener.abort();
                }
                Err(format!("no notification server: {error}"))
            }

            Err(_) => {
                slot.resting_until = Some(Instant::now() + COOL_DOWN);
                Err("the notification server does not answer".to_owned())
            }
        }
    }

    /// Reopen the bus after a transport failure. A stalled daemon gets a
    /// cooldown, while the bus continues to receive actions on older items.
    async fn failed(&self, stuck: bool) {
        let mut slot = self.bus.lock().await;
        if stuck {
            slot.resting_until = Some(Instant::now() + COOL_DOWN);
        } else if let Some(bus) = slot.bus.take() {
            bus.listener.abort();
        }
    }

    async fn call(
        &self,
        bus: &Bus,
        method: &str,
        body: &(impl serde::Serialize + zbus::DynamicType + Sync),
    ) -> Result<zbus::Message, String> {
        if self
            .bus
            .lock()
            .await
            .resting_until
            .is_some_and(|until| Instant::now() < until)
        {
            return Err("the notification server does not answer".to_owned());
        }
        match tokio::time::timeout(DEADLINE, bus.daemon.call(&bus.connection, method, body)).await {
            Ok(Ok(reply)) => Ok(reply),
            Ok(Err(error)) => {
                // A server can refuse to replace one notification while
                // still sending actions for the previous one.
                if !matches!(error, zbus::Error::MethodError(..) | zbus::Error::FDO(_)) {
                    self.failed(false).await;
                }
                Err(error.to_string())
            }
            Err(_) => {
                self.failed(true).await;
                Err("the notification server does not answer".to_owned())
            }
        }
    }

    async fn show(&self, app: &AppHandle, key: Key, title: &str, body: &str) -> Result<(), String> {
        let _turn = self.showing.lock().await;
        if !self.enabled.load(Ordering::SeqCst) {
            return Err("notifications are off".to_owned());
        }
        if !self
            .known
            .lock()
            .unwrap()
            .accounts
            .contains_key(key.account())
        {
            return Err("the account is signed out".to_owned());
        }
        let bus = self.bus(app).await?;
        let replaces = self.live.lock().unwrap().replaces(&key).unwrap_or(0);
        let mut hints: HashMap<&str, zbus::Variant> = HashMap::new();
        // The page plays Dirac's own sound when the user wants one.
        hints.insert("suppress-sound", zbus::Variant::Bool(true));
        let actions = ["default", "Open"];
        let reply = self
            .call(
                &bus,
                "Notify",
                &(
                    app.package_info().name.as_str(),
                    replaces,
                    app.package_info().crate_name,
                    title,
                    body_text(body, bus.markup).as_str(),
                    &actions[..],
                    hints,
                    -1i32,
                ),
            )
            .await?;
        let id: u32 = reply.body().deserialize().map_err(|e| e.to_string())?;
        // Only now that the server took it does the new notification take the
        // place of the one it replaces.
        let over = self.live.lock().unwrap().shown(id, key);
        for id in over {
            let _ = self.call(&bus, "CloseNotification", &(id,)).await;
        }
        self.remember_shown();
        Ok(())
    }

    /// Closes the notifications `matches` picks.
    async fn close(&self, app: &AppHandle, matches: impl Fn(&Key) -> bool) {
        let _turn = self.showing.lock().await;
        let (daemon, ids) = {
            let mut live = self.live.lock().unwrap();
            (live.daemon.clone(), live.take(matches))
        };
        if ids.is_empty() {
            return;
        }
        let bus = self.bus(app).await.ok();
        if let Some(bus) = bus.filter(|bus| daemon.as_ref() == Some(&bus.daemon)) {
            for id in ids {
                let _ = self.call(&bus, "CloseNotification", &(id,)).await;
            }
        }
        self.remember_shown();
    }

    /// Writes down what is shown, with the server it is shown by, for the
    /// next run to close.
    fn remember_shown(&self) {
        let Some(file) = &self.shown_file else {
            return;
        };
        let (daemon, ids) = {
            let live = self.live.lock().unwrap();
            (live.daemon.clone(), live.ids())
        };
        let Some(daemon) = daemon else {
            return;
        };
        if let Some(dir) = file.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(
            file,
            serde_json::json!({ "daemon": daemon, "ids": ids }).to_string(),
        );
    }

    async fn close_left_over(&self) {
        let Some(file) = &self.shown_file else {
            return;
        };
        let Ok(text) = std::fs::read_to_string(file) else {
            return;
        };
        let _ = std::fs::remove_file(file);
        #[derive(Deserialize)]
        struct Left {
            daemon: Daemon,
            ids: Vec<u32>,
        }
        let Ok(left) = serde_json::from_str::<Left>(&text) else {
            return;
        };
        let opened = tokio::time::timeout(DEADLINE, async {
            let connection = zbus::Connection::session().await?;
            let daemon = Daemon::lookup(&connection).await?;
            Ok::<_, zbus::Error>((connection, daemon))
        })
        .await;
        let Ok(Ok((connection, daemon))) = opened else {
            return;
        };
        if daemon != left.daemon {
            return;
        }
        for id in left.ids {
            let _ = tokio::time::timeout(
                DEADLINE,
                daemon.call(&connection, "CloseNotification", &(id,)),
            )
            .await;
        }
    }
}

/// The page and the native notification handler receive separate streams.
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

/// Follows the server's signals for every notification: clicks, the
/// activation tokens that come with them, and closes.
async fn listen(app: AppHandle, mut signals: zbus::MessageStream) {
    while let Some(Ok(message)) = signals.next().await {
        let header = message.header();
        let Some(member) = header.member() else {
            continue;
        };
        let this = app.state::<LinuxNotifications>();
        // An immediate click can arrive before Notify's reply was applied.
        let _turn = this.showing.lock().await;
        match member.as_str() {
            "ActivationToken" => {
                if let Ok((id, token)) = message.body().deserialize::<(u32, String)>() {
                    let mut tokens = this.tokens.lock().unwrap();
                    if this.live.lock().unwrap().key(id).is_some() {
                        tokens.insert(id, token);
                    }
                }
            }
            "ActionInvoked" => {
                let Ok((id, action)) = message.body().deserialize::<(u32, String)>() else {
                    continue;
                };
                if action != "default" {
                    continue;
                }
                let Some(key) = this.live.lock().unwrap().key(id).cloned() else {
                    continue;
                };
                let token = this.tokens.lock().unwrap().remove(&id);
                bring_forward(&app, token);
                if let Err(error) = app.emit_to("main", CLICKED_EVENT, Clicked::from(&key)) {
                    eprintln!("failed to tell the page about a notification click: {error}");
                }
            }
            "NotificationClosed" => {
                if let Ok((id, _reason)) = message.body().deserialize::<(u32, u32)>() {
                    this.tokens.lock().unwrap().remove(&id);
                    if this.live.lock().unwrap().closed(id).is_some() {
                        this.remember_shown();
                    }
                }
            }
            _ => {}
        }
    }
}

/// Brings the window forward for a click. Under Wayland the compositor
/// lets a window take the focus only with the activation token the
/// notification server hands over with the click; without one it may only
/// mark the window as wanting attention.
fn bring_forward(app: &AppHandle, token: Option<String>) {
    if let (Some(token), Some(window)) = (token, app.get_webview_window("main")) {
        let _ = window.with_webview(move |webview| {
            use gtk::prelude::{Cast, GtkWindowExt, WidgetExt};
            if let Some(top) = webview.inner().toplevel() {
                if let Ok(window) = top.downcast::<gtk::Window>() {
                    window.set_startup_id(&token);
                }
            }
        });
    }
    if let Err(error) = crate::desktop::surface_main_window(app) {
        eprintln!("failed to show the main window for a notification: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn room(account: &str, room: &str) -> Key {
        Key::Room {
            account: account.to_owned(),
            room_id: room.to_owned(),
        }
    }

    #[test]
    fn a_room_has_one_notification_and_only_a_few_are_shown() {
        let mut live = Live::default();
        assert_eq!(live.shown(1, room("a", "!r")), Vec::<u32>::new());
        // A newer one for the room replaces it.
        assert_eq!(live.replaces(&room("a", "!r")), Some(1));
        assert!(live.shown(2, room("a", "!r")).is_empty());
        assert_eq!(live.ids(), vec![2]);
        // The same number for the same room, as servers answer a
        // replacement: still one.
        assert!(live.shown(2, room("a", "!r")).is_empty());
        assert_eq!(live.ids(), vec![2]);
        for n in 0..MAX_LIVE as u32 {
            live.shown(100 + n, room("a", &format!("!{n}")));
        }
        assert_eq!(live.ids().len(), MAX_LIVE);
        assert!(!live.ids().contains(&2));
        // A burst never holds more than the bound.
        for n in 0..1000u32 {
            let over = live.shown(1000 + n, room("b", &format!("!{n}")));
            assert!(over.len() <= 1);
            assert!(live.ids().len() <= MAX_LIVE);
        }
    }

    #[test]
    fn a_closed_or_taken_notification_is_forgotten() {
        let mut live = Live::default();
        live.shown(1, room("a", "!r"));
        live.shown(2, room("b", "!r"));
        live.shown(
            3,
            Key::Invites {
                account: "a".to_owned(),
            },
        );
        assert_eq!(live.closed(2), Some(room("b", "!r")));
        assert_eq!(live.closed(2), None);
        assert_eq!(live.take(|key| key.account() == "a"), vec![1, 3]);
        assert!(live.ids().is_empty());
    }

    #[test]
    fn a_failed_replacement_keeps_the_notification_it_would_have_replaced() {
        let mut live = Live::default();
        live.shown(7, room("a", "!r"));
        // `show` records a replacement only once the server took it; until
        // then a click on the old one still finds what it opens.
        assert_eq!(live.replaces(&room("a", "!r")), Some(7));
        assert_eq!(live.key(7), Some(&room("a", "!r")));
    }

    #[test]
    fn ids_are_never_reused_across_daemons_on_the_same_bus() {
        let first = Daemon {
            server: "bus".into(),
            owner: ":1.1".into(),
        };
        let second = Daemon {
            owner: ":1.2".into(),
            ..first.clone()
        };
        let mut live = Live::default();
        let key = room("a", "!r");
        assert!(live.use_daemon(&first));
        live.shown(7, key.clone());
        assert!(!live.use_daemon(&first));
        assert_eq!(live.replaces(&key), Some(7));
        assert!(live.use_daemon(&second));
        assert_eq!(live.replaces(&key), None);
        assert!(live.ids().is_empty());
    }

    #[test]
    fn an_invite_request_can_arrive_before_the_native_rooms_update() {
        tauri::async_runtime::block_on(async {
            let announced = tokio::sync::Notify::new();
            let known = Mutex::new(AccountKnown::default());
            let lookup = || {
                let new = known.lock().unwrap().new_invites();
                (!new.is_empty()).then_some(new)
            };
            let waiting = wait_for_announcement(&announced, lookup);
            tokio::pin!(waiting);
            assert!(futures_util::poll!(&mut waiting).is_pending());
            known.lock().unwrap().rooms.insert(
                "!invite".into(),
                RoomKnown {
                    invited: true,
                    ..RoomKnown::default()
                },
            );
            announced.notify_waiters();
            assert_eq!(waiting.await, Some(vec!["!invite".to_owned()]));
        });
    }

    #[test]
    fn the_body_is_escaped_only_for_servers_that_read_markup() {
        assert_eq!(body_text("Tom & <Jerry>", true), "Tom &amp; &lt;Jerry&gt;");
        assert_eq!(body_text("Tom & <Jerry>", false), "Tom & <Jerry>");
    }

    #[test]
    fn a_room_is_settled_when_read_or_left() {
        let unread = RoomKnown {
            name: "Talk".into(),
            invited: false,
            unread: true,
        };
        let read = RoomKnown {
            unread: false,
            ..unread.clone()
        };
        assert!(room_settled(Some(&unread), Some(&read)));
        assert!(room_settled(Some(&unread), None));
        assert!(!room_settled(Some(&unread), Some(&unread)));
        // A count that only caught up late is not a read.
        assert!(!room_settled(Some(&read), Some(&read)));
        assert!(!room_settled(None, Some(&read)));
    }
}
