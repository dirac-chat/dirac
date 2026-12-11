//! The desktop app's own system notifications on Linux, where WebKitGTK
//! shows none of the page's: the D-Bus output of the backend's notifier
//! (`dirac_host_tauri::notifier`).
//!
//! The page asks for a notification by what it is about: an event the
//! backend announced to the account, or the account's invitations. The
//! notifier decides: it shows nothing while notifications are off, nothing
//! for an event the backend did not announce, and closes what was read,
//! left or signed out. This side writes the text from what the backend says:
//! the room's name, and "New inbox notification from" the sender, never
//! anything from the message. The picture comes from the page, which has
//! the avatars. Every notification goes over one connection to
//! the session bus, each call with a deadline, off the UI thread. A room has
//! one notification at most, which a newer one replaces, and only `MAX_LIVE`
//! are shown at once. One listener follows the clicks and closes for all of
//! them. A click brings the window forward and has the page open the
//! account's notifications or invitations.

use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use dirac_host_tauri::{
    notifier::{BoxFuture, Close, Key, Notifier, Output, Settings, Shown, Trigger},
    protocol::notifications::Notification,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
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

/// What the page is told about a click.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Clicked {
    account: String,
    /// `notifications`, `invites` or `verification`.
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
            Key::SignIn { account } => Clicked {
                account: account.clone(),
                opens: "verification",
                room_id: None,
            },
        }
    }
}

/// The notifications shown now, oldest first, and those that are to go but
/// whose close the server has not taken yet.
#[derive(Debug, Default)]
pub(crate) struct Live {
    daemon: Option<Daemon>,
    shown: VecDeque<(u32, Key)>,
    closing: Vec<u32>,
}

impl Live {
    fn use_daemon(&mut self, daemon: &Daemon) -> bool {
        if self.daemon.as_ref() == Some(daemon) {
            return false;
        }
        // Another server: what the last one showed went with it.
        self.shown.clear();
        self.closing.clear();
        self.daemon = Some(daemon.clone());
        true
    }

    /// The notification a new one for `key` replaces.
    pub(crate) fn replaces(&self, key: &Key) -> Option<u32> {
        self.shown.iter().find(|(_, k)| k == key).map(|(id, _)| *id)
    }

    /// Records that `id` now shows `key`; what goes to stay within
    /// `MAX_LIVE` is to be closed.
    pub(crate) fn shown(&mut self, id: u32, key: Key) {
        self.shown.retain(|(i, k)| *i != id && *k != key);
        self.closing.retain(|i| *i != id);
        self.shown.push_back((id, key));
        while self.shown.len() > MAX_LIVE {
            if let Some((id, _)) = self.shown.pop_front() {
                self.closing.push(id);
            }
        }
    }

    /// Forgets `id`, which the server closed; says what it showed.
    pub(crate) fn closed(&mut self, id: u32) -> Option<Key> {
        self.closing.retain(|i| *i != id);
        let at = self.shown.iter().position(|(i, _)| *i == id)?;
        self.shown.remove(at).map(|(_, key)| key)
    }

    pub(crate) fn key(&self, id: u32) -> Option<&Key> {
        self.shown.iter().find(|(i, _)| *i == id).map(|(_, k)| k)
    }

    /// Takes every notification `matches` picks to be closed.
    pub(crate) fn take(&mut self, matches: impl Fn(&Key) -> bool) {
        let (taken, kept): (VecDeque<_>, VecDeque<_>) =
            self.shown.drain(..).partition(|(_, k)| matches(k));
        self.shown = kept;
        self.closing.extend(taken.into_iter().map(|(id, _)| id));
    }

    /// What earlier run left on this server, to be closed.
    pub(crate) fn left_over(&mut self, ids: impl IntoIterator<Item = u32>) {
        for id in ids {
            if !self.closing.contains(&id) && self.key(id).is_none() {
                self.closing.push(id);
            }
        }
    }

    /// The notifications to be closed: those whose close was not taken yet,
    /// too.
    pub(crate) fn pending(&self) -> Vec<u32> {
        self.closing.clone()
    }

    /// The server took the close of `id`.
    pub(crate) fn acknowledged(&mut self, id: u32) {
        self.closing.retain(|i| *i != id);
    }

    /// Everything the next run may have to close.
    fn ids(&self) -> Vec<u32> {
        self.shown
            .iter()
            .map(|(id, _)| *id)
            .chain(self.closing.iter().copied())
            .collect()
    }
}

/// The IDs an earlier run left on screen, from its record, when it was
/// written for `daemon`: a record of another server is another session's.
fn left_over_for(daemon: &Daemon, record: &str) -> Option<Vec<u32>> {
    #[derive(Deserialize)]
    struct Left {
        daemon: Daemon,
        ids: Vec<u32>,
    }
    let left = serde_json::from_str::<Left>(record).ok()?;
    (left.daemon == *daemon).then_some(left.ids)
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

/// A notification's picture: its pixels row by row, four bytes each.
#[derive(Clone, Debug, PartialEq)]
pub struct Picture {
    width: i32,
    height: i32,
    rgba: Vec<u8>,
}

impl Picture {
    /// The longest side taken; a server shows it far smaller.
    const MAX_SIDE: u32 = 256;

    /// As the `image-data` hint has it: width, height, bytes a row, whether
    /// it has an alpha channel, bits a channel, channels, pixels.
    fn hint(self) -> zbus::Variant<'static> {
        zbus::Variant::from((
            self.width,
            self.height,
            self.width * 4,
            true,
            8i32,
            4i32,
            self.rgba,
        ))
    }
}

impl TryFrom<crate::desktop::NotificationPicture> for Picture {
    type Error = String;

    fn try_from(sent: crate::desktop::NotificationPicture) -> Result<Self, String> {
        let side = 1..=Self::MAX_SIDE;
        if !side.contains(&sent.width) || !side.contains(&sent.height) {
            return Err("the notification's picture has the wrong size".to_owned());
        }
        let bytes = sent.width as usize * 4 * sent.height as usize;
        let rgba = STANDARD
            .decode(sent.rgba)
            .ok()
            .filter(|rgba| rgba.len() == bytes)
            .ok_or("the notification's picture is cut short")?;
        Ok(Picture {
            width: sent.width as i32,
            height: sent.height as i32,
            rgba,
        })
    }
}

/// What a room's notification says, for showing it again with a picture
/// that came late.
#[derive(Clone)]
struct Said {
    id: u32,
    event_id: String,
    title: String,
    body: String,
}

/// Keeps a picture laid by for an event until its notification was shown,
/// or was refused.
pub struct LaidBy {
    output: Arc<LinuxNotifications>,
    event_id: String,
}

impl Drop for LaidBy {
    fn drop(&mut self) {
        self.output.pictures.lock().unwrap().remove(&self.event_id);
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
    app: AppHandle,
    live: Mutex<Live>,
    /// The pictures the page gave for the events it has shown now.
    pictures: Mutex<HashMap<String, Picture>>,
    /// What the rooms' notifications say, by room.
    said: Mutex<HashMap<Key, Said>>,
    /// Held while a notification is shown, from looking up the one it
    /// replaces to recording it: requests that come together replace each
    /// other instead of each showing one. Every call has its deadline, and
    /// a stuck server is left alone at once, so none waits long.
    showing: tokio::sync::Mutex<()>,
    bus: tokio::sync::Mutex<BusSlot>,
    /// The activation token the server gave for a notification, which comes
    /// just before the click on it.
    tokens: Mutex<HashMap<u32, String>>,
    shown_file: Option<PathBuf>,
    /// What the last run left was dealt with: once per run.
    left_over_done: std::sync::atomic::AtomicBool,
}

/// Starts the app's notifications: the D-Bus output, and the backend's
/// notifier, which the page's commands reach as `Arc<Notifier>`. Linux keeps
/// no record of which events were shown: the page dedupes them, as it does
/// in a browser.
pub fn start(app: &AppHandle) {
    let output = Arc::new(LinuxNotifications {
        app: app.clone(),
        live: Mutex::default(),
        pictures: Mutex::default(),
        said: Mutex::default(),
        showing: tokio::sync::Mutex::default(),
        bus: tokio::sync::Mutex::default(),
        tokens: Mutex::default(),
        shown_file: app
            .path()
            .app_cache_dir()
            .ok()
            .map(|dir| dir.join(SHOWN_FILE)),
        left_over_done: Default::default(),
    });
    app.manage(output.clone());
    let notifier = Notifier::new(output, Trigger::Page, None);
    app.manage(notifier.clone());
    let app = app.clone();
    notifier.start(Box::new(move |sink| {
        let app = app.clone();
        Box::pin(
            async move { dirac_host_tauri::connect_native(&app, move |down| sink(down)).await },
        )
    }));
}

impl Output for LinuxNotifications {
    fn show<'a>(&'a self, shown: &'a Shown, _: Settings) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let event = match shown {
                Shown::Message { notification, .. } => Some(notification.event_id.as_str()),
                _ => None,
            };
            let (key, title, body) = match shown {
                Shown::Message {
                    room_name,
                    notification,
                    ..
                } => (
                    shown.key(),
                    room_name.clone().unwrap_or_else(|| "Dirac".to_owned()),
                    message_body(notification),
                ),
                Shown::Invites { new, .. } => (
                    shown.key(),
                    "Invitation".to_owned(),
                    invites_body(new.len()),
                ),
                Shown::SignIn { request, .. } => {
                    (shown.key(), request.title().to_owned(), request.text())
                }
                Shown::Test => return Err("the page tests notifications here".to_owned()),
            };
            let key = key.ok_or_else(|| "nothing to show".to_owned())?;
            let _turn = self.showing.lock().await;
            let picture = event.and_then(|event| self.pictures.lock().unwrap().get(event).cloned());
            let id = self
                .show_notification(key.clone(), &title, &body, picture)
                .await?;
            let mut said = self.said.lock().unwrap();
            // Only of those still shown.
            let live = self.live.lock().unwrap();
            said.retain(|_, said| live.key(said.id).is_some());
            match event {
                Some(event) => {
                    let event_id = event.to_owned();
                    said.insert(
                        key,
                        Said {
                            id,
                            event_id,
                            title,
                            body,
                        },
                    );
                }
                None => {
                    said.remove(&key);
                }
            }
            Ok(())
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            self.close_matching(move |key| close.matches(key)).await;
            Ok(())
        })
    }

    // Only once this process holds the backend, which one app at a time
    // does: an app started in another session, which cannot, leaves the
    // first one's record alone.
    fn connected(&self) -> BoxFuture<'_, ()> {
        Box::pin(self.close_left_over())
    }
}

impl LinuxNotifications {
    /// The connection to the server, opened on first use and again after a
    /// failure.
    async fn bus(&self) -> Result<Bus, String> {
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
            let listener = tauri::async_runtime::spawn(listen(self.app.clone(), signals));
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

    /// Lays `picture` by for the notification of `event_id`, until what
    /// this returns is dropped.
    pub fn lay_by(self: &Arc<Self>, event_id: &str, picture: Option<Picture>) -> Option<LaidBy> {
        let event_id = event_id.to_owned();
        self.pictures
            .lock()
            .unwrap()
            .insert(event_id.clone(), picture?);
        Some(LaidBy {
            output: self.clone(),
            event_id,
        })
    }

    /// Puts `picture` into the notification of `key` while that still shows
    /// `event_id`: a newer message's, or one closed, is left as it is.
    pub async fn set_picture(
        &self,
        key: Key,
        event_id: &str,
        picture: Picture,
    ) -> Result<(), String> {
        let _turn = self.showing.lock().await;
        let said = self.said.lock().unwrap().get(&key).cloned();
        let Some(said) = said.filter(|said| said.event_id == event_id) else {
            return Ok(());
        };
        if self.live.lock().unwrap().key(said.id) != Some(&key) {
            return Ok(());
        }
        let id = self
            .show_notification(key.clone(), &said.title, &said.body, Some(picture))
            .await?;
        self.said.lock().unwrap().insert(key, Said { id, ..said });
        Ok(())
    }

    /// Shows a notification in the place of the last one for `key`; the
    /// caller holds `showing`. The server's number for it.
    async fn show_notification(
        &self,
        key: Key,
        title: &str,
        body: &str,
        picture: Option<Picture>,
    ) -> Result<u32, String> {
        let app = &self.app;
        let bus = self.bus().await?;
        let replaces = self.live.lock().unwrap().replaces(&key).unwrap_or(0);
        let mut hints: HashMap<&str, zbus::Variant> = HashMap::new();
        // The page plays Dirac's own sound when the user wants one.
        hints.insert("suppress-sound", zbus::Variant::Bool(true));
        if let Some(picture) = picture {
            hints.insert("image-data", picture.hint());
        }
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
        self.live.lock().unwrap().shown(id, key);
        // On record before anything else is waited for.
        self.remember_shown();
        self.close_pending(&bus).await;
        Ok(id)
    }

    /// Closes what is to go; what the server does not take stays to go,
    /// also for the next run.
    async fn close_pending(&self, bus: &Bus) {
        let pending = self.live.lock().unwrap().pending();
        if pending.is_empty() {
            return;
        }
        for id in pending {
            if self.call(bus, "CloseNotification", &(id,)).await.is_ok() {
                self.live.lock().unwrap().acknowledged(id);
            }
        }
        self.remember_shown();
    }

    /// Closes the notifications `matches` picks, and those an earlier close
    /// did not get through.
    async fn close_matching(&self, matches: impl Fn(&Key) -> bool) {
        let _turn = self.showing.lock().await;
        let (daemon, pending) = {
            let mut live = self.live.lock().unwrap();
            live.take(matches);
            (live.daemon.clone(), live.pending())
        };
        if pending.is_empty() {
            return;
        }
        self.remember_shown();
        let bus = self.bus().await.ok();
        if let Some(bus) = bus.filter(|bus| daemon.as_ref() == Some(&bus.daemon)) {
            self.close_pending(&bus).await;
        }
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
        let record = serde_json::json!({ "daemon": daemon, "ids": ids }).to_string();
        if let Err(error) =
            dirac_host_tauri::notifier::ledger::write_private(file, record.as_bytes())
        {
            eprintln!("notifications on screen were not written down: {error}");
        }
    }

    /// Closes what the last run left on screen, which has no one to answer
    /// a click on it. A close the server does not take stays on record.
    async fn close_left_over(&self) {
        if self
            .left_over_done
            .swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let Some(file) = &self.shown_file else {
            return;
        };
        let Ok(record) = std::fs::read_to_string(file) else {
            return;
        };
        let _turn = self.showing.lock().await;
        let Ok(bus) = self.bus().await else {
            return;
        };
        let Some(ids) = left_over_for(&bus.daemon, &record) else {
            return;
        };
        self.live.lock().unwrap().left_over(ids);
        self.remember_shown();
        self.close_pending(&bus).await;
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
        let this = app.state::<Arc<LinuxNotifications>>();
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
    fn a_picture_is_taken_whole_and_of_a_sensible_size_only() {
        let sent = |width, height, bytes: usize| crate::desktop::NotificationPicture {
            width,
            height,
            rgba: STANDARD.encode(vec![7; bytes]),
        };
        let picture = Picture::try_from(sent(2, 3, 24)).unwrap();
        assert_eq!((picture.width, picture.height), (2, 3));
        let hint = picture.hint();
        assert_eq!(hint.value_signature().to_string(), "(iiibiiay)");
        assert!(Picture::try_from(sent(2, 3, 23)).is_err());
        assert!(Picture::try_from(sent(0, 3, 0)).is_err());
        assert!(Picture::try_from(sent(4096, 4096, 4)).is_err());
        assert!(Picture::try_from(sent(u32::MAX, u32::MAX, 4)).is_err());
    }

    #[test]
    fn a_room_has_one_notification_and_only_a_few_are_shown() {
        let mut live = Live::default();
        live.shown(1, room("a", "!r"));
        assert!(live.pending().is_empty());
        // A newer one for the room replaces it.
        assert_eq!(live.replaces(&room("a", "!r")), Some(1));
        live.shown(2, room("a", "!r"));
        assert_eq!(live.ids(), vec![2]);
        // The same number for the same room, as servers answer a
        // replacement: still one.
        live.shown(2, room("a", "!r"));
        assert_eq!(live.ids(), vec![2]);
        for n in 0..MAX_LIVE as u32 {
            live.shown(100 + n, room("a", &format!("!{n}")));
        }
        assert_eq!(live.shown.len(), MAX_LIVE);
        assert_eq!(live.pending(), vec![2]);
        live.acknowledged(2);
        // A burst never shows more than the bound.
        for n in 0..1000u32 {
            live.shown(1000 + n, room("b", &format!("!{n}")));
            assert!(live.shown.len() <= MAX_LIVE);
            for id in live.pending() {
                live.acknowledged(id);
            }
        }
    }

    #[test]
    fn a_closed_or_taken_notification_is_forgotten_once_the_server_took_it() {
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
        live.take(|key| key.account() == "a");
        assert_eq!(live.key(1), None);
        assert_eq!(live.pending(), vec![1, 3]);
        // A close the server did not take stays to be closed, also on record
        // for the next run.
        live.acknowledged(1);
        assert_eq!(live.pending(), vec![3]);
        assert_eq!(live.ids(), vec![3]);
        // The server says it closed it.
        assert_eq!(live.closed(3), None);
        assert!(live.ids().is_empty());
    }

    #[test]
    fn what_an_earlier_run_left_is_closed_only_on_its_own_server() {
        let daemon = Daemon {
            server: "bus".into(),
            owner: ":1.1".into(),
        };
        let record = r#"{"daemon":{"server":"bus","owner":":1.1"},"ids":[4,5]}"#;
        assert_eq!(left_over_for(&daemon, record), Some(vec![4, 5]));
        let other = Daemon {
            server: "another-session".into(),
            ..daemon.clone()
        };
        assert_eq!(left_over_for(&other, record), None);
        assert_eq!(left_over_for(&daemon, "{"), None);
        let mut live = Live::default();
        live.use_daemon(&daemon);
        live.shown(5, room("a", "!r"));
        live.left_over([4, 5]);
        // One of this run's is not closed as left over.
        assert_eq!(live.pending(), vec![4]);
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
        live.left_over([3]);
        assert!(!live.use_daemon(&first));
        assert_eq!(live.replaces(&key), Some(7));
        assert!(live.use_daemon(&second));
        assert_eq!(live.replaces(&key), None);
        assert!(live.ids().is_empty());
    }

    #[test]
    fn the_body_is_escaped_only_for_servers_that_read_markup() {
        assert_eq!(body_text("Tom & <Jerry>", true), "Tom &amp; &lt;Jerry&gt;");
        assert_eq!(body_text("Tom & <Jerry>", false), "Tom & <Jerry>");
    }
}
