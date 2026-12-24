//! The pre-fetch of one host: its store, its settings, the network meter
//! and the state of each homeserver it fetches from. Each account's own
//! worker (`account::prefetch`) takes its fetches from here.

use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tokio::sync::{Notify, Semaphore, watch};

use super::{
    gate::{FULL_AT_ONCE, Gate, Outcome, THUMBS_AT_ONCE},
    meter::{self, Period},
    store::{Budgets, Meta, Pool, Put, Store},
    thumbnail::start::Worker,
};
use crate::store_key::StoreKey;
use dirac_protocol::prefetch::{
    PrefetchLinkPreviews, PrefetchPause, PrefetchPool, PrefetchState, RoomPrefetch,
};

#[cfg(test)]
const GB: u64 = 1024 * 1024 * 1024;

pub use dirac_protocol::prefetch::PrefetchSettings as Settings;

/// The pools' budgets the settings give.
pub fn budgets(settings: &Settings) -> Budgets {
    Budgets::new(settings.picture_storage, settings.video_storage)
}

/// A room's own choice.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RoomChoice {
    /// Fetched whatever its size or priority (never what is muted, an
    /// invite, the user's own or an ignored user's).
    Always,
    Never,
}

impl RoomChoice {
    fn as_str(self) -> &'static str {
        match self {
            RoomChoice::Always => "always",
            RoomChoice::Never => "never",
        }
    }

    fn parse(text: &str) -> Option<Self> {
        match text {
            "always" => Some(RoomChoice::Always),
            "never" => Some(RoomChoice::Never),
            _ => None,
        }
    }
}

/// One homeserver, shared by every account on it.
pub struct Homeserver {
    pub gate: Mutex<Gate>,
    pub thumbs: Arc<Semaphore>,
    pub full: Arc<Semaphore>,
    /// Told when a fetch ends or the gate changes: the accounts on it look
    /// again.
    pub changed: Notify,
}

pub struct Service {
    store: Arc<Store>,
    settings: watch::Sender<Settings>,
    /// When it was last switched on, in milliseconds (`enabled_since`).
    enabled_since: std::sync::atomic::AtomicU64,
    choices: Mutex<HashMap<(String, String), RoomChoice>>,
    /// Per-account link-preview policy, as the UI last reported it.
    link_previews: Mutex<HashMap<String, PrefetchLinkPreviews>>,
    /// Bumped whenever any account's link-preview policy changes.
    link_previews_rev: watch::Sender<u64>,
    homeservers: Mutex<HashMap<String, Arc<Homeserver>>>,
    /// Bytes received per local hour (`meter::hour_key`), as recorded.
    hours: Mutex<HashMap<String, u64>>,
    /// The fetches under way, by `flight_key`: a request of the page for
    /// one waits for it instead of asking the homeserver again.
    flying: Mutex<HashMap<String, (u64, watch::Receiver<bool>)>>,
    next_flight: std::sync::atomic::AtomicU64,
    /// What starts a thumbnail worker (`thumbnail::run_as_worker`), where the
    /// host has one.
    worker: std::sync::OnceLock<Worker>,
    /// A worker could not run here (`Refusal::Unconfined`): none is
    /// started again until the host restarts.
    worker_unavailable: std::sync::atomic::AtomicBool,
    /// Thumbnails being made at once: each is a process of its own.
    pub(crate) making: Semaphore,
    /// Why the device wants nothing fetched ahead now (`set_hold`).
    hold: watch::Sender<Option<Hold>>,
}

/// What the device the host runs on says against fetching ahead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Hold {
    /// The connection is metered.
    Metered,
    /// The device runs on its battery.
    Battery,
}

/// Thumbnail workers running at once, for the whole host.
const WORKERS_AT_ONCE: usize = 2;

/// A fetch under way, until it is dropped (`Service::fly`).
pub struct Flight {
    service: Arc<Service>,
    key: String,
    id: u64,
    done: watch::Sender<bool>,
}

impl Drop for Flight {
    fn drop(&mut self) {
        let mut flying = self.service.flying.lock().unwrap();
        if flying.get(&self.key).is_some_and(|(id, _)| *id == self.id) {
            flying.remove(&self.key);
        }
        drop(flying);
        self.done.send_replace(true);
    }
}

/// What fetches of one item share: the file, or its thumbnails.
pub fn flight_key(account: &str, mxc: &str, thumbnail: bool) -> String {
    format!(
        "{account}\n{mxc}\n{}",
        if thumbnail { "thumb" } else { "file" }
    )
}

/// The name the settings are kept under.
const SETTINGS: &str = "settings";
/// The name the time it was last switched on is kept under.
const ENABLED_SINCE: &str = "enabledSince";
/// Prefix of each account's stored link-preview policy.
const LINK_PREVIEWS_PREFIX: &str = "linkPreviews:";
/// How long hourly usage is kept: longer than the longest period.
const KEEP_USAGE_DAYS: i64 = 40;

impl Service {
    /// Opens the pre-fetch of a host in `dir`, its store encrypted with
    /// `key` where the host has one (`Store::open`).
    pub fn open(dir: &Path, key: Option<&StoreKey>) -> Result<Arc<Self>, String> {
        Self::with_store(|budgets| Store::open(dir, key, budgets))
    }

    /// `open` with the bookkeeping in the clear (files still sealed): for
    /// tests, where SQLite is not built as SQLCipher.
    #[cfg(any(test, feature = "test-hooks"))]
    pub fn open_for_tests(dir: &Path, key: &StoreKey) -> Result<Arc<Self>, String> {
        Self::with_store(|budgets| Store::open_for_tests(dir, key, budgets))
    }

    fn with_store(
        open: impl FnOnce(Budgets) -> Result<Store, String>,
    ) -> Result<Arc<Self>, String> {
        // Opened with the default budgets, then set to the saved ones.
        let store = open(budgets(&Settings::default()))?;
        let settings: Settings = match store.setting(SETTINGS)? {
            Some(text) => serde_json::from_str(&text).unwrap_or_default(),
            None => Settings::default(),
        };
        store.set_budgets(budgets(&settings), now_ms())?;
        let enabled_since = match store.setting(ENABLED_SINCE)?.and_then(|at| at.parse().ok()) {
            Some(at) => at,
            // Switched on before the time was kept.
            None => {
                let now = now_ms();
                if settings.enabled {
                    store.set_setting(ENABLED_SINCE, &now.to_string())?;
                }
                now
            }
        };
        let choices = store
            .room_choices()?
            .into_iter()
            .filter_map(|(account, room, choice)| {
                Some(((account, room), RoomChoice::parse(&choice)?))
            })
            .collect();
        let link_previews = load_link_previews(&store)?;
        let hours = store.usage_by_hour()?.into_iter().collect();
        Ok(Arc::new(Self {
            store: Arc::new(store),
            settings: watch::channel(settings).0,
            enabled_since: enabled_since.into(),
            choices: Mutex::new(choices),
            link_previews: Mutex::new(link_previews),
            link_previews_rev: watch::channel(0).0,
            homeservers: Mutex::new(HashMap::new()),
            hours: Mutex::new(hours),
            flying: Mutex::new(HashMap::new()),
            next_flight: std::sync::atomic::AtomicU64::new(1),
            worker: std::sync::OnceLock::new(),
            worker_unavailable: std::sync::atomic::AtomicBool::new(false),
            making: Semaphore::new(WORKERS_AT_ONCE),
            hold: watch::channel(None).0,
        }))
    }

    pub fn store(&self) -> &Arc<Store> {
        &self.store
    }

    /// Lets thumbnails be made, by starting `program` with `args` as the
    /// thumbnail worker. Without it none is made.
    pub fn set_thumbnail_worker(
        &self,
        program: impl Into<std::path::PathBuf>,
        args: impl IntoIterator<Item = impl Into<std::ffi::OsString>>,
    ) {
        self.start_thumbnails_with(Worker::new(program, args));
    }

    /// As [`Service::set_thumbnail_worker`], with a worker that needs more
    /// than a program to start.
    pub fn start_thumbnails_with(&self, worker: Worker) {
        let _ = self.worker.set(worker);
    }

    /// What starts a thumbnail worker: None where the host has none, or none
    /// can run.
    pub fn thumbnail_worker(&self) -> Option<Worker> {
        if self
            .worker_unavailable
            .load(std::sync::atomic::Ordering::Relaxed)
        {
            return None;
        }
        self.worker.get().cloned()
    }

    /// No thumbnail worker can run here: none is started again.
    pub fn thumbnail_worker_unavailable(&self, why: &str) {
        if !self
            .worker_unavailable
            .swap(true, std::sync::atomic::Ordering::Relaxed)
        {
            tracing::warn!(
                why,
                "thumbnails cannot be made here: the worker cannot run confined"
            );
        }
    }

    pub fn settings(&self) -> Settings {
        self.settings.borrow().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<Settings> {
        self.settings.subscribe()
    }

    /// When the pre-fetch was last switched on, in milliseconds; None while
    /// it is off. What was sent before is not new to it.
    pub fn enabled_since(&self) -> Option<u64> {
        self.settings.borrow().enabled.then(|| {
            self.enabled_since
                .load(std::sync::atomic::Ordering::Relaxed)
        })
    }

    /// Keeps new settings and applies them: budgets lowered clean at once,
    /// and switching off clears nothing (Clear does that).
    pub fn set_settings(&self, settings: Settings) -> Result<(), String> {
        let text = serde_json::to_string(&settings).map_err(|e| e.to_string())?;
        if settings.enabled && !self.settings.borrow().enabled {
            let now = now_ms();
            self.store.set_setting(ENABLED_SINCE, &now.to_string())?;
            self.enabled_since
                .store(now, std::sync::atomic::Ordering::Relaxed);
        }
        self.store.set_setting(SETTINGS, &text)?;
        self.store.set_budgets(budgets(&settings), now_ms())?;
        self.settings.send_replace(settings);
        Ok(())
    }

    pub fn room_choice(&self, account: &str, room_id: &str) -> Option<RoomChoice> {
        self.choices
            .lock()
            .unwrap()
            .get(&(account.to_owned(), room_id.to_owned()))
            .copied()
    }

    pub fn set_room_choice(
        &self,
        account: &str,
        room_id: &str,
        choice: Option<RoomChoice>,
    ) -> Result<(), String> {
        self.store
            .set_room_choice(account, room_id, choice.map(RoomChoice::as_str))?;
        let key = (account.to_owned(), room_id.to_owned());
        let mut choices = self.choices.lock().unwrap();
        match choice {
            Some(choice) => choices.insert(key, choice),
            None => choices.remove(&key),
        };
        if choice == Some(RoomChoice::Never) {
            drop(choices);
            self.store.remove_room(account, room_id)?;
        }
        Ok(())
    }

    /// Whether the room was set to Never.
    pub fn is_never(&self, account: &str, room_id: &str) -> bool {
        self.room_choice(account, room_id) == Some(RoomChoice::Never)
    }

    /// What links `account` may ask the homeserver about. Defaults to off
    /// until the UI reports the account's settings.
    pub fn link_previews(&self, account: &str) -> PrefetchLinkPreviews {
        self.link_previews
            .lock()
            .unwrap()
            .get(account)
            .cloned()
            .unwrap_or_default()
    }

    /// Whether, by what the UI reported last, `account` may ask the homeserver
    /// about a link sent by `sender` in a room whose encryption is known to be
    /// `encrypted_room`. The account's own settings have a say as well
    /// (`account::prefetch`).
    pub fn link_preview_allowed(
        &self,
        account: &str,
        room_id: &str,
        sender: &str,
        encrypted_room: bool,
    ) -> bool {
        let previews = self.link_previews.lock().unwrap();
        let Some(policy) = previews.get(account) else {
            return false;
        };
        let enabled = if encrypted_room {
            policy.encrypted
        } else {
            policy.plain
        };
        enabled
            && !policy.excluded_rooms.iter().any(|r| r == room_id)
            && !policy.excluded_senders.iter().any(|u| u == sender)
    }

    /// Stores `account`'s link-preview policy and notifies workers.
    pub fn set_link_previews(
        &self,
        account: &str,
        previews: PrefetchLinkPreviews,
    ) -> Result<(), String> {
        if self
            .link_previews
            .lock()
            .unwrap()
            .get(account)
            .is_some_and(|current| *current == previews)
        {
            return Ok(());
        }
        let text = serde_json::to_string(&previews).map_err(|e| e.to_string())?;
        self.store
            .set_setting(&format!("{LINK_PREVIEWS_PREFIX}{account}"), &text)?;
        self.link_previews
            .lock()
            .unwrap()
            .insert(account.to_owned(), previews);
        self.link_previews_rev.send_modify(|rev| *rev += 1);
        Ok(())
    }

    /// Follows changes to any account's link-preview policy.
    pub fn watch_link_previews(&self) -> watch::Receiver<u64> {
        self.link_previews_rev.subscribe()
    }

    /// Stores a fetched file, unless its room was set to Never since the
    /// fetch began. `set_room_choice` notes the choice before it empties the
    /// room, so a file stored too late for that is seen here.
    pub fn keep(&self, meta: &Meta, body: &[u8], now: u64) -> Result<Put, String> {
        let put = self.store.put(meta, body, now)?;
        if self.is_never(&meta.account, &meta.room_id) {
            self.store.remove_room(&meta.account, &meta.room_id)?;
            return Ok(Put::Unwanted);
        }
        Ok(put)
    }

    /// Marks a fetch under way until the flight is dropped.
    pub fn fly(self: &Arc<Self>, key: String) -> Flight {
        let (done, landed) = watch::channel(false);
        let id = self
            .next_flight
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.flying
            .lock()
            .unwrap()
            .insert(key.clone(), (id, landed));
        Flight {
            service: self.clone(),
            key,
            id,
            done,
        }
    }

    /// `fly`, unless `key` is under way already: then None.
    pub fn try_fly(self: &Arc<Self>, key: String) -> Option<Flight> {
        let mut flying = self.flying.lock().unwrap();
        if flying.contains_key(&key) {
            return None;
        }
        let (done, landed) = watch::channel(false);
        let id = self
            .next_flight
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        flying.insert(key.clone(), (id, landed));
        Some(Flight {
            service: self.clone(),
            key,
            id,
            done,
        })
    }

    /// Waits up to `patience` for a fetch under way of `key` to end; at once
    /// when there is none.
    pub async fn landed(&self, key: &str, patience: Duration) {
        let flight = self
            .flying
            .lock()
            .unwrap()
            .get(key)
            .map(|(_, rx)| rx.clone());
        if let Some(mut landed) = flight {
            let _ = tokio::time::timeout(patience, landed.wait_for(|done| *done)).await;
        }
    }

    /// Records the account a slot holds (`Store::note_slot`).
    pub fn note_slot(&self, slot: &str, account: &str) {
        if let Err(error) = self.store.note_slot(slot, account) {
            tracing::warn!(%error, "could not record a slot's account for the pre-fetch");
        }
    }

    /// Deletes everything kept for the account in `slot`.
    pub fn forget_slot(&self, slot: &str) -> Result<(), String> {
        self.store.forget_slot(slot)?;
        self.choices.lock().unwrap().clear();
        let choices = self.store.room_choices()?;
        let mut kept = self.choices.lock().unwrap();
        for (account, room, choice) in choices {
            if let Some(choice) = RoomChoice::parse(&choice) {
                kept.insert((account, room), choice);
            }
        }
        drop(kept);
        let reloaded = load_link_previews(&self.store)?;
        *self.link_previews.lock().unwrap() = reloaded;
        self.link_previews_rev.send_modify(|rev| *rev += 1);
        Ok(())
    }

    /// The state of the homeserver at `url`.
    pub fn homeserver(&self, url: &str) -> Arc<Homeserver> {
        self.homeservers
            .lock()
            .unwrap()
            .entry(url.to_owned())
            .or_insert_with(|| {
                Arc::new(Homeserver {
                    gate: Mutex::new(Gate::default()),
                    thumbs: Arc::new(Semaphore::new(THUMBS_AT_ONCE)),
                    full: Arc::new(Semaphore::new(FULL_AT_ONCE)),
                    changed: Notify::new(),
                })
            })
            .clone()
    }

    /// Records what a fetch learned of a homeserver.
    pub fn record(&self, homeserver: &Homeserver, outcome: Outcome) {
        homeserver.gate.lock().unwrap().record(outcome, now_ms());
        homeserver.changed.notify_waiters();
    }

    /// Counts `bytes` received now.
    pub fn count_received(&self, bytes: u64) {
        if bytes == 0 {
            return;
        }
        let now = chrono::Local::now();
        let hour = meter::hour_key(&now);
        let forget = meter::hour_key(&(now - chrono::Duration::days(KEEP_USAGE_DAYS)));
        {
            let mut hours = self.hours.lock().unwrap();
            *hours.entry(hour.clone()).or_default() += bytes;
            hours.retain(|h, _| *h >= forget);
        }
        if let Err(error) = self.store.add_usage(&hour, bytes, &forget) {
            tracing::warn!(%error, "could not record the pre-fetch's network use");
        }
    }

    /// What was received in the current period.
    pub fn used(&self, period: Period) -> u64 {
        let first = meter::first_hour_key(period, chrono::Local::now());
        self.hours
            .lock()
            .unwrap()
            .iter()
            .filter(|(hour, _)| **hour >= first)
            .map(|(_, bytes)| *bytes)
            .sum()
    }

    /// Stops fetching ahead for as long as the device says so, for the
    /// reason given; None lets it go on. What the page asks for is fetched
    /// either way.
    pub fn set_hold(&self, hold: Option<Hold>) {
        self.hold.send_if_modified(|now| {
            let changed = *now != hold;
            *now = hold;
            changed
        });
    }

    /// Follows `set_hold`.
    pub fn watch_hold(&self) -> watch::Receiver<Option<Hold>> {
        self.hold.subscribe()
    }

    /// How long fetching waits for the network limit: None while within it.
    pub fn over_limit(&self) -> Option<Duration> {
        let settings = self.settings();
        let limit = settings.network_limit?;
        if self.used(settings.network_period) < limit {
            return None;
        }
        let now = chrono::Local::now();
        let end = meter::period_end_ms(settings.network_period, now);
        Some(Duration::from_millis(
            end.saturating_sub(now.timestamp_millis().max(0) as u64)
                .max(1000),
        ))
    }
}

impl Service {
    /// `prefetch.state`.
    pub fn state(&self) -> PrefetchState {
        let settings = self.settings();
        let budgets = self.store.budgets();
        let usage = self.store.usage();
        let pool = |pool: Pool| PrefetchPool {
            bytes: usage[pool as usize].bytes,
            budget: budgets.of(pool),
            items: usage[pool as usize].entries,
        };
        let paused = settings
            .enabled
            .then(|| self.over_limit())
            .flatten()
            .map(|wait| PrefetchPause::LimitReached {
                until: now_ms() + wait.as_millis() as u64,
            })
            .or_else(|| {
                let hold = (*self.hold.borrow()).filter(|_| settings.enabled)?;
                Some(match hold {
                    Hold::Metered => PrefetchPause::Metered,
                    Hold::Battery => PrefetchPause::Battery,
                })
            });
        PrefetchState {
            makes_thumbnails: self.thumbnail_worker().is_some(),
            used: self.used(settings.network_period),
            thumbnails: pool(Pool::Thumb),
            generated: pool(Pool::Generated),
            pictures: pool(Pool::Full),
            videos: pool(Pool::Video),
            paused,
            settings,
        }
    }

    /// Deletes every file pre-fetched, for every account; the settings, the
    /// rooms' choices and the network meter stay.
    pub fn clear(&self) -> Result<(), String> {
        self.store.clear().map(drop)
    }

    /// Deletes everything pre-fetched for `account`, with the thumbnails
    /// made of it and the marks of pictures none could be made of (a clear
    /// of the account's cache); the settings and the rooms' choices stay.
    pub fn clear_account(&self, account: &str) -> Result<(), String> {
        let removed = self.store.remove_account(account)?;
        tracing::info!(removed, account, "cleared the pre-fetch of an account");
        Ok(())
    }

    /// A room's choice as the protocol says it.
    pub fn room_prefetch(&self, account: &str, room_id: &str) -> RoomPrefetch {
        match self.room_choice(account, room_id) {
            None => RoomPrefetch::Default,
            Some(RoomChoice::Always) => RoomPrefetch::Always,
            Some(RoomChoice::Never) => RoomPrefetch::Never,
        }
    }

    pub fn set_room_prefetch(
        &self,
        account: &str,
        room_id: &str,
        choice: RoomPrefetch,
    ) -> Result<(), String> {
        let choice = match choice {
            RoomPrefetch::Default => None,
            RoomPrefetch::Always => Some(RoomChoice::Always),
            RoomPrefetch::Never => Some(RoomChoice::Never),
        };
        self.set_room_choice(account, room_id, choice)
    }
}

fn load_link_previews(store: &Store) -> Result<HashMap<String, PrefetchLinkPreviews>, String> {
    Ok(store
        .settings_with_prefix(LINK_PREVIEWS_PREFIX)?
        .into_iter()
        .filter_map(|(name, value)| {
            let account = name.strip_prefix(LINK_PREVIEWS_PREFIX)?.to_owned();
            let parsed = serde_json::from_str::<PrefetchLinkPreviews>(&value).ok()?;
            Some((account, parsed))
        })
        .collect())
}

pub(crate) use crate::util::now_ms;

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> std::path::PathBuf {
        std::env::temp_dir().join(format!("dirac-prefetch-svc-{}", crate::util::random_id()))
    }

    #[test]
    fn settings_and_choices_survive_a_restart() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let service = Service::open_for_tests(&dir, &key).unwrap();
        assert_eq!(service.settings(), Settings::default());
        assert!(!service.settings().enabled, "off unless switched on");
        let chosen = Settings {
            enabled: true,
            network_limit: Some(5 * GB),
            network_period: Period::Day,
            ..Settings::default()
        };
        assert_eq!(service.enabled_since(), None);
        service.set_settings(chosen.clone()).unwrap();
        let since = service.enabled_since();
        assert!(since.is_some());
        service.set_settings(chosen.clone()).unwrap();
        assert_eq!(service.enabled_since(), since, "it was on already");
        service
            .set_room_choice("@a:x", "!r:x", Some(RoomChoice::Always))
            .unwrap();
        service.count_received(1234);
        drop(service);
        let service = Service::open_for_tests(&dir, &key).unwrap();
        assert_eq!(service.settings(), chosen);
        assert_eq!(
            service.room_choice("@a:x", "!r:x"),
            Some(RoomChoice::Always)
        );
        assert_eq!(service.enabled_since(), since, "still the same time");
        assert_eq!(service.room_choice("@a:x", "!other:x"), None);
        assert_eq!(service.used(Period::Hour), 1234);
        assert_eq!(service.used(Period::Month), 1234);
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_network_limit_pauses_until_the_period_ends() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let service = Service::open_for_tests(&dir, &key).unwrap();
        assert_eq!(service.over_limit(), None, "no limit");
        service
            .set_settings(Settings {
                enabled: true,
                network_limit: Some(1000),
                network_period: Period::Hour,
                ..Settings::default()
            })
            .unwrap();
        service.count_received(999);
        assert_eq!(service.over_limit(), None);
        service.count_received(1);
        let wait = service.over_limit().expect("paused");
        assert!(wait <= Duration::from_secs(3600), "{wait:?}");
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn one_flight_of_a_key_at_a_time() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let service = Service::open_for_tests(&dir, &key).unwrap();
        let first = service.try_fly("made".into()).expect("none under way");
        assert!(service.try_fly("made".into()).is_none());
        assert!(service.try_fly("other".into()).is_some());
        drop(first);
        assert!(service.try_fly("made".into()).is_some());
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// With a store key or without: a thumbnail is never kept in the clear
    /// (`Put::NotSealed`).
    #[test]
    fn thumbnails_are_made_where_the_host_has_a_worker_that_runs() {
        let dir = dir();
        let service = Service::open(&dir, None).unwrap();
        assert_eq!(service.thumbnail_worker(), None, "none unless set");
        assert!(!service.state().makes_thumbnails);
        service.set_thumbnail_worker("/a/program", ["its argument"]);
        assert_eq!(
            service.thumbnail_worker(),
            Some(Worker::new("/a/program", ["its argument"]))
        );
        assert!(service.state().makes_thumbnails);
        service.thumbnail_worker_unavailable("no seccomp here");
        assert_eq!(service.thumbnail_worker(), None);
        assert!(!service.state().makes_thumbnails);
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_hold_of_the_device_is_told_while_it_is_switched_on() {
        let dir = dir();
        let service = Service::open(&dir, None).unwrap();
        let mut held = service.watch_hold();
        service.set_hold(Some(Hold::Metered));
        assert!(held.has_changed().unwrap());
        assert_eq!(*held.borrow_and_update(), Some(Hold::Metered));
        service.set_hold(Some(Hold::Metered));
        assert!(
            !held.has_changed().unwrap(),
            "only a change wakes the fetches"
        );
        assert_eq!(service.state().paused, None, "nothing to pause while off");
        service
            .set_settings(Settings {
                enabled: true,
                ..Settings::default()
            })
            .unwrap();
        assert_eq!(service.state().paused, Some(PrefetchPause::Metered));
        service.set_hold(Some(Hold::Battery));
        assert_eq!(service.state().paused, Some(PrefetchPause::Battery));
        service.set_hold(None);
        assert_eq!(service.state().paused, None);
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn never_deletes_what_a_room_holds() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let service = Service::open_for_tests(&dir, &key).unwrap();
        let meta = super::super::Meta {
            pool: super::super::Pool::Full,
            account: "@a:x".into(),
            room_id: "!r:x".into(),
            event_id: "$e".into(),
            sender: "@b:x".into(),
            mxc: "mxc://x/1".into(),
            format: super::super::Format::File,
            encrypted: false,
            event_ts: 1,
            weight: 1,
        };
        service.store().put(&meta, b"x", 1).unwrap();
        service
            .set_room_choice("@a:x", "!r:x", Some(RoomChoice::Never))
            .unwrap();
        assert!(
            !service
                .store()
                .has("@a:x", "mxc://x/1", &super::super::Format::File)
                .unwrap()
        );

        // One whose fetch was under way is not kept when it ends.
        assert_eq!(service.keep(&meta, b"x", 2).unwrap(), Put::Unwanted);
        assert!(
            !service
                .store()
                .has("@a:x", "mxc://x/1", &super::super::Format::File)
                .unwrap()
        );
        service.set_room_choice("@a:x", "!r:x", None).unwrap();
        assert_eq!(service.keep(&meta, b"x", 3).unwrap(), Put::Stored);
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn link_previews_default_off_persist_and_forget_with_account() {
        let dir = dir();
        let key = StoreKey::generate().unwrap();
        let service = Service::open_for_tests(&dir, &key).unwrap();
        assert_eq!(
            service.link_previews("@a:x"),
            PrefetchLinkPreviews::default()
        );
        assert!(!service.link_preview_allowed("@a:x", "!r:x", "@b:x", false));
        assert!(!service.link_preview_allowed("@a:x", "!r:x", "@b:x", true));

        let chosen = PrefetchLinkPreviews {
            plain: true,
            encrypted: false,
            excluded_rooms: vec!["!muted-media:x".into()],
            excluded_senders: vec!["@filtered:x".into()],
        };
        let mut watch = service.watch_link_previews();
        service.set_link_previews("@a:x", chosen.clone()).unwrap();
        assert!(watch.has_changed().unwrap());
        watch.borrow_and_update();
        service.set_link_previews("@a:x", chosen.clone()).unwrap();
        assert!(!watch.has_changed().unwrap(), "unchanged policy is quiet");

        assert!(service.link_preview_allowed("@a:x", "!r:x", "@b:x", false));
        assert!(!service.link_preview_allowed("@a:x", "!r:x", "@b:x", true));
        assert!(!service.link_preview_allowed("@a:x", "!muted-media:x", "@b:x", false));
        assert!(!service.link_preview_allowed("@a:x", "!r:x", "@filtered:x", false));
        drop(service);

        let service = Service::open_for_tests(&dir, &key).unwrap();
        assert_eq!(service.link_previews("@a:x"), chosen);
        service.note_slot("slot-a", "@a:x");
        service.forget_slot("slot-a").unwrap();
        assert_eq!(
            service.link_previews("@a:x"),
            PrefetchLinkPreviews::default()
        );
        drop(service);

        let service = Service::open_for_tests(&dir, &key).unwrap();
        assert_eq!(
            service.link_previews("@a:x"),
            PrefetchLinkPreviews::default()
        );
        drop(service);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
