//! What the backend needs from the process it runs in. Everything else in
//! this crate is the same on every host.

use dirac_index::model::{Op, Reply};
use dirac_protocol::{Capability, HostKind, search::IndexUnavailable};
use matrix_sdk::{SendOutsideWasm, SyncOutsideWasm, async_trait};

/// Why a host could not answer a request to the search index.
#[derive(Clone, Debug)]
pub enum IndexFailure {
    /// It has no index to answer with, and says why.
    Unavailable(IndexUnavailable),
    Failed(String),
}

/// The stores of one login of an account. Each login has stores of its
/// own, under a name made from its sign-in (`Stores::name_for`) and recorded with
/// its session, so that no store is ever opened where an earlier login's
/// were: a file the SDK of that login closes late, after its stores were
/// deleted, then touches nothing but its own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stores<'a> {
    /// Those of a session stored before each login had stores of its own:
    /// they fill the account's location itself.
    Legacy,
    /// Those of the login that made the name.
    Login(&'a str),
}

impl<'a> Stores<'a> {
    /// What every name `name_for` makes starts with.
    pub const PREFIX: &'static str = "login-";

    /// The name of the stores of the sign-in `sign_in`, a random ID
    /// (`util::random_id`) that no sign-in of this device had before.
    pub fn name_for(sign_in: &str) -> String {
        format!("{}{sign_in}", Self::PREFIX)
    }

    /// A name no login of this device had before.
    pub fn new_name() -> String {
        Self::name_for(&crate::util::random_id())
    }

    /// Whether `name` is one `name_for` makes: a recorded name is used to
    /// delete only once it is, so that a damaged or forged record cannot
    /// name the slot itself, or a path outside it.
    pub fn is_name(name: &str) -> bool {
        name.strip_prefix(Self::PREFIX)
            .is_some_and(crate::util::is_random_id)
    }

    /// The stores a session names: those of its login, or the account's
    /// location itself for a session stored without a name.
    pub fn named(name: Option<&'a str>) -> Self {
        name.map_or(Self::Legacy, Self::Login)
    }
}

/// How much room an account's stores take, in bytes ([`Host::stores_size`]).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct StoresSize {
    /// Its rooms, messages and encryption keys.
    pub rooms: u64,
    /// The SDK's media cache.
    pub media: u64,
    /// The search index.
    pub index: u64,
}

/// Storage and identity of a host. Small values (the account registry, each
/// account's session) go through `load` and `save`; the SDK's own stores are
/// opened by the backend at `store_location`.
/// What [`Host::update`] leaves under a key.
#[derive(Debug, PartialEq)]
pub enum Update {
    /// What is there stays.
    Keep,
    Set(String),
    Remove,
}

/// A change [`Host::update`] makes: given the value under the key, if any,
/// what is to be there.
#[cfg(not(target_family = "wasm"))]
pub type Change = Box<dyn FnOnce(Option<String>) -> Update + Send>;
/// A change [`Host::update`] makes: given the value under the key, if any,
/// what is to be there.
#[cfg(target_family = "wasm")]
pub type Change = Box<dyn FnOnce(Option<String>) -> Update>;

/// A write of an account's first screen ([`Host::write_first_screen`]).
#[derive(Debug, PartialEq, Eq)]
pub struct FirstScreenWrite {
    /// Nothing written before stays, but the rows of `stay`.
    pub anew: bool,
    /// By room ID, where the row written before says more than there is now.
    pub stay: Vec<String>,
    /// What stands beside the rooms, as JSON; none where it is as written.
    pub head: Option<String>,
    /// The rows that changed, by room ID, as JSON; none for one that went.
    pub rooms: Vec<(String, Option<String>)>,
}

/// The turn every change of this process to one key takes in
/// [`Host::update`]'s own way of making it.
fn update_turn(key: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    static TURNS: std::sync::LazyLock<
        std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<tokio::sync::Mutex<()>>>>,
    > = std::sync::LazyLock::new(Default::default);
    TURNS
        .lock()
        .unwrap()
        .entry(key.to_owned())
        .or_default()
        .clone()
}

#[cfg_attr(target_family = "wasm", async_trait(?Send))]
#[cfg_attr(not(target_family = "wasm"), async_trait)]
pub trait Host: SendOutsideWasm + SyncOutsideWasm + 'static {
    fn kind(&self) -> HostKind;

    fn capabilities(&self) -> Vec<Capability>;

    /// The name new devices get when a login does not give one.
    fn device_name(&self) -> String;

    /// Where the SDK stores of one login of the account in `slot` live: a
    /// directory on native, a database name on the web. The search index
    /// the backend keeps itself is there too.
    fn store_location(&self, slot: &str, stores: Stores<'_>) -> String;

    /// How much room the stores of the account in `slot` take, all its
    /// logins' together. None where the host cannot tell. Cheap: it is
    /// asked each time the settings show it.
    async fn stores_size(&self, _slot: &str) -> Option<StoresSize> {
        None
    }

    /// Deletes every store of the account in `slot` but those of `keep`,
    /// whatever login made them: all of them when `keep` is None. A host
    /// with a separate search index can finish its deletion independently.
    async fn delete_stores(&self, slot: &str, keep: Option<Stores<'_>>) -> Result<(), String>;

    /// Deletes the stores of one login of the account in `slot` and
    /// nothing else of the slot's.
    async fn delete_login_stores(&self, slot: &str, stores: Stores<'_>) -> Result<(), String>;

    /// `delete_login_stores` for a login another sign-in of the slot came
    /// after: a search index the host keeps for the slot is that sign-in's
    /// now, and stays.
    async fn delete_sign_in_stores(&self, slot: &str, stores: Stores<'_>) -> Result<(), String> {
        self.delete_login_stores(slot, stores).await
    }

    /// Deletes what a retired login of the account in `slot` stored (one a
    /// "Log in again" replaced) but a search index kept there and, when
    /// `keep_keys`, its crypto store: the keys to the messages its device
    /// received, kept a while for the device that replaced it. Its room
    /// list, timelines and media go. Without `keep_keys` the keys go too.
    async fn trim_login_stores(
        &self,
        slot: &str,
        stores: Stores<'_>,
        keep_keys: bool,
    ) -> Result<(), String> {
        if keep_keys {
            Ok(())
        } else {
            self.delete_sign_in_stores(slot, stores).await
        }
    }

    /// Whether a page can show the account's list before the backend runs,
    /// from what is kept of it here (`account::first_screen`). Its deletion
    /// goes with that of the login's stores.
    fn keeps_first_screens(&self) -> bool {
        false
    }

    /// Whether a first screen is kept at the stores' `location`, by any build.
    async fn holds_first_screen(&self, _location: &str) -> Result<bool, String> {
        Ok(false)
    }

    /// Writes what changed of the first screen at `location`, all of it or
    /// nothing.
    async fn write_first_screen(
        &self,
        _location: &str,
        _write: FirstScreenWrite,
    ) -> Result<(), String> {
        Ok(())
    }

    /// Deletes the first screen at `location`, if there is one.
    async fn drop_first_screen(&self, _location: &str) -> Result<(), String> {
        Ok(())
    }

    /// Whether the state store of one login of `slot` is there, as
    /// `holds_crypto_store` for its crypto store.
    async fn holds_state_store(&self, slot: &str, stores: Stores<'_>) -> Result<bool, String> {
        #[cfg(not(target_family = "wasm"))]
        {
            // The SDK's SQLite state store.
            Ok(std::path::Path::new(&self.store_location(slot, stores))
                .join("matrix-sdk-state.sqlite3")
                .exists())
        }
        #[cfg(target_family = "wasm")]
        {
            let _ = (slot, stores);
            Ok(true)
        }
    }

    /// Whether the crypto store of one login of `slot` is there. A replaced
    /// login's keys are read only from a store that is: opening one that is
    /// gone would make it anew, empty.
    async fn holds_crypto_store(&self, slot: &str, stores: Stores<'_>) -> Result<bool, String> {
        #[cfg(not(target_family = "wasm"))]
        {
            // The SDK's SQLite crypto store.
            Ok(std::path::Path::new(&self.store_location(slot, stores))
                .join("matrix-sdk-crypto.sqlite3")
                .exists())
        }
        #[cfg(target_family = "wasm")]
        {
            let _ = (slot, stores);
            Ok(true)
        }
    }

    /// Whether this backend provably runs the accounts it runs alone: no
    /// other backend can be opening stores in their slots meanwhile. Only
    /// such a backend deletes stores of a slot that it cannot name as a
    /// login's it ran (`delete_stores`); any other deletes only those
    /// (`delete_login_stores`). The apps run one backend for all their
    /// windows; a browser's tabs share a worker per account, or take turns
    /// through Web Locks, and where they can do neither, two may run one
    /// account at once.
    fn runs_slots_alone(&self) -> bool {
        true
    }

    /// Whether no other backend, of this build or another, can write the
    /// stores of the accounts this backend runs while it runs them: a
    /// record it writes is not put back by an older one another writes
    /// after it. The apps' one backend can; a browser's worker can under
    /// its Web Lock, not where the browser has none. Only such a backend
    /// keeps the rooms' unread state on the device (`ledger::checkpoint`).
    fn fences_store_writers(&self) -> bool {
        self.runs_slots_alone()
    }

    /// Whether the clients of the accounts this backend runs may be built as
    /// the only users of their stores (the SDK's `exclusive_store_access`):
    /// no other backend, in this process or another, can open the stores of
    /// its slots while it runs, and none that could before has a write to
    /// them still under way. The SDK then trusts what it holds in memory to
    /// tell what the stores hold, and skips reads it would otherwise need to
    /// see another backend's writes.
    ///
    /// Stronger than `runs_slots_alone`, and false unless the host proves
    /// it. Only the desktop and Android host does: it holds the lock on its
    /// data directory (`native::DirHost::take_root_lock`). That proof holds
    /// on one condition: every program that opens or deletes the stores
    /// under that directory takes the same lock first. It holds today
    /// because no released build opens it without the lock (this one is the
    /// first to run the backend natively there), and it must be kept so: on
    /// Android, a service or a second process (there is none today; the
    /// share target goes through the main activity) takes the lock as well.
    /// The browser's host does not claim it.
    fn opens_stores_alone(&self) -> bool {
        false
    }

    async fn load(&self, key: &str) -> Result<Option<String>, String>;

    async fn save(&self, key: &str, value: &str) -> Result<(), String>;

    /// Deletes a value, and what a write of it that stopped before it was
    /// in place left beside it (`load_unsaved`).
    async fn remove(&self, key: &str) -> Result<(), String>;

    /// What a write of `key` that stopped before it was in place left beside
    /// it (the process ended between writing and renaming), if the host
    /// writes so and anything was left. Read under the key's writer, which
    /// takes it in or drops it (`discard_unsaved`).
    async fn load_unsaved(&self, _key: &str) -> Result<Option<String>, String> {
        Ok(None)
    }

    /// Deletes what `load_unsaved` found for `key`.
    async fn discard_unsaved(&self, _key: &str) -> Result<(), String> {
        Ok(())
    }

    /// Puts what is stored under `key` under `aside`, as it is, if it is
    /// there but can never be read again, so that a new value can take its
    /// place. False where there is none, or it only cannot be read now.
    async fn set_aside(&self, _key: &str, _aside: &str) -> Result<bool, String> {
        Ok(false)
    }

    /// Changes the value under `key` in one step: no other change to it, by
    /// any backend that keeps its values where this host does, comes between
    /// reading it and writing what `change` makes of it. This way of making
    /// it, every change of this process to the key in turn, is one step only
    /// where a single process keeps those values: the native host, whose
    /// data directory one process holds. The browser's host, whose tabs may
    /// each run a backend over the same storage, makes it one transaction.
    async fn update(&self, key: &str, change: Change) -> Result<(), String> {
        let turn = update_turn(key);
        let _turn = turn.lock().await;
        match change(self.load(key).await?) {
            Update::Keep => Ok(()),
            Update::Set(value) => self.save(key, &value).await,
            Update::Remove => self.remove(key).await,
        }
    }

    /// Tells the host what its media route needs to fetch an account's
    /// media, or with None that the sign-in `sign_in` has none any more:
    /// only that sign-in's token goes, decided where it is kept (with
    /// `sign_in` None, whatever the slot has). Hosts that serve media
    /// through the backend itself have nothing to do here.
    async fn set_media_session(
        &self,
        _slot: &str,
        _sign_in: Option<&str>,
        _session: Option<MediaSession>,
    ) -> Result<(), String> {
        Ok(())
    }

    /// Takes a file the UI handed to the host, by the name the host gave it.
    /// The file is gone from the host afterwards.
    async fn take_file(&self, _id: &str) -> Option<Vec<u8>> {
        None
    }

    /// Opens an address in the system's browser, for single sign-on. Only
    /// hosts that offer `ssoLoopback` can.
    fn open_url(&self, _url: &str) -> Result<(), String> {
        Err("this host cannot open a browser".to_owned())
    }

    /// The sign-on the browser was opened for is over, one way or the other:
    /// a browser shown inside the app (iOS) goes.
    fn close_browser(&self) {}

    /// Leaves a file the backend made for the UI (a key export) in the file
    /// `id` the host reserved for it, for the host to save where the user
    /// picks: the UI never holds it. Fails when the host reserved no such
    /// file, or filled it already. Only the apps reserve files.
    async fn fill_file(&self, _id: &str, _data: Vec<u8>) -> Result<(), String> {
        Err("this host keeps no files for the UI".to_owned())
    }

    /// Whether the host runs the key derivation of room key exports, the
    /// 500,000 rounds of PBKDF2 a passphrase takes, outside the backend's
    /// own thread (`pbkdf2_sha512`). The web host must: there the backend
    /// shares one thread with an account's sync, which the rounds would stall
    /// for seconds. Elsewhere the SDK runs them on a thread of their own.
    fn derives_key_exports(&self) -> bool {
        false
    }

    /// PBKDF2 with HMAC-SHA-512 of `passphrase`, 64 bytes long, on a host
    /// that `derives_key_exports`.
    async fn pbkdf2_sha512(
        &self,
        _passphrase: &str,
        _salt: &[u8],
        _rounds: u32,
    ) -> Result<Vec<u8>, String> {
        Err("this host does not derive keys".to_owned())
    }

    /// Whether the host keeps the accounts' search indexes itself
    /// (`search_index`). Otherwise the backend keeps each in a file at the
    /// account's `store_location`, where it can.
    fn keeps_search_index(&self) -> bool {
        false
    }

    /// Answers a request to the search index at `location`, one login's
    /// (`store_location`), on a host that `keeps_search_index`. The index
    /// goes with the login's stores (`delete_stores`, `delete_login_stores`).
    async fn search_index(&self, _location: &str, _op: Op) -> Result<Reply, IndexFailure> {
        Err(IndexFailure::Unavailable(IndexUnavailable::NoStorage))
    }

    /// Deletes whatever search index may be left at `location`, on a host
    /// that `keeps_search_index`: a login runs this before its index opens,
    /// in case an earlier one could not delete its own. Fails while the
    /// host cannot tell whether one is left, and answers busy while another
    /// still holds it.
    async fn clear_search_index(&self, _location: &str) -> Result<(), IndexFailure> {
        Ok(())
    }
    /// Changes each time the search index at `location` comes or goes, on
    /// a host that `keeps_search_index`: the index's state is read again
    /// then. `None` where nothing tells.
    fn search_index_events(&self, _location: &str) -> Option<tokio::sync::watch::Receiver<u64>> {
        None
    }

    /// The proxy every request to a homeserver goes through, as a URL
    /// (`http://`, `socks5://` or `socks5h://`). Only native hosts have one;
    /// in a browser the browser decides.
    fn proxy(&self) -> Option<String> {
        None
    }

    /// The key the stores, the search index and the saved values are
    /// encrypted with, on a host that has one. Data made with a key opens
    /// only with it; the host makes sure it is the same key every time.
    #[cfg(not(target_family = "wasm"))]
    fn store_key(&self) -> Option<crate::store_key::StoreKey> {
        None
    }

    /// Whether the SDK's stores also encrypt the values inside them with
    /// the store key, and values saved before were sealed under their keys:
    /// data the server kept under the first scheme
    /// (`store_conversion::Marker::from_scheme_0`).
    #[cfg(not(target_family = "wasm"))]
    fn stores_seal_values(&self) -> bool {
        false
    }

    /// The media pre-fetch of this host, on one that offers it: the desktop
    /// app and the server.
    #[cfg(not(target_family = "wasm"))]
    fn prefetch(&self) -> Option<std::sync::Arc<crate::prefetch::Service>> {
        None
    }

    /// The stored media of `account` were deleted (Clear Cache): a host that
    /// keeps copies of them in memory drops those too.
    fn media_cleared(&self, _account: &str) {}

    /// How long after the last input in a window that shows an account the
    /// account counts as idle (Matrix `unavailable`): [`IDLE_AFTER`] but in
    /// tests.
    fn idle_after(&self) -> std::time::Duration {
        IDLE_AFTER
    }
}

/// How long after the user's last input in Dirac an account that Dirac
/// keeps present shows as idle to others, about as long as Discord waits.
pub const IDLE_AFTER: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// What a host needs to fetch an account's media from its homeserver.
#[derive(Clone, Debug)]
pub struct MediaSession {
    /// The homeserver's base URL.
    pub homeserver: String,
    pub access_token: String,
    /// The sign-in the token is (`AccountSummary::sign_in`): a media address
    /// made for another is never answered with it.
    pub sign_in: String,
}

#[cfg(not(target_family = "wasm"))]
pub mod native {
    //! A host that keeps everything under one directory.

    use std::{
        collections::{HashMap, HashSet},
        path::{Path, PathBuf},
        sync::{Arc, Mutex, OnceLock},
        time::{Duration, Instant},
    };

    use dirac_protocol::{Capability, HostKind};
    use matrix_sdk::async_trait;

    use super::{Host, Stores, StoresSize};
    use crate::store_key::{StoreKey, is_sealed};

    /// A file handed to the host: its bytes, where it is on disk, or a copy
    /// on disk that is the host's to delete.
    enum Staged {
        Bytes(Vec<u8>),
        Path(PathBuf),
        /// With when it was handed over.
        Copy(PathBuf, Instant),
    }

    /// Opens an address in the system's browser.
    pub type Opener = Arc<dyn Fn(&str) -> Result<(), String> + Send + Sync>;

    /// Drops what is kept in memory of an account's media; false once it has
    /// nothing to drop from any more (`DirHost::on_media_cleared`).
    type DropMedia = Box<dyn Fn(&str) -> bool + Send + Sync>;

    pub struct DirHost {
        root: PathBuf,
        device_name: String,
        /// What the backend tells a UI it runs in (`app.hello`).
        kind: HostKind,
        proxy: Option<String>,
        idle_after: Duration,
        opener: Option<Opener>,
        closer: Option<Arc<dyn Fn() + Send + Sync>>,
        files: Mutex<HashMap<String, Staged>>,
        /// Files reserved for the backend to fill (`fill_file`).
        reserved: Mutex<HashSet<String>>,
        /// The lock on `root`, once this host holds it
        /// (`DirHost::take_root_lock`).
        root_lock: OnceLock<RootLock>,
        /// Taken while the lock on `root` is being taken.
        locking: Mutex<()>,
        /// What the values saved here are sealed with, and the stores
        /// encrypted with (`with_store_key`, `set_store_key`).
        store_key: OnceLock<StoreKey>,
        /// The media pre-fetch (`open_prefetch`).
        prefetch: OnceLock<Arc<crate::prefetch::Service>>,
        /// Data kept under the first scheme (`with_scheme_0_inside`).
        scheme_0_inside: bool,
        media_copies: Mutex<Vec<DropMedia>>,
    }

    impl DirHost {
        pub fn new(root: impl Into<PathBuf>, device_name: impl Into<String>) -> Self {
            Self {
                root: root.into(),
                device_name: device_name.into(),
                kind: HostKind::Native,
                proxy: None,
                idle_after: super::IDLE_AFTER,
                opener: None,
                closer: None,
                files: Mutex::new(HashMap::new()),
                reserved: Mutex::new(HashSet::new()),
                root_lock: OnceLock::new(),
                locking: Mutex::new(()),
                store_key: OnceLock::new(),
                prefetch: OnceLock::new(),
                scheme_0_inside: false,
                media_copies: Mutex::new(Vec::new()),
            }
        }

        /// Calls `drop_media` with each account whose stored media are
        /// deleted, for as long as it answers true.
        pub fn on_media_cleared(&self, drop_media: impl Fn(&str) -> bool + Send + Sync + 'static) {
            self.media_copies.lock().unwrap().push(Box::new(drop_media));
        }

        /// Offers the media pre-fetch from now on, its store in
        /// `media-prefetch` under the data directory, encrypted with the
        /// store key where this host has one (`prefetch::store` says what is
        /// kept how without). For a host that has its folder's lock and its
        /// key, before the backend starts on it; again does nothing.
        pub fn open_prefetch(&self) -> Result<(), String> {
            if self.prefetch.get().is_none() {
                let dir = self.root.join("media-prefetch");
                let service = crate::prefetch::Service::open(&dir, self.store_key.get())?;
                let _ = self.prefetch.set(service);
            }
            Ok(())
        }

        /// `open_prefetch` with the bookkeeping in the clear (its files still
        /// sealed with `key`), for tests where SQLite cannot encrypt.
        #[cfg(feature = "test-hooks")]
        pub fn with_prefetch_for_tests(self, key: &StoreKey) -> Result<Self, String> {
            let dir = self.root.join("media-prefetch");
            let _ = self
                .prefetch
                .set(crate::prefetch::Service::open_for_tests(&dir, key)?);
            Ok(self)
        }

        /// Encrypts everything this host keeps with `key`: the SDK's stores
        /// and the search index (`Host::store_key`), and the values it
        /// saves (`Host::save`), which it seals itself. Values saved
        /// without a key do not open with one, nor the reverse: the host's
        /// owner keeps data made with a key and data made without apart.
        pub fn with_store_key(self, key: Option<StoreKey>) -> Self {
            if let Some(key) = key {
                let _ = self.store_key.set(key);
            }
            self
        }

        /// Opens data the server kept under the first scheme, upgraded
        /// since (`store_conversion::upgrade_folder`): the SDK's stores
        /// encrypt the values inside them with the store key too, and a
        /// value saved then opens sealed under its key.
        pub fn with_scheme_0_inside(mut self, inside: bool) -> Self {
            self.scheme_0_inside = inside;
            self
        }

        /// What a value saved under `key` holds, from its `bytes` on disk,
        /// opened with `store_key`: sealed under its name on disk, or, in
        /// data kept under the first scheme, under its key.
        fn open_value(
            &self,
            store_key: &StoreKey,
            key: &str,
            bytes: &[u8],
        ) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
            let name = crate::store_conversion::value_name(key);
            match store_key.open(&name, bytes) {
                Err(_) if self.scheme_0_inside && name != key => store_key.open(key, bytes),
                opened => opened,
            }
        }

        /// Gives a host made without a store key its key, before anything
        /// reads or saves through it: a host whose key is known only once
        /// it has its folder's lock (the desktop app's, from the system's
        /// secret store). Refused once it has one.
        pub fn set_store_key(&self, key: StoreKey) -> Result<(), String> {
            self.store_key
                .set(key)
                .map_err(|_| "this host has its store key already".to_owned())
        }

        /// The folder this host keeps everything under.
        pub fn root(&self) -> &Path {
            &self.root
        }

        /// Takes the lock on the data directory (`lock_root`), unless this
        /// host holds it already, waiting up to `patience` for another
        /// process to let go of it. Once it holds it, this host is the only
        /// one that opens the stores there for as long as it lives
        /// (`Host::opens_stores_alone`). One that could not may try again
        /// later, when the other process has ended.
        pub fn take_root_lock(&self, patience: Duration) -> Result<(), String> {
            let _locking = self.locking.lock().unwrap();
            if self.root_lock.get().is_none() {
                let lock = lock_root(&self.root, patience)?;
                let _ = self.root_lock.set(lock);
            }
            Ok(())
        }

        /// Opens addresses in the system's browser this way, which makes
        /// single sign-on through a loopback address available.
        pub fn with_opener(mut self, opener: Opener) -> Self {
            self.opener = Some(opener);
            self
        }

        /// Closes the browser `with_opener` opened, where that is the app's
        /// own to close.
        pub fn with_browser_closer(mut self, closer: Arc<dyn Fn() + Send + Sync>) -> Self {
            self.closer = Some(closer);
            self
        }

        /// Tells UIs that the backend runs in this kind of host: the
        /// server, which keeps everything under a directory as the apps do,
        /// says `Bouncer`.
        pub fn with_kind(mut self, kind: HostKind) -> Self {
            self.kind = kind;
            self
        }

        /// Sends every request to a homeserver through this proxy.
        pub fn with_proxy(mut self, proxy: Option<String>) -> Self {
            self.proxy = proxy;
            self
        }

        /// Counts an account idle this long after the last input in a
        /// window that shows it ([`Host::idle_after`]).
        pub fn with_idle_after(mut self, idle_after: Duration) -> Self {
            self.idle_after = idle_after;
            self
        }

        /// Hands the host a file for a command to name by `id`.
        pub fn put_file(&self, id: impl Into<String>, data: Vec<u8>) {
            self.files
                .lock()
                .unwrap()
                .insert(id.into(), Staged::Bytes(data));
        }

        /// Reserves the file `id` for the backend to fill once
        /// (`Host::fill_file`). Taking it, filled or not, ends the
        /// reservation.
        pub fn reserve_file(&self, id: impl Into<String>) {
            self.reserved.lock().unwrap().insert(id.into());
        }

        /// Hands the host a file on disk for a command to name by `id`. It
        /// is read when the command takes it, not before.
        pub fn put_path(&self, id: impl Into<String>, path: impl Into<PathBuf>) {
            self.files
                .lock()
                .unwrap()
                .insert(id.into(), Staged::Path(path.into()));
        }

        /// Hands the host a copy of a file, made for it alone: the copy is
        /// read when the command takes it, and deleted then.
        pub fn put_copy(&self, id: impl Into<String>, path: impl Into<PathBuf>) {
            self.files
                .lock()
                .unwrap()
                .insert(id.into(), Staged::Copy(path.into(), Instant::now()));
        }

        /// Drops the file staged under `id` without reading it, as one no
        /// command will take: its bytes go at once, and a copy made for the
        /// host is deleted. A file a command took is already gone.
        pub fn discard_file(&self, id: &str) {
            self.reserved.lock().unwrap().remove(id);
            let staged = self.files.lock().unwrap().remove(id);
            if let Some(Staged::Copy(path, _)) = staged
                && let Err(error) = std::fs::remove_file(&path)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                tracing::warn!(path = %path.display(), %error, "could not delete a staged copy");
            }
        }

        /// Deletes the copies handed over at least `age` ago that no command
        /// took, as those of a page closed before it sent the command.
        pub fn forget_copies(&self, age: Duration) {
            let left: Vec<_> = self
                .files
                .lock()
                .unwrap()
                .extract_if(|_, file| matches!(file, Staged::Copy(_, at) if at.elapsed() >= age))
                .collect();
            for (id, file) in left {
                if let Staged::Copy(path, _) = file {
                    tracing::info!(%id, "no command took a staged file: deleted");
                    if let Err(error) = std::fs::remove_file(&path) {
                        tracing::warn!(path = %path.display(), %error, "could not delete a staged copy");
                    }
                }
            }
        }

        fn value_path(&self, key: &str) -> PathBuf {
            let name = crate::store_conversion::value_name(key);
            self.root.join("values").join(format!("{name}.json"))
        }
    }

    /// Whether the disk itself cannot give a file back.
    fn is_lost(error: &std::io::Error) -> bool {
        // ERROR_CRC and ERROR_FILE_CORRUPT; EIO.
        let codes: &[i32] = if cfg!(windows) { &[23, 1392] } else { &[5] };
        error
            .raw_os_error()
            .is_some_and(|code| codes.contains(&code))
    }

    async fn read_staged(path: &std::path::Path) -> Option<Vec<u8>> {
        match tokio::fs::read(path).await {
            Ok(data) => Some(data),
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "could not read a staged file");
                None
            }
        }
    }

    #[async_trait]
    impl Host for DirHost {
        fn kind(&self) -> HostKind {
            self.kind
        }

        fn capabilities(&self) -> Vec<Capability> {
            let mut capabilities = vec![Capability::MediaCache];
            if self.opener.is_some() {
                capabilities.push(Capability::SsoLoopback);
            }
            if self.prefetch.get().is_some() {
                capabilities.push(Capability::MediaPrefetch);
            }
            capabilities
        }

        fn device_name(&self) -> String {
            self.device_name.clone()
        }

        fn store_location(&self, slot: &str, stores: Stores<'_>) -> String {
            let slot = self.root.join("stores").join(slot);
            let dir = match stores {
                Stores::Legacy => slot,
                Stores::Login(name) => slot.join(name),
            };
            // The host refuses a root that is not UTF-8 (`check_root`), so
            // this is the path itself, and the one deleted.
            dir.to_string_lossy().into_owned()
        }

        async fn stores_size(&self, slot: &str) -> Option<StoresSize> {
            let dir = PathBuf::from(self.store_location(slot, Stores::Legacy));
            tokio::task::spawn_blocking(move || stores_size(&dir))
                .await
                .ok()?
        }

        async fn delete_stores(&self, slot: &str, keep: Option<Stores<'_>>) -> Result<(), String> {
            // Both from the location, the one spelling of a path.
            let dir = PathBuf::from(self.store_location(slot, Stores::Legacy));
            let kept = keep.map(|keep| PathBuf::from(self.store_location(slot, keep)));
            // The account is gone from this host: so is its pre-fetched media.
            if kept.is_none()
                && let Some(prefetch) = self.prefetch.get().cloned()
            {
                let slot = slot.to_owned();
                tokio::task::spawn_blocking(move || prefetch.forget_slot(&slot))
                    .await
                    .map_err(|e| e.to_string())??;
            }
            patiently(|| match kept.as_deref() {
                None => remove_dir(&dir),
                // A session from before logins had their own: the logins'
                // directories go.
                Some(kept) if kept == dir => remove_entries(&dir, is_login),
                Some(kept) => remove_entries(&dir, |path| path != kept),
            })
            .await
        }

        fn opens_stores_alone(&self) -> bool {
            self.root_lock.get().is_some()
        }

        async fn delete_login_stores(&self, slot: &str, stores: Stores<'_>) -> Result<(), String> {
            let dir = PathBuf::from(self.store_location(slot, stores));
            patiently(|| match stores {
                // The slot's directory itself, but for the logins' in it.
                Stores::Legacy => remove_entries(&dir, |path| !is_login(path)),
                Stores::Login(_) => remove_dir(&dir),
            })
            .await
        }

        async fn trim_login_stores(
            &self,
            slot: &str,
            stores: Stores<'_>,
            keep_keys: bool,
        ) -> Result<(), String> {
            let dir = PathBuf::from(self.store_location(slot, stores));
            let named = |path: &Path, file: &str| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    // With the journal files SQLite keeps beside it.
                    .is_some_and(|name| name.starts_with(file))
            };
            patiently(|| {
                remove_entries(&dir, |path| {
                    !(stores == Stores::Legacy && is_login(path)
                        || named(path, crate::account::search::FILE)
                        || keep_keys && named(path, CRYPTO_STORE_FILE))
                })
            })
            .await
        }

        #[cfg(test)]
        fn keeps_first_screens(&self) -> bool {
            true
        }

        #[cfg(test)]
        async fn holds_first_screen(&self, location: &str) -> Result<bool, String> {
            Ok(crate::host::first_screens::of(location).is_some())
        }

        #[cfg(test)]
        async fn write_first_screen(
            &self,
            location: &str,
            write: super::FirstScreenWrite,
        ) -> Result<(), String> {
            crate::host::first_screens::write(location, write)
        }

        #[cfg(test)]
        async fn drop_first_screen(&self, location: &str) -> Result<(), String> {
            crate::host::first_screens::drop(location);
            Ok(())
        }

        async fn load(&self, key: &str) -> Result<Option<String>, String> {
            let bytes = match std::fs::read(self.value_path(key)) {
                Ok(bytes) => bytes,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(e) => return Err(e.to_string()),
            };
            // Sealed under the file's name, which a conversion of values
            // saved in the clear knows too (`store_conversion`).
            match self.store_key.get() {
                Some(store_key) => {
                    let value = self.open_value(store_key, key, &bytes)?;
                    String::from_utf8(value.to_vec())
                        .map(Some)
                        .map_err(|e| e.to_string())
                }
                None if is_sealed(&bytes) => Err(format!(
                    "the saved value {key} is encrypted, and this host has no store key"
                )),
                None => String::from_utf8(bytes)
                    .map(Some)
                    .map_err(|e| e.to_string()),
            }
        }

        async fn save(&self, key: &str, value: &str) -> Result<(), String> {
            let path = self.value_path(key);
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
            }
            // Write beside the target and rename, so a crash never leaves a
            // half-written registry or session behind. The file reaches the
            // disk before the rename, and the rename before this returns:
            // what was saved is what the next run reads, also after a power
            // loss. A failure after the rename may have stored the value all
            // the same; the caller reads it again to know.
            let tmp = path.with_extension("tmp");
            let sealed = match self.store_key.get() {
                Some(store_key) => Some(
                    store_key.seal(&crate::store_conversion::value_name(key), value.as_bytes())?,
                ),
                None => None,
            };
            {
                use std::io::Write as _;
                let mut file = std::fs::File::create(&tmp).map_err(|e| e.to_string())?;
                file.write_all(sealed.as_deref().unwrap_or(value.as_bytes()))
                    .map_err(|e| e.to_string())?;
                file.sync_all().map_err(|e| e.to_string())?;
            }
            std::fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
            sync_dir(&path)
        }

        async fn remove(&self, key: &str) -> Result<(), String> {
            let path = self.value_path(key);
            self.discard_unsaved(key).await?;
            match std::fs::remove_file(&path) {
                Ok(()) => sync_dir(&path),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            }
        }

        async fn load_unsaved(&self, key: &str) -> Result<Option<String>, String> {
            match std::fs::read(self.value_path(key).with_extension("tmp")) {
                // A write cut short may have left anything: what is not text,
                // or does not open with the key, is nothing to take in.
                Ok(bytes) => Ok(Some(match self.store_key.get() {
                    Some(store_key) => self
                        .open_value(store_key, key, &bytes)
                        .map(|value| String::from_utf8_lossy(&value).into_owned())
                        .unwrap_or_default(),
                    None => String::from_utf8_lossy(&bytes).into_owned(),
                })),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(e) => Err(e.to_string()),
            }
        }

        async fn discard_unsaved(&self, key: &str) -> Result<(), String> {
            let tmp = self.value_path(key).with_extension("tmp");
            match std::fs::remove_file(&tmp) {
                Ok(()) => sync_dir(&tmp),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
                Err(e) => Err(e.to_string()),
            }
        }

        async fn set_aside(&self, key: &str, aside: &str) -> Result<bool, String> {
            let path = self.value_path(key);
            let readable = match std::fs::read(&path) {
                Ok(bytes) => match self.store_key.get() {
                    Some(store_key) => self
                        .open_value(store_key, key, &bytes)
                        .is_ok_and(|value| std::str::from_utf8(&value).is_ok()),
                    // An encrypted one opens where there is a key.
                    None => is_sealed(&bytes) || std::str::from_utf8(&bytes).is_ok(),
                },
                Err(error) => !is_lost(&error),
            };
            if readable {
                return Ok(false);
            }
            std::fs::rename(&path, self.value_path(aside)).map_err(|e| e.to_string())?;
            sync_dir(&path)?;
            Ok(true)
        }

        async fn take_file(&self, id: &str) -> Option<Vec<u8>> {
            self.reserved.lock().unwrap().remove(id);
            let staged = self.files.lock().unwrap().remove(id)?;
            match staged {
                Staged::Bytes(data) => Some(data),
                Staged::Path(path) => read_staged(&path).await,
                Staged::Copy(path, _) => {
                    let data = read_staged(&path).await;
                    if let Err(error) = tokio::fs::remove_file(&path).await {
                        tracing::warn!(path = %path.display(), %error, "could not delete a staged copy");
                    }
                    data
                }
            }
        }

        fn proxy(&self) -> Option<String> {
            self.proxy.clone()
        }

        fn prefetch(&self) -> Option<Arc<crate::prefetch::Service>> {
            self.prefetch.get().cloned()
        }

        fn media_cleared(&self, account: &str) {
            self.media_copies
                .lock()
                .unwrap()
                .retain(|drop_media| drop_media(account));
        }

        fn store_key(&self) -> Option<StoreKey> {
            self.store_key.get().cloned()
        }

        fn idle_after(&self) -> Duration {
            self.idle_after
        }

        fn stores_seal_values(&self) -> bool {
            self.scheme_0_inside && self.store_key.get().is_some()
        }

        async fn fill_file(&self, id: &str, data: Vec<u8>) -> Result<(), String> {
            // The reservation goes as the file comes, both under its lock:
            // a file is filled once, and only one that was reserved.
            let mut reserved = self.reserved.lock().unwrap();
            if !reserved.remove(id) {
                return Err(format!("no file {id} was reserved"));
            }
            self.files
                .lock()
                .unwrap()
                .insert(id.to_owned(), Staged::Bytes(data));
            Ok(())
        }

        fn open_url(&self, url: &str) -> Result<(), String> {
            match &self.opener {
                Some(open) => open(url),
                None => Err("this host cannot open a browser".to_owned()),
            }
        }

        fn close_browser(&self) {
            if let Some(close) = &self.closer {
                close();
            }
        }
    }

    /// Runs a deletion of stores until it succeeds, for a while. Windows
    /// does not delete a file that is open, and the SDK closes the last of
    /// a client's store files a moment after the client goes: a deletion
    /// that fails is tried again. Elsewhere an open file goes at once; a
    /// store closed late then touches only its own, deleted files, since no
    /// login opens stores where another's were (`Stores`).
    async fn patiently(delete: impl Fn() -> std::io::Result<()>) -> Result<(), String> {
        const PATIENCE: Duration = Duration::from_secs(5);
        const NAP: Duration = Duration::from_millis(100);
        let started = Instant::now();
        loop {
            match delete() {
                Ok(()) => return Ok(()),
                Err(e) if started.elapsed() >= PATIENCE => return Err(e.to_string()),
                Err(_) => tokio::time::sleep(NAP).await,
            }
        }
    }

    /// Whether `path` is the directory of a login's stores.
    fn is_login(path: &Path) -> bool {
        path.file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with(Stores::PREFIX))
    }

    /// Deletes a directory with all it holds, if it is there.
    /// Makes a change to the directory holding `path` (a file written,
    /// renamed or removed there) reach the disk. Windows has no such call:
    /// its file system commits the rename itself.
    fn sync_dir(path: &Path) -> Result<(), String> {
        #[cfg(unix)]
        if let Some(dir) = path.parent() {
            std::fs::File::open(dir)
                .and_then(|dir| dir.sync_all())
                .map_err(|e| e.to_string())?;
        }
        #[cfg(not(unix))]
        let _ = path;
        Ok(())
    }

    fn remove_dir(dir: &Path) -> std::io::Result<()> {
        match std::fs::remove_dir_all(dir) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            other => other,
        }
    }

    /// Deletes what in `dir` is `garbage`, files and directories alike.
    fn remove_entries(dir: &Path, garbage: impl Fn(&Path) -> bool) -> std::io::Result<()> {
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e),
        };
        let mut failed = None;
        for entry in entries {
            let entry = entry?;
            let path = entry.path();
            if !garbage(&path) {
                continue;
            }
            let removed = if entry.file_type()?.is_dir() {
                std::fs::remove_dir_all(&path)
            } else {
                std::fs::remove_file(&path)
            };
            match removed {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => failed = Some(e),
                _ => {}
            }
        }
        failed.map_or(Ok(()), Err)
    }

    /// Adds up the databases of a slot: the few files of its directory and of
    /// each login's in it, by their names. A login that goes meanwhile
    /// counts for nothing.
    fn stores_size(slot: &Path) -> Option<StoresSize> {
        let mut size = StoresSize::default();
        let mut logins = Vec::new();
        for entry in std::fs::read_dir(slot).ok()?.flatten() {
            if entry.path().is_dir() {
                logins.push(entry.path());
            } else {
                add_size(&mut size, &entry);
            }
        }
        for login in logins {
            for entry in std::fs::read_dir(login).into_iter().flatten().flatten() {
                add_size(&mut size, &entry);
            }
        }
        Some(size)
    }

    /// Counts a file by its name, the journal files SQLite keeps beside a
    /// database with it.
    fn add_size(size: &mut StoresSize, file: &std::fs::DirEntry) {
        let name = file.file_name();
        let name = name.to_string_lossy();
        let kind = if name.starts_with(crate::account::search::FILE) {
            &mut size.index
        } else if name.starts_with(MEDIA_STORE_FILE) {
            &mut size.media
        } else {
            &mut size.rooms
        };
        *kind += file.metadata().map_or(0, |about| about.len());
    }

    /// The lock on a data directory, held by the one process that opens or
    /// deletes the stores under it. The operating system lets go of it when
    /// the process ends, however it ends.
    #[derive(Debug)]
    pub struct RootLock {
        _file: std::fs::File,
    }

    /// The file of the SDK's crypto store among a login's stores.
    const CRYPTO_STORE_FILE: &str = "matrix-sdk-crypto.sqlite3";

    /// The file of the SDK's media cache among a login's stores.
    const MEDIA_STORE_FILE: &str = "matrix-sdk-media.sqlite3";

    /// The file in a data directory that `lock_root` locks.
    const ROOT_LOCK_FILE: &str = "stores.lock";

    /// Takes the lock on the data directory `root`, before anything opens or
    /// deletes the stores under it, and waits up to `patience` while another
    /// process holds it: an app that restarts starts its successor before it
    /// exits. Fails if the lock is still held then, by a second copy of the
    /// app on the same directory, say: a backend that could not take it does
    /// not start, rather than share the stores with the one that holds it.
    pub fn lock_root(root: &Path, patience: Duration) -> Result<RootLock, String> {
        const NAP: Duration = Duration::from_millis(50);
        let cannot = |error: std::io::Error| {
            format!("Dirac cannot lock its data in {}: {error}", root.display())
        };
        std::fs::create_dir_all(root).map_err(cannot)?;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(root.join(ROOT_LOCK_FILE))
            .map_err(cannot)?;
        let started = Instant::now();
        loop {
            match file.try_lock() {
                Ok(()) => {
                    return Ok(RootLock { _file: file });
                }
                Err(std::fs::TryLockError::WouldBlock) if started.elapsed() < patience => {
                    std::thread::sleep(NAP);
                }
                Err(std::fs::TryLockError::WouldBlock) => {
                    return Err(format!(
                        "Another copy of Dirac is using its data in {}: close it, then try again",
                        root.display()
                    ));
                }
                Err(std::fs::TryLockError::Error(error)) => return Err(cannot(error)),
            }
        }
    }

    /// Refuses a data directory whose path is not UTF-8: the SDK takes its
    /// stores' location as a string, and a path that does not survive that
    /// would be created under one name and deleted under another.
    pub fn check_root(root: &Path) -> Result<(), String> {
        match root.to_str() {
            Some(_) => Ok(()),
            None => Err(format!(
                "Dirac cannot keep its data in {}: the path is not valid UTF-8",
                root.display()
            )),
        }
    }

    #[cfg(all(test, unix))]
    mod tests {
        use std::{fs, os::unix::fs::PermissionsExt, time::Duration};

        use super::{DirHost, Host, StoreKey, Stores, StoresSize};

        #[tokio::test]
        async fn a_slot_s_size_is_that_of_its_logins_databases_by_kind() {
            let root =
                std::env::temp_dir().join(format!("dirac-host-test-{}", crate::util::random_id()));
            let host = DirHost::new(&root, "Dirac test");
            assert_eq!(host.stores_size("slot").await, None);
            let old = Stores::new_name();
            let new = Stores::new_name();
            for login in [&old, &new] {
                let dir = host.store_location("slot", Stores::Login(login));
                fs::create_dir_all(&dir).unwrap();
                for (file, bytes) in [
                    ("matrix-sdk-state.sqlite3", 1),
                    ("matrix-sdk-crypto.sqlite3", 10),
                    ("matrix-sdk-crypto.sqlite3-wal", 100),
                    ("matrix-sdk-media.sqlite3", 1_000),
                    ("search.sqlite3", 10_000),
                    ("search.sqlite3-wal", 100_000),
                ] {
                    fs::write(format!("{dir}/{file}"), vec![0; bytes]).unwrap();
                }
            }
            // What an account without names for its logins has beside them.
            let legacy = host.store_location("slot", Stores::Legacy);
            fs::write(format!("{legacy}/matrix-sdk-state.sqlite3"), [0; 7]).unwrap();
            // Another account's is its own.
            fs::create_dir_all(host.store_location("other", Stores::Login(&new))).unwrap();
            assert_eq!(
                host.stores_size("slot").await,
                Some(StoresSize {
                    rooms: 229,
                    media: 2_000,
                    index: 220_000,
                })
            );
            assert_eq!(host.stores_size("other").await, Some(StoresSize::default()));
            fs::remove_dir_all(root).unwrap();
        }

        #[tokio::test]
        async fn a_value_that_can_never_be_read_again_is_put_aside() {
            let (key, aside) = ("settings/slot", "settings-damaged/slot");
            for store_key in [None, Some(StoreKey::generate().unwrap())] {
                let root = std::env::temp_dir()
                    .join(format!("dirac-host-test-{}", crate::util::random_id()));
                let host = DirHost::new(&root, "Dirac test");
                let encrypted = store_key.is_some();
                if let Some(store_key) = store_key {
                    host.set_store_key(store_key).unwrap();
                }
                assert_eq!(host.set_aside(key, aside).await, Ok(false), "nothing there");
                host.save(key, "text").await.unwrap();
                assert_eq!(host.set_aside(key, aside).await, Ok(false));
                let file = host.value_path(key);
                // It may be readable later.
                fs::set_permissions(&file, fs::Permissions::from_mode(0o000)).unwrap();
                assert_eq!(host.set_aside(key, aside).await, Ok(false));
                fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
                let mut bytes = fs::read(&file).unwrap();
                *bytes.last_mut().unwrap() ^= 0x80;
                fs::write(&file, &bytes).unwrap();
                assert!(host.load(key).await.is_err());
                assert_eq!(host.set_aside(key, aside).await, Ok(true));
                assert_eq!(host.load(key).await, Ok(None));
                assert_eq!(fs::read(host.value_path(aside)).unwrap(), bytes);
                if encrypted {
                    // One that is encrypted opens where the key is.
                    host.save(key, "text").await.unwrap();
                    let without = DirHost::new(&root, "Dirac test");
                    assert!(without.load(key).await.is_err());
                    assert_eq!(without.set_aside(key, aside).await, Ok(false));
                    assert_eq!(host.load(key).await, Ok(Some("text".to_owned())));
                }
                fs::remove_dir_all(root).unwrap();
            }
        }

        #[tokio::test]
        async fn stores_that_cannot_go_yet_go_once_they_can() {
            let root =
                std::env::temp_dir().join(format!("dirac-host-test-{}", crate::util::random_id()));
            let stores = root.join("stores");
            fs::create_dir_all(stores.join("slot")).unwrap();
            fs::write(stores.join("slot").join("store.sqlite3"), b"x").unwrap();
            let host = DirHost::new(&root, "Dirac test");

            // Without the right to change `stores`, the slot's directory
            // cannot leave it, as an open file cannot go on Windows.
            fs::set_permissions(&stores, fs::Permissions::from_mode(0o500)).unwrap();
            let allow = {
                let stores = stores.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(500)).await;
                    fs::set_permissions(&stores, fs::Permissions::from_mode(0o700)).unwrap();
                })
            };
            let deleted = host.delete_stores("slot", None).await;
            allow.await.unwrap();
            assert_eq!(deleted, Ok(()));
            assert!(!stores.join("slot").exists());
            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[cfg(test)]
    mod root_lock {
        use std::{
            sync::Arc,
            time::{Duration, Instant},
        };

        use super::{DirHost, Host};

        /// A second opener of a data directory waits for the lock while the
        /// first holds it, and gives up once its patience is over: its host
        /// does not say it opens the stores alone, and the app does not
        /// start its backend. Tried again (Retry), it gets the lock once the
        /// first lets go.
        #[test]
        fn a_second_opener_of_a_data_directory_waits_gives_up_and_tries_again() {
            let root =
                std::env::temp_dir().join(format!("dirac-host-test-{}", crate::util::random_id()));
            let first = DirHost::new(&root, "Dirac test");
            assert!(!first.opens_stores_alone());
            first.take_root_lock(Duration::ZERO).unwrap();
            assert!(first.opens_stores_alone());
            first.take_root_lock(Duration::ZERO).expect("held already");

            let second = Arc::new(DirHost::new(&root, "Dirac test"));
            let started = Instant::now();
            assert!(
                second.take_root_lock(Duration::from_millis(300)).is_err(),
                "taken while the first holds it"
            );
            assert!(started.elapsed() >= Duration::from_millis(300));
            assert!(!second.opens_stores_alone());

            let waiting = std::thread::spawn({
                let second = second.clone();
                move || second.take_root_lock(Duration::from_secs(30))
            });
            std::thread::sleep(Duration::from_millis(200));
            assert!(!waiting.is_finished(), "waits while the first holds it");
            drop(first);
            waiting
                .join()
                .unwrap()
                .expect("taken once the first let go");
            assert!(second.opens_stores_alone());
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[cfg(test)]
    mod stores {
        use std::fs;

        use super::{DirHost, Host, Stores};

        /// Each login's stores are a directory of their own in the slot's,
        /// and deleting a slot's stores but a login's leaves exactly that
        /// login's.
        #[tokio::test]
        async fn a_slot_keeps_only_the_stores_it_is_told_to() {
            let root =
                std::env::temp_dir().join(format!("dirac-host-test-{}", crate::util::random_id()));
            let host = DirHost::new(&root, "Dirac test");
            let (old, new) = (Stores::new_name(), Stores::new_name());
            assert_ne!(old, new);
            let legacy = host.store_location("slot", Stores::Legacy);
            let old_dir = host.store_location("slot", Stores::Login(&old));
            let new_dir = host.store_location("slot", Stores::Login(&new));
            assert_ne!(old_dir, new_dir);
            for dir in [&old_dir, &new_dir] {
                fs::create_dir_all(dir).unwrap();
                fs::write(format!("{dir}/store.sqlite3"), b"x").unwrap();
            }
            // Stores of a session from before logins had their own.
            fs::write(format!("{legacy}/store.sqlite3"), b"x").unwrap();
            // Another slot's are never touched.
            let other = host.store_location("other", Stores::Login(&old));
            fs::create_dir_all(&other).unwrap();

            // A session from before keeps its files, not the logins'.
            host.delete_stores("slot", Some(Stores::Legacy))
                .await
                .unwrap();
            assert!(fs::exists(format!("{legacy}/store.sqlite3")).unwrap());
            assert!(!fs::exists(&old_dir).unwrap());
            assert!(!fs::exists(&new_dir).unwrap());

            fs::create_dir_all(&new_dir).unwrap();
            fs::write(format!("{new_dir}/store.sqlite3"), b"x").unwrap();
            host.delete_stores("slot", Some(Stores::Login(&new)))
                .await
                .unwrap();
            assert!(fs::exists(format!("{new_dir}/store.sqlite3")).unwrap());
            assert!(!fs::exists(format!("{legacy}/store.sqlite3")).unwrap());
            assert_eq!(fs::read_dir(&legacy).unwrap().count(), 1);

            // One login's alone, then those of a session from before alone.
            fs::create_dir_all(&old_dir).unwrap();
            fs::write(format!("{legacy}/store.sqlite3"), b"x").unwrap();
            host.delete_login_stores("slot", Stores::Login(&old))
                .await
                .unwrap();
            assert!(!fs::exists(&old_dir).unwrap());
            assert!(fs::exists(format!("{new_dir}/store.sqlite3")).unwrap());
            assert!(fs::exists(format!("{legacy}/store.sqlite3")).unwrap());
            host.delete_login_stores("slot", Stores::Legacy)
                .await
                .unwrap();
            assert!(!fs::exists(format!("{legacy}/store.sqlite3")).unwrap());
            assert!(fs::exists(format!("{new_dir}/store.sqlite3")).unwrap());

            host.delete_stores("slot", None).await.unwrap();
            assert!(!fs::exists(&legacy).unwrap());
            assert!(fs::exists(&other).unwrap());
            fs::remove_dir_all(&root).unwrap();
        }
    }

    #[cfg(test)]
    mod reserved {
        use super::{DirHost, Host};

        /// With a store key, the values saved are sealed on disk and read
        /// back as they were; without it, they are not read at all, nor is a
        /// value saved without the key read with it.
        #[tokio::test]
        async fn values_saved_with_a_store_key_are_sealed() {
            use std::fs;

            use crate::store_key::{StoreKey, is_sealed};
            let root = std::env::temp_dir()
                .join(format!("dirac-host-sealed-{}", crate::util::random_id()));
            let key = StoreKey::generate().unwrap();
            let host = DirHost::new(&root, "Dirac test").with_store_key(Some(key.clone()));
            host.save("session/slot", "{\"access_token\":\"secret\"}")
                .await
                .unwrap();
            let file = fs::read(root.join("values").join("session_slot.json")).unwrap();
            assert!(is_sealed(&file));
            assert!(!file.windows(6).any(|w| w == b"secret"));
            assert_eq!(
                host.load("session/slot").await.unwrap().as_deref(),
                Some("{\"access_token\":\"secret\"}")
            );
            // What a write cut short left beside it opens, or is nothing.
            fs::write(
                root.join("values").join("session_slot.tmp"),
                key.seal("session_slot", b"left").unwrap(),
            )
            .unwrap();
            assert_eq!(
                host.load_unsaved("session/slot").await.unwrap().as_deref(),
                Some("left")
            );
            fs::write(root.join("values").join("session_slot.tmp"), b"\0dirac-sea").unwrap();
            assert_eq!(
                host.load_unsaved("session/slot").await.unwrap().as_deref(),
                Some("")
            );
            let unkeyed = DirHost::new(&root, "Dirac test");
            assert!(unkeyed.load("session/slot").await.is_err());
            unkeyed.save("plain", "{}").await.unwrap();
            assert!(host.load("plain").await.is_err());
            let other = DirHost::new(&root, "Dirac test")
                .with_store_key(Some(StoreKey::generate().unwrap()));
            assert!(other.load("session/slot").await.is_err());
            fs::remove_dir_all(&root).unwrap();
        }

        /// A copy no command took is deleted once it is old; one just handed
        /// over, and a file that is not the host's own, stay.
        #[tokio::test]
        async fn a_copy_no_command_takes_is_deleted() {
            let root = std::env::temp_dir().join("dirac-host-copies-test");
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let host = DirHost::new(&root, "Dirac test");
            let (copy, own) = (root.join("copy"), root.join("own"));
            std::fs::write(&copy, b"copy").unwrap();
            std::fs::write(&own, b"own").unwrap();
            host.put_copy("copy", &copy);
            host.put_path("own", &own);
            host.forget_copies(std::time::Duration::from_secs(3600));
            assert!(copy.exists(), "deleted before a command could take it");
            host.forget_copies(std::time::Duration::ZERO);
            assert!(!copy.exists(), "a copy nobody takes stays on the disk");
            assert_eq!(host.take_file("copy").await, None);
            assert_eq!(host.take_file("own").await, Some(b"own".to_vec()));
            assert!(own.exists());
            std::fs::remove_dir_all(&root).unwrap();
        }

        /// A discarded file is gone without being read: bytes, a reservation
        /// and a copy made for the host, which is deleted; a file that is not
        /// the host's own stays on the disk.
        #[tokio::test]
        async fn a_discarded_file_is_gone() {
            let root = std::env::temp_dir().join("dirac-host-discard-test");
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(&root).unwrap();
            let host = DirHost::new(&root, "Dirac test");
            let (copy, own) = (root.join("copy"), root.join("own"));
            std::fs::write(&copy, b"copy").unwrap();
            std::fs::write(&own, b"own").unwrap();
            host.put_file("bytes", b"bytes".to_vec());
            host.put_copy("copy", &copy);
            host.put_path("own", &own);
            host.reserve_file("reserved");
            for id in ["bytes", "copy", "own", "reserved", "never staged"] {
                host.discard_file(id);
            }
            assert!(host.files.lock().unwrap().is_empty());
            assert!(host.reserved.lock().unwrap().is_empty());
            assert!(!copy.exists(), "a discarded copy stays on the disk");
            assert!(own.exists(), "a file that is not the host's own is deleted");
            assert!(host.fill_file("reserved", b"keys".to_vec()).await.is_err());
            std::fs::remove_dir_all(&root).unwrap();
        }

        /// The backend fills only a file the host reserved, once, and the
        /// file is gone once taken.
        #[tokio::test]
        async fn only_a_reserved_file_is_filled_once() {
            let root = std::env::temp_dir().join("dirac-host-reserved-test");
            let host = DirHost::new(&root, "Dirac test");
            assert!(host.fill_file("export", b"keys".to_vec()).await.is_err());
            assert_eq!(host.take_file("export").await, None);

            host.reserve_file("export");
            host.fill_file("export", b"keys".to_vec()).await.unwrap();
            assert!(
                host.fill_file("export", b"other".to_vec()).await.is_err(),
                "a file is filled once"
            );
            assert_eq!(host.take_file("export").await, Some(b"keys".to_vec()));
            assert_eq!(host.take_file("export").await, None, "taken once");

            // Taking a reserved file that was never filled ends the
            // reservation too.
            host.reserve_file("unused");
            assert_eq!(host.take_file("unused").await, None);
            assert!(host.fill_file("unused", b"keys".to_vec()).await.is_err());
        }
    }
}

/// The first screens the hosts of the unit tests keep, by location.
#[cfg(test)]
pub(crate) mod first_screens {
    use std::{
        collections::{BTreeMap, HashMap},
        sync::{LazyLock, Mutex},
    };

    use super::FirstScreenWrite;

    #[derive(Clone, Debug, Default)]
    pub(crate) struct Kept {
        pub head: String,
        pub rooms: BTreeMap<String, String>,
        pub writes: usize,
        /// The next writes fail, as on a full disk.
        pub full: bool,
    }

    static KEPT: LazyLock<Mutex<HashMap<String, Kept>>> = LazyLock::new(Default::default);

    pub(crate) fn change<T>(location: &str, change: impl FnOnce(&mut Kept) -> T) -> T {
        change(KEPT.lock().unwrap().entry(location.to_owned()).or_default())
    }

    /// The record at `location`, if there is one.
    pub(crate) fn of(location: &str) -> Option<Kept> {
        let kept = KEPT.lock().unwrap().get(location).cloned()?;
        (!kept.head.is_empty()).then_some(kept)
    }

    pub(super) fn write(location: &str, write: FirstScreenWrite) -> Result<(), String> {
        change(location, |kept| {
            if kept.full {
                return Err("no space left".to_owned());
            }
            if write.anew {
                kept.rooms.retain(|room_id, _| write.stay.contains(room_id));
            }
            for (room_id, row) in write.rooms {
                match row {
                    Some(row) => _ = kept.rooms.insert(room_id, row),
                    None => _ = kept.rooms.remove(&room_id),
                }
            }
            if let Some(head) = write.head {
                kept.head = head;
            }
            kept.writes += 1;
            Ok(())
        })
    }

    pub(super) fn drop(location: &str) {
        change(location, |kept| {
            kept.head.clear();
            kept.rooms.clear();
        });
    }
}

#[cfg(test)]
pub(crate) mod flaky {
    //! A host for unit tests whose writes and deletions fail on demand.

    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };

    use dirac_protocol::{Capability, HostKind};
    use matrix_sdk::async_trait;

    use super::{Host, MediaSession, Stores, native::DirHost};

    type MediaSessionHold = (
        tokio::sync::oneshot::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    );

    pub(crate) struct FlakyHost {
        pub hold_next_media_session: std::sync::Mutex<Option<MediaSessionHold>>,
        pub inner: DirHost,
        /// Saving the value of a key that starts with this fails, but for
        /// the first `pass_saves` such saves.
        pub fail_save: std::sync::Mutex<Option<String>>,
        pub pass_saves: std::sync::atomic::AtomicUsize,
        /// Saving the value of a key that starts with this stores it, and
        /// then fails all the same: a rename or a sync that failed late.
        pub fail_after_save: std::sync::Mutex<Option<String>>,
        /// Deleting stores that are there fails.
        pub fail_delete: AtomicBool,
        /// Deleting the stores never finishes, as a browser's can hang.
        pub hang_delete: AtomicBool,
        /// Acts as a backend that cannot prove it runs its slots alone.
        pub shared: AtomicBool,
        /// Saving the value of a key that starts with this waits for
        /// `Gate::open`, and then lands even when its caller stopped
        /// waiting, as a browser's write does once begun.
        pub gate_save: std::sync::Mutex<Option<(String, Arc<Gate>)>>,
        /// Each deletion of stores, "login" when the slot's search index
        /// goes with them, "sign-in" when it is kept.
        pub deletions: std::sync::Mutex<Vec<&'static str>>,
        /// Handing the media route a token waits for `Gate::open`.
        pub gate_media: std::sync::Mutex<Option<Arc<Gate>>>,
        /// The media route's token, by slot.
        pub media: std::sync::Mutex<std::collections::HashMap<String, (String, String)>>,
        dir: std::path::PathBuf,
    }

    /// Holds a save until opened, and tells when one arrived and landed.
    pub(crate) struct Gate {
        pub arrived: tokio::sync::Notify,
        pub open: tokio::sync::Semaphore,
        pub landed: tokio::sync::Notify,
    }

    impl Default for Gate {
        fn default() -> Self {
            Self {
                arrived: Default::default(),
                open: tokio::sync::Semaphore::new(0),
                landed: Default::default(),
            }
        }
    }

    impl FlakyHost {
        pub fn new(dir: &std::path::Path) -> Arc<Self> {
            Arc::new(Self {
                hold_next_media_session: Default::default(),
                inner: DirHost::new(dir, "Dirac test"),
                fail_save: Default::default(),
                pass_saves: Default::default(),
                fail_after_save: Default::default(),
                fail_delete: AtomicBool::new(false),
                hang_delete: AtomicBool::new(false),
                shared: AtomicBool::new(false),
                gate_save: Default::default(),
                gate_media: Default::default(),
                deletions: Default::default(),
                media: Default::default(),
                dir: dir.to_owned(),
            })
        }

        /// Holds the saves of keys starting with `prefix` (see `gate_save`).
        pub fn gate_saving(&self, prefix: &str) -> Arc<Gate> {
            let gate = Arc::new(Gate::default());
            *self.gate_save.lock().unwrap() = Some((prefix.to_owned(), gate.clone()));
            gate
        }

        /// Holds handing the media route a token (see `gate_media`).
        pub fn gate_media(&self) -> Arc<Gate> {
            let gate = Arc::new(Gate::default());
            *self.gate_media.lock().unwrap() = Some(gate.clone());
            gate
        }

        pub fn fail_saving(&self, prefix: Option<&str>) {
            self.fail_saving_after(prefix, 0);
        }

        /// Fails the saves `fail_saving` fails once `passed` of them went.
        pub fn fail_saving_after(&self, prefix: Option<&str>, passed: usize) {
            self.pass_saves.store(passed, Ordering::SeqCst);
            *self.fail_save.lock().unwrap() = prefix.map(str::to_owned);
        }

        pub fn fail_after_saving(&self, prefix: Option<&str>) {
            *self.fail_after_save.lock().unwrap() = prefix.map(str::to_owned);
        }

        pub fn fail_deleting(&self, fail: bool) {
            self.fail_delete.store(fail, Ordering::SeqCst);
        }

        pub fn hang_deleting(&self, hang: bool) {
            self.hang_delete.store(hang, Ordering::SeqCst);
        }

        pub fn share_slots(&self, shared: bool) {
            self.shared.store(shared, Ordering::SeqCst);
        }
    }

    #[async_trait]
    impl Host for FlakyHost {
        fn kind(&self) -> HostKind {
            self.inner.kind()
        }

        fn capabilities(&self) -> Vec<Capability> {
            self.inner.capabilities()
        }

        fn device_name(&self) -> String {
            self.inner.device_name()
        }

        fn store_location(&self, slot: &str, stores: Stores<'_>) -> String {
            self.inner.store_location(slot, stores)
        }

        async fn delete_stores(&self, slot: &str, keep: Option<Stores<'_>>) -> Result<(), String> {
            // As a store that is still open would: only where there is one.
            let held =
                std::path::Path::new(&self.inner.store_location(slot, Stores::Legacy)).exists();
            if held && self.fail_delete.load(Ordering::SeqCst) {
                return Err("the stores are still open".to_owned());
            }
            if self.hang_delete.load(Ordering::SeqCst) {
                std::future::pending::<()>().await;
            }
            self.inner.delete_stores(slot, keep).await
        }

        async fn delete_login_stores(&self, slot: &str, stores: Stores<'_>) -> Result<(), String> {
            let held = std::path::Path::new(&self.inner.store_location(slot, stores)).exists();
            if held && self.fail_delete.load(Ordering::SeqCst) {
                return Err("the stores are still open".to_owned());
            }
            self.deletions.lock().unwrap().push("login");
            self.inner.delete_login_stores(slot, stores).await
        }

        async fn delete_sign_in_stores(
            &self,
            slot: &str,
            stores: Stores<'_>,
        ) -> Result<(), String> {
            self.deletions.lock().unwrap().push("sign-in");
            let held = std::path::Path::new(&self.inner.store_location(slot, stores)).exists();
            if held && self.fail_delete.load(Ordering::SeqCst) {
                return Err("the stores are still open".to_owned());
            }
            self.inner.delete_sign_in_stores(slot, stores).await
        }

        async fn trim_login_stores(
            &self,
            slot: &str,
            stores: Stores<'_>,
            keep_keys: bool,
        ) -> Result<(), String> {
            self.deletions
                .lock()
                .unwrap()
                .push(if keep_keys { "trim" } else { "keys" });
            let held = std::path::Path::new(&self.inner.store_location(slot, stores)).exists();
            if held && self.fail_delete.load(Ordering::SeqCst) {
                return Err("the stores are still open".to_owned());
            }
            self.inner.trim_login_stores(slot, stores, keep_keys).await
        }

        fn runs_slots_alone(&self) -> bool {
            !self.shared.load(Ordering::SeqCst)
        }

        async fn load(&self, key: &str) -> Result<Option<String>, String> {
            self.inner.load(key).await
        }

        async fn save(&self, key: &str, value: &str) -> Result<(), String> {
            let gated = self.gate_save.lock().unwrap().clone();
            if let Some((prefix, gate)) = gated
                && key.starts_with(&prefix)
            {
                let (dir, key, value) = (self.dir.clone(), key.to_owned(), value.to_owned());
                let (done, saved) = tokio::sync::oneshot::channel();
                tokio::spawn(async move {
                    gate.arrived.notify_one();
                    let _open = gate.open.acquire().await;
                    let result = DirHost::new(&dir, "Dirac test").save(&key, &value).await;
                    gate.landed.notify_one();
                    let _ = done.send(result);
                });
                return saved.await.unwrap_or_else(|_| Err("gone".to_owned()));
            }
            let failing = self.fail_save.lock().unwrap().clone();
            if failing.is_some_and(|prefix| key.starts_with(&prefix))
                && self
                    .pass_saves
                    .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                    .is_err()
            {
                return Err("the disk is full".to_owned());
            }
            self.inner.save(key, value).await?;
            let late = self.fail_after_save.lock().unwrap().clone();
            if late.is_some_and(|prefix| key.starts_with(&prefix)) {
                return Err("the directory could not be synced".to_owned());
            }
            Ok(())
        }

        async fn remove(&self, key: &str) -> Result<(), String> {
            self.inner.remove(key).await
        }

        async fn load_unsaved(&self, key: &str) -> Result<Option<String>, String> {
            self.inner.load_unsaved(key).await
        }

        async fn discard_unsaved(&self, key: &str) -> Result<(), String> {
            self.inner.discard_unsaved(key).await
        }

        async fn set_aside(&self, key: &str, aside: &str) -> Result<bool, String> {
            self.inner.set_aside(key, aside).await
        }

        async fn set_media_session(
            &self,
            slot: &str,
            sign_in: Option<&str>,
            session: Option<MediaSession>,
        ) -> Result<(), String> {
            if session.is_some() {
                let hold = self.hold_next_media_session.lock().unwrap().take();
                if let Some((reached, release)) = hold {
                    let _ = reached.send(());
                    let _ = release.await;
                }
            }
            let gated = self.gate_media.lock().unwrap().clone();
            if let Some(gate) = gated
                && session.is_some()
            {
                gate.arrived.notify_one();
                let _open = gate.open.acquire().await;
            }
            {
                let mut media = self.media.lock().unwrap();
                match &session {
                    Some(session) => {
                        media.insert(
                            slot.to_owned(),
                            (session.sign_in.clone(), session.access_token.clone()),
                        );
                    }
                    None => {
                        if media
                            .get(slot)
                            .is_some_and(|(own, _)| sign_in.is_none_or(|s| s == own))
                        {
                            media.remove(slot);
                        }
                    }
                };
            }
            self.inner.set_media_session(slot, sign_in, session).await
        }
    }
}
