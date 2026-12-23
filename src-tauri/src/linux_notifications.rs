//! The desktop app's own system notifications on Linux, where WebKitGTK
//! shows none of the page's: the D-Bus output of the backend's notifier
//! (`dirac_host_tauri::notifier`).
//!
//! The page asks for a notification by what it is about: an event the
//! backend announced to the account, or the account's invitations. The
//! notifier decides: it shows nothing while notifications are off, nothing
//! for an event the backend did not announce, and closes what was read,
//! left, deleted or signed out. This side writes the text from what the
//! backend says: the room's name, the sender, and what the message says,
//! unless the user turned that off. The picture comes from the page, which
//! has the avatars. Every notification goes over one connection to
//! the session bus, each call with a deadline, off the UI thread. A room has
//! one notification at most, which a newer one replaces, and only `MAX_LIVE`
//! are shown at once. One listener follows the clicks and closes for all of
//! them. A click brings the window forward and has the page open the room,
//! or the account's invitations.

use std::{
    collections::{HashMap, VecDeque},
    path::PathBuf,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use dirac_host_tauri::notifier::{
    BoxFuture, Close, Key, Notifier, Output, Settings, Shown, Trigger,
};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::shell_notifications::{Clicked, LaidBy, Picture, Pictures, Said, CLICKED_EVENT};

const BUS_NAME: &str = "org.freedesktop.Notifications";
const OBJECT_PATH: &str = "/org/freedesktop/Notifications";
const INTERFACE: &str = "org.freedesktop.Notifications";
const SHOWN_FILE: &str = "linux-notifications.json";

/// How long one call to the notification server may take. A server that
/// takes the call and never answers holds nothing up for longer.
const DEADLINE: Duration = Duration::from_secs(5);
/// How long a server that let a call run out its deadline is left alone.
const COOL_DOWN: Duration = Duration::from_secs(30);
/// How long the app's end waits for its notifications to be closed.
const LAST_CLOSES: Duration = Duration::from_secs(1);
/// How many notifications are shown at once at most; past it the oldest
/// is closed.
pub(crate) const MAX_LIVE: usize = 10;

/// `picture` as the `image-data` hint has it: width, height, bytes a row,
/// whether it has an alpha channel, bits a channel, channels, pixels.
fn hint(picture: &Picture) -> zbus::Variant<'static> {
    zbus::Variant::from((
        picture.width,
        picture.height,
        picture.width * 4,
        true,
        8i32,
        4i32,
        picture.rgba.clone(),
    ))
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

/// The name of the app's icon among the system's, as the packages install it:
/// by the program's name, whose case counts.
fn icon(config: &tauri::Config) -> &str {
    config
        .main_binary_name
        .as_deref()
        .unwrap_or(env!("CARGO_PKG_NAME"))
}

/// The hint that says whose a notification is: the app's desktop entry, by
/// which a desktop finds the app's name, icon and notification settings.
fn whose(app: &AppHandle) -> (&'static str, zbus::Variant<'static>) {
    let entry = app.package_info().name.clone();
    ("desktop-entry", zbus::Variant::from(entry))
}

/// Notification IDs belong to one unique connection on one session bus.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
struct Daemon {
    server: String,
    owner: String,
}

impl Daemon {
    /// The server that runs now. Where none does, the bus is asked to start
    /// the one that is installed, as a call to its name would: smaller
    /// desktops (dunst, mako, Xfce's) run theirs only from the first
    /// notification on.
    async fn lookup(connection: &zbus::Connection) -> Result<Self, zbus::Error> {
        let owner = match Self::owner(connection).await {
            Err(zbus::Error::MethodError(..) | zbus::Error::FDO(_)) => {
                Self::ask_bus(connection, "StartServiceByName", &(BUS_NAME, 0u32)).await?;
                Self::owner(connection).await?
            }
            owner => owner?,
        };
        Ok(Self {
            server: connection.server_guid().to_string(),
            owner,
        })
    }

    async fn owner(connection: &zbus::Connection) -> Result<String, zbus::Error> {
        Self::ask_bus(connection, "GetNameOwner", &(BUS_NAME,))
            .await?
            .body()
            .deserialize()
    }

    async fn ask_bus(
        connection: &zbus::Connection,
        method: &str,
        body: &(impl serde::Serialize + zbus::DynamicType + Sync),
    ) -> Result<zbus::Message, zbus::Error> {
        connection
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                method,
                body,
            )
            .await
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
    app: AppHandle,
    live: Mutex<Live>,
    /// The pictures the page gave for the events it has shown now.
    pictures: Arc<Pictures>,
    /// What the rooms' notifications say, by room.
    said: Mutex<HashMap<Key, (u32, Said)>>,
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
        pictures: Arc::default(),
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

/// Takes away every notification as the app ends: no one answers a click on
/// one any more, and a call's would stay until the next start. What the
/// server does not take in time, the next start closes.
pub fn clear(app: &AppHandle) {
    let Some(output) = app.try_state::<Arc<LinuxNotifications>>() else {
        return;
    };
    let output = output.inner().clone();
    let closing = tauri::async_runtime::spawn(async move {
        tokio::time::timeout(LAST_CLOSES, output.close_matching(|_| true)).await
    });
    let _ = tauri::async_runtime::block_on(closing);
}

impl Output for LinuxNotifications {
    fn show<'a>(
        &'a self,
        shown: &'a Shown,
        settings: Settings,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let (key, what) = Said::of(shown, settings, &self.pictures)?;
            let _turn = self.showing.lock().await;
            if matches!(shown, Shown::Message { replaces: true, .. }) {
                return self.change(&key, |said| said.replaced_by(&what)).await;
            }
            let id = self.show_notification(key.clone(), &what).await?;
            let mut said = self.said.lock().unwrap();
            // Only of those still shown.
            let live = self.live.lock().unwrap();
            said.retain(|_, (id, _)| live.key(*id).is_some());
            said.insert(key, (id, what));
            Ok(())
        })
    }

    fn close<'a>(&'a self, close: &'a Close) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let said = |key: &Key| self.said.lock().unwrap().get(key).cloned();
            self.close_matching(move |key| match said(key) {
                Some((_, said)) => said.goes(close, key),
                None => close.matches(key),
            })
            .await;
            Ok(())
        })
    }

    fn hide_text(&self) -> BoxFuture<'_, Result<(), String>> {
        Box::pin(async {
            let _turn = self.showing.lock().await;
            let keys: Vec<Key> = self.said.lock().unwrap().keys().cloned().collect();
            let mut done = Ok(());
            for key in keys {
                done = done.and(self.change(&key, Said::without_text).await);
            }
            done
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

    /// Shows a plain informational notice (such as the close-to-tray note)
    /// over the shared session bus connection.
    pub async fn show_notice(&self, title: &str, body: &str) -> Result<bool, String> {
        let bus = self.bus().await?;
        let hints = HashMap::from([whose(&self.app)]);
        let actions: [&str; 0] = [];
        self.call(
            &bus,
            "Notify",
            &(
                self.app.package_info().name.as_str(),
                0u32,
                icon(self.app.config()),
                title,
                body_text(body, bus.markup).as_str(),
                &actions[..],
                hints,
                -1i32,
            ),
        )
        .await?;
        Ok(true)
    }

    /// Lays `picture` by for the notification of `event_id`, until what
    /// this returns is dropped.
    pub fn lay_by(&self, event_id: &str, picture: Option<Picture>) -> Option<LaidBy> {
        self.pictures.lay_by(event_id, picture)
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
        let picture = Some(Arc::new(picture));
        self.change(&key, |said| {
            (said.event_id.as_deref() == Some(event_id)).then(|| Said {
                picture: picture.clone(),
                ..said.clone()
            })
        })
        .await
    }

    /// Changes what the notification of `key` says, if it is still shown.
    /// The caller holds `showing`.
    async fn change(
        &self,
        key: &Key,
        changed: impl Fn(&Said) -> Option<Said>,
    ) -> Result<(), String> {
        let Some((id, said)) = self.said.lock().unwrap().get(key).cloned() else {
            return Ok(());
        };
        if self.live.lock().unwrap().key(id) != Some(key) {
            return Ok(());
        }
        let Some(said) = changed(&said) else {
            return Ok(());
        };
        let id = self.show_notification(key.clone(), &said).await?;
        self.said.lock().unwrap().insert(key.clone(), (id, said));
        Ok(())
    }

    /// Shows a notification in the place of the last one for `key`; the
    /// caller holds `showing`. The server's number for it.
    async fn show_notification(&self, key: Key, said: &Said) -> Result<u32, String> {
        let app = &self.app;
        let bus = self.bus().await?;
        let replaces = self.live.lock().unwrap().replaces(&key).unwrap_or(0);
        let mut hints = HashMap::from([whose(app)]);
        // The page plays Dirac's own sound when the user wants one.
        hints.insert("suppress-sound", zbus::Variant::Bool(true));
        if let Some(picture) = &said.picture {
            hints.insert("image-data", hint(picture));
        }
        // A call's stays until it stops ringing.
        let ringing = matches!(key, Key::Call { .. });
        if ringing {
            hints.insert("category", zbus::Variant::from("call.incoming"));
        }
        let actions = ["default", "Open"];
        let reply = self
            .call(
                &bus,
                "Notify",
                &(
                    app.package_info().name.as_str(),
                    replaces,
                    icon(app.config()),
                    said.title.as_str(),
                    body_text(&said.body, bus.markup).as_str(),
                    &actions[..],
                    hints,
                    if ringing { 0i32 } else { -1i32 },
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
                let said = this.said.lock().unwrap().get(&key).cloned();
                let said = said.filter(|(shown, _)| *shown == id).map(|(_, said)| said);
                let clicked = Clicked::new(&key, said.as_ref());
                if let Err(error) = app.emit_to("main", CLICKED_EVENT, clicked) {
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

    /// The packages install the icon under the program's name (Tauri's
    /// `list_icon_files`), and icons are found by their exact name.
    #[test]
    fn the_icon_is_named_as_the_packages_install_it() {
        let config = |text: &str| serde_json::from_str::<serde_json::Value>(text).unwrap();
        let mut release = config(include_str!("../tauri.conf.json"));
        let installed = release["mainBinaryName"].as_str().unwrap().to_owned();
        let read = |config: &serde_json::Value| serde_json::from_value(config.clone()).unwrap();
        assert_eq!(icon(&read(&release)), installed);
        let test = config(include_str!("../tauri.desktop-test.conf.json"));
        release["mainBinaryName"] = test["mainBinaryName"].clone();
        assert_eq!(icon(&read(&release)), "dirac-dev");
    }

    /// The server of the test below, which the bus starts.
    #[test]
    #[ignore = "a notification server, started by a bus"]
    fn serves_once_the_bus_starts_it() {
        tauri::async_runtime::block_on(async {
            let _bus = zbus::connection::Builder::session()
                .name(BUS_NAME)
                .build()
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_secs(5)).await;
        });
    }

    /// On a bus of its own, where there is a `dbus-daemon`.
    #[test]
    fn a_server_that_does_not_run_yet_is_started() {
        use std::{
            io::{BufRead, BufReader},
            process::{Command, Stdio},
        };
        let dir = std::env::temp_dir().join(format!("dirac-bus-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = dir.join("bus.conf");
        std::fs::write(
            &config,
            format!(
                "<busconfig><type>session</type><listen>unix:dir={0}</listen>\
                 <servicedir>{0}</servicedir><policy context=\"default\">\
                 <allow send_destination=\"*\" eavesdrop=\"true\"/>\
                 <allow eavesdrop=\"true\"/><allow own=\"*\"/></policy></busconfig>",
                dir.display()
            ),
        )
        .unwrap();
        let started = Command::new("dbus-daemon")
            .arg(format!("--config-file={}", config.display()))
            .args(["--nofork", "--print-address"])
            .stdout(Stdio::piped())
            .spawn();
        let Ok(mut daemon) = started else {
            println!("skipped: there is no dbus-daemon");
            return;
        };
        // Kept to the end: the server it starts writes there too.
        let mut said = BufReader::new(daemon.stdout.take().unwrap());
        let mut address = String::new();
        said.read_line(&mut address).unwrap();
        let found = |address: &str| {
            let address = address.trim().to_owned();
            let look = async move {
                let bus = zbus::connection::Builder::address(address.as_str())
                    .build()
                    .await
                    .map_err(|error| error.to_string())?;
                let daemon = Daemon::lookup(&bus).await;
                daemon.map_err(|error| error.to_string())
            };
            tauri::async_runtime::block_on(async {
                tokio::time::timeout(DEADLINE, look)
                    .await
                    .unwrap_or_else(|_| Err("the bus does not answer".to_owned()))
            })
        };
        // None is installed.
        let none = found(&address);
        let service = format!(
            "[D-BUS Service]\nName={BUS_NAME}\nExec=\"{}\" --ignored --exact {}\n",
            std::env::current_exe().unwrap().display(),
            "linux_notifications::tests::serves_once_the_bus_starts_it"
        );
        std::fs::write(dir.join("notifications.service"), service).unwrap();
        let reread = Command::new("dbus-send")
            .arg(format!("--bus={}", address.trim()))
            .args(["--print-reply", "--dest=org.freedesktop.DBus", "/"])
            .arg("org.freedesktop.DBus.ReloadConfig")
            .output();
        let one = found(&address);
        let _ = daemon.kill();
        let _ = daemon.wait();
        let _ = std::fs::remove_dir_all(&dir);
        let refused = none.unwrap_err();
        assert!(refused.contains("ServiceUnknown"), "{refused}");
        assert!(
            reread.is_ok_and(|said| said.status.success()),
            "the bus did not look for its services again"
        );
        assert!(one.unwrap().owner.starts_with(':'));
    }

    #[test]
    fn a_picture_goes_out_as_the_specification_has_it() {
        let picture = Picture {
            width: 2,
            height: 1,
            rgba: vec![0; 8],
        };
        assert_eq!(hint(&picture).value_signature().to_string(), "(iiibiiay)");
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
