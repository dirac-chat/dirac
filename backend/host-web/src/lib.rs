//! The web host: the backend compiled to WebAssembly, running in workers.
//!
//! Two backends on one IndexedDB database are unsafe, so every tab shares
//! the same workers. One *hub* worker owns the account registry and serves
//! the app-level commands and the `accounts` stream. Each account runs in a
//! worker of its own, named by the account's slot, so accounts sync on
//! separate threads and a crash stays within one account. The tab routes
//! each message to the right worker.
//!
//! Workers cannot reach each other directly; they talk over a
//! `BroadcastChannel`: accounts report their summary to the hub, and the hub
//! tells an account to wipe itself when it is removed.

#![cfg(target_family = "wasm")]
#![allow(clippy::arc_with_non_send_sync)]

use std::{cell::RefCell, collections::HashMap, rc::Rc, sync::Arc, time::Duration};

use dirac_core::{
    AccountBackend, AppBackend, Connection, Emitter, Host, MediaSession,
    account::{Claim, Claims, Cleanup, CleanupOp, DeletionChange, erase, located},
    app::pending_key,
    conn::{Beat, watched},
    host::{Change, FirstScreenWrite, IndexFailure, Stores, Update},
};
use dirac_index::model::{Op, Reply};
use dirac_protocol::{
    AccountsBeginLogin, AccountsRemove, AccountsReorder, AccountsSetActive, AccountsSetLabel,
    AppDismissRetired, AppDismissSessionsLeft, AppGetState, AppHello, BackendError, Capability,
    Command, Down, ErrorCode, HostKind, Request, Scope, Subscribe, Up,
    accounts::{AccountSummary, BeginLogin, RemoveParams, Removed, SessionLeft},
    search::IndexUnavailable,
};
use futures_util::{
    future::{Either, select},
    pin_mut,
};
use matrix_sdk::{async_trait, executor::spawn, sleep::sleep};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::oneshot;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/glue.js")]
extern "C" {
    #[wasm_bindgen(js_name = kvGet, catch)]
    async fn kv_get(key: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name = kvSet, catch)]
    async fn kv_set(key: &str, value: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = kvRemove, catch)]
    async fn kv_remove(key: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = kvUpdate, catch)]
    async fn kv_update(key: &str, change: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = deleteDatabases, catch)]
    async fn delete_databases(base: &str, keep: Vec<String>, only: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = firstScreenWrite, catch)]
    async fn first_screen_write(
        location: &str,
        anew: bool,
        stay: Vec<String>,
        head: Option<&str>,
        rooms: js_sys::Array,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = firstScreenName)]
    fn first_screen_name(location: &str) -> String;
    #[wasm_bindgen(js_name = mediaSessionSet, catch)]
    async fn media_session_set(
        slot: &str,
        sign_in: &str,
        base_url: &str,
        access_token: &str,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = mediaSessionRemove, catch)]
    async fn media_session_remove(slot: &str, sign_in: Option<&str>) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = pbkdf2Sha512, catch)]
    async fn pbkdf2_sha512(passphrase: &str, salt: &[u8], rounds: u32) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name = openBus)]
    fn open_bus(name: &str, on_message: &js_sys::Function) -> JsValue;
    #[wasm_bindgen(js_name = postBus)]
    fn post_bus(channel: &JsValue, message: JsValue);
    #[wasm_bindgen(js_name = closeBus)]
    fn close_bus(channel: &JsValue);
    #[wasm_bindgen(js_name = storeUpgraded)]
    fn store_upgraded(name: &str);
    #[wasm_bindgen(js_name = waitForLock)]
    fn wait_for_lock(name: &str, granted: &js_sys::Function) -> JsValue;
    #[wasm_bindgen(js_name = tryLock)]
    async fn try_lock(name: &str) -> JsValue;
    #[wasm_bindgen(js_name = databaseExists, catch)]
    async fn database_exists(name: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name = storedSlots, catch)]
    async fn stored_slots() -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name = deletesSettled)]
    async fn deletes_settled() -> JsValue;
    #[wasm_bindgen(js_name = indexAttach)]
    fn index_attach(port: JsValue);
    #[wasm_bindgen(js_name = indexDetach)]
    fn index_detach();
    #[wasm_bindgen(js_name = indexFail)]
    fn index_fail();
    #[wasm_bindgen(js_name = indexRequest, catch)]
    async fn index_request(location: &str, dir: &str, op: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name = indexReset, catch)]
    async fn index_reset(dir: &str, lock: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = indexAbandonSlot, catch)]
    async fn index_abandon_slot(slot: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = retrySearchCleanup)]
    fn retry_search_cleanup(slot: &str);

}

/// Takes the port to this account's search index, in the dedicated worker a
/// tab started for it (see `web/src/backend/indexWorker.ts`).
#[wasm_bindgen(js_name = attachIndex)]
pub fn attach_index(port: JsValue) {
    index_attach(port);
    index_moved();
}

/// Counts the times this account's index came or went (`attachIndex`,
/// `detachIndex`, `failIndex`): the index's state is read again each time.
static INDEX_EVENTS: std::sync::LazyLock<tokio::sync::watch::Sender<u64>> =
    std::sync::LazyLock::new(|| tokio::sync::watch::channel(0).0);

fn index_moved() {
    INDEX_EVENTS.send_modify(|events| *events = events.wrapping_add(1));
}

/// The tab ended this account's index worker and starts another.
#[wasm_bindgen(js_name = detachIndex)]
pub fn detach_index() {
    index_detach();
    index_moved();
}

/// The tab ended the third index worker in a row that never opened the
/// index: it fails here, and every request is told so.
#[wasm_bindgen(js_name = failIndex)]
pub fn fail_index() {
    index_fail();
    index_moved();
}

/// Why the index worker could not answer, from its error message.
fn index_failure(message: String) -> IndexFailure {
    match message.strip_prefix("unavailable:") {
        Some("noStorage") => IndexFailure::Unavailable(IndexUnavailable::NoStorage),
        Some("opening") => IndexFailure::Unavailable(IndexUnavailable::Opening),
        Some("unreadable") => IndexFailure::Unavailable(IndexUnavailable::Unreadable),
        Some("newer") => IndexFailure::Unavailable(IndexUnavailable::Newer),
        Some("busy") => IndexFailure::Unavailable(IndexUnavailable::Busy),
        Some(_) => IndexFailure::Unavailable(IndexUnavailable::Failed),
        None => IndexFailure::Failed(message),
    }
}

/// A wait for the Web Lock a worker holds for as long as it runs, and then
/// the lock itself. Dropping it lets the lock go, or stops the wait.
struct WorkerLock {
    stop: js_sys::Function,
    granted: Option<oneshot::Receiver<()>>,
    _on_granted: Closure<dyn FnMut()>,
}

impl WorkerLock {
    /// Starts waiting for the lock of the worker that runs `name`. None
    /// where the browser has no Web Locks.
    fn wait(name: &str) -> Option<Self> {
        let (tx, granted) = oneshot::channel();
        let mut tx = Some(tx);
        let on_granted = Closure::<dyn FnMut()>::new(move || {
            if let Some(tx) = tx.take() {
                let _ = tx.send(());
            }
        });
        let stop = wait_for_lock(
            &format!("dirac-worker:{name}"),
            on_granted.as_ref().unchecked_ref(),
        );
        Some(Self {
            stop: stop.dyn_into().ok()?,
            granted: Some(granted),
            _on_granted: on_granted,
        })
    }

    /// Resolves once the lock is held.
    async fn granted(&mut self) {
        if let Some(granted) = self.granted.take() {
            // The sender lives as long as `self`.
            let _ = granted.await;
        }
    }
}

impl Drop for WorkerLock {
    fn drop(&mut self) {
        let _ = self.stop.call0(&JsValue::NULL);
    }
}

/// The bus of one build of the app. Workers of another build, which tabs
/// of another version start, never hear this one: their messages may not
/// mean the same.
fn bus_name(build: &str) -> String {
    format!("dirac-backend:{build}")
}
/// The directory of the search index of the login whose stores are at
/// `location`, in the origin's private file system: the one
/// `dirac-index-web` keeps it in.
fn index_directory(location: &str) -> String {
    dirac_index::web_directory(location)
}

/// The name of the hub worker. Account workers are named by `ACCOUNT_PREFIX`
/// and their slot.
const HUB: &str = "dirac-hub";
const ACCOUNT_PREFIX: &str = "dirac-account-";
/// Where the browser has no Web Locks: how long the hub waits for an
/// account's worker to say it is wiping itself. Nothing then proves that no
/// worker runs the account, so the hub does not delete its data itself: the
/// removal fails, and the account stays listed.
const WIPE_PATIENCE: Duration = Duration::from_secs(5);
/// How long a worker that is wiping its account may take: ending the
/// session on a slow homeserver, and deleting the stores. Also how long the
/// hub waits for an account's worker to take the wipe up, or to stop.
const WIPING_PATIENCE: Duration = Duration::from_secs(180);

fn js_error(error: JsValue) -> String {
    error
        .as_string()
        .or_else(|| {
            js_sys::Reflect::get(&error, &"message".into())
                .ok()
                .and_then(|m| m.as_string())
        })
        .unwrap_or_else(|| format!("{error:?}"))
}

fn to_js<T: Serialize>(value: &T) -> JsValue {
    // Plain objects and arrays, as `JSON.parse` would give.
    serde_json::to_string(value)
        .ok()
        .and_then(|json| js_sys::JSON::parse(&json).ok())
        .unwrap_or(JsValue::NULL)
}

fn from_js<T: serde::de::DeserializeOwned>(value: JsValue) -> Option<T> {
    let json = js_sys::JSON::stringify(&value).ok()?.as_string()?;
    serde_json::from_str(&json).ok()
}

#[derive(Default)]
struct WebHost {
    /// Files a tab handed over, until a command takes them.
    files: RefCell<HashMap<String, Vec<u8>>>,
    /// Set once the worker stops for a newer version of the app: from then
    /// on nothing this worker still has under way writes or deletes
    /// anything, since the newer one may already use it.
    fenced: std::cell::Cell<bool>,
    /// Writes and deletions under way, which the worker lets finish before
    /// it lets go of its lock.
    writing: std::cell::Cell<u32>,
    idle: tokio::sync::Notify,
    /// Whether this worker provably runs its account alone
    /// (`Host::runs_slots_alone`).
    alone: bool,
    /// Whether the worker runs under its Web Lock, which also keeps another
    /// build's worker of the same name from running at the same time
    /// (`Host::fences_store_writers`). The worker takes it whenever the
    /// browser has Web Locks (`takeOver` in worker.ts).
    locked: bool,
}

/// Counts one write under way for as long as it lives, even one whose
/// future is dropped part way.
struct Writing<'a>(&'a WebHost);

impl Drop for Writing<'_> {
    fn drop(&mut self) {
        let left = self.0.writing.get() - 1;
        self.0.writing.set(left);
        if left == 0 {
            self.0.idle.notify_waiters();
        }
    }
}

impl WebHost {
    /// The SDK names the databases of the stores at a location after it:
    /// the location itself (the state store's own), and the location,
    /// `::` and a store's name for the others. The stores of a session from
    /// before each login had its own are at `dirac-<slot>`, those of a
    /// login at `dirac-<slot>:<name>`.
    fn store_prefix(slot: &str) -> String {
        format!("dirac-{slot}")
    }

    /// Runs a write, unless the worker has stopped.
    async fn write<T>(
        &self,
        write: impl std::future::Future<Output = Result<T, JsValue>>,
    ) -> Result<T, String> {
        if self.fenced.get() {
            return Err("this version of Dirac stopped for a newer one".to_owned());
        }
        self.writing.set(self.writing.get() + 1);
        let _writing = Writing(self);
        write.await.map_err(js_error)
    }

    /// Lets no write start from here on, and waits for those under way,
    /// and for every deletion this worker asked for to finish in the
    /// browser: one whose caller stopped waiting still keeps the database
    /// from opening. There is no time limit: the worker keeps its lock
    /// until then, and a newer version waiting for that lock tells its
    /// tabs, after its own patience, that an older one keeps it from
    /// starting (see `web/src/backend/worker.ts`).
    async fn fence(&self) {
        self.fenced.set(true);
        loop {
            let idle = self.idle.notified();
            if self.writing.get() == 0 {
                break;
            }
            idle.await;
        }
        deletes_settled().await;
    }
}

#[async_trait(?Send)]
impl Host for WebHost {
    fn kind(&self) -> HostKind {
        HostKind::Web
    }

    fn capabilities(&self) -> Vec<Capability> {
        Vec::new()
    }

    fn device_name(&self) -> String {
        "Dirac Web".to_owned()
    }

    fn store_location(&self, slot: &str, stores: Stores<'_>) -> String {
        match stores {
            Stores::Legacy => Self::store_prefix(slot),
            Stores::Login(name) => format!("{}:{name}", Self::store_prefix(slot)),
        }
    }

    fn keeps_search_index(&self) -> bool {
        true
    }

    fn search_index_events(&self, _location: &str) -> Option<tokio::sync::watch::Receiver<u64>> {
        Some(INDEX_EVENTS.subscribe())
    }

    async fn search_index(&self, location: &str, op: Op) -> Result<Reply, IndexFailure> {
        let op = serde_json::to_string(&op).map_err(|e| IndexFailure::Failed(e.to_string()))?;
        let reply = index_request(location, &index_directory(location), &op)
            .await
            .map_err(|error| index_failure(js_error(error)))?;
        serde_json::from_str(&reply.as_string().unwrap_or_default())
            .map_err(|e| IndexFailure::Failed(e.to_string()))
    }

    async fn delete_stores(&self, slot: &str, keep: Option<Stores<'_>>) -> Result<(), String> {
        let kept = keep.map(|keep| self.store_location(slot, keep));
        self.write(delete_databases(
            &Self::store_prefix(slot),
            kept.into_iter().collect(),
            false,
        ))
        .await?;
        retry_search_cleanup(slot);
        Ok(())
    }

    async fn delete_login_stores(&self, slot: &str, stores: Stores<'_>) -> Result<(), String> {
        self.write(delete_databases(
            &self.store_location(slot, stores),
            Vec::new(),
            true,
        ))
        .await
    }

    async fn trim_login_stores(
        &self,
        slot: &str,
        stores: Stores<'_>,
        keep_keys: bool,
    ) -> Result<(), String> {
        // The search index is not among the databases: it stays.
        let location = self.store_location(slot, stores);
        let kept = if keep_keys {
            // The SDK's crypto store is these two databases.
            vec![
                format!("{location}::matrix-sdk-crypto"),
                format!("{location}::matrix-sdk-crypto-meta"),
            ]
        } else {
            Vec::new()
        };
        self.write(delete_databases(&location, kept, true)).await
    }

    async fn holds_state_store(&self, slot: &str, stores: Stores<'_>) -> Result<bool, String> {
        let location = self.store_location(slot, stores);
        database_exists(&format!("{location}::matrix-sdk-state"))
            .await
            .map(|held| held.as_bool() == Some(true))
            .map_err(js_error)
    }

    async fn holds_crypto_store(&self, slot: &str, stores: Stores<'_>) -> Result<bool, String> {
        let location = self.store_location(slot, stores);
        database_exists(&format!("{location}::matrix-sdk-crypto"))
            .await
            .map(|held| held.as_bool() == Some(true))
            .map_err(js_error)
    }

    fn keeps_first_screens(&self) -> bool {
        true
    }

    async fn holds_first_screen(&self, location: &str) -> Result<bool, String> {
        database_exists(&first_screen_name(location))
            .await
            .map(|held| held.as_bool() == Some(true))
            .map_err(js_error)
    }

    async fn write_first_screen(
        &self,
        location: &str,
        write: FirstScreenWrite,
    ) -> Result<(), String> {
        let rooms = js_sys::Array::new();
        for (room_id, row) in write.rooms {
            let row = row.map_or(JsValue::NULL, JsValue::from);
            rooms.push(&js_sys::Array::of2(&JsValue::from(room_id), &row));
        }
        self.write(first_screen_write(
            location,
            write.anew,
            write.stay,
            write.head.as_deref(),
            rooms,
        ))
        .await
    }

    async fn drop_first_screen(&self, location: &str) -> Result<(), String> {
        self.write(delete_databases(
            &first_screen_name(location),
            Vec::new(),
            true,
        ))
        .await
    }

    fn runs_slots_alone(&self) -> bool {
        self.alone
    }

    fn fences_store_writers(&self) -> bool {
        self.alone && self.locked
    }

    async fn clear_search_index(&self, location: &str) -> Result<(), IndexFailure> {
        let dir = index_directory(location);
        self.write(index_reset(&dir, &dirac_index::web_lock(&dir)))
            .await
            .map_err(index_failure)
    }

    async fn load(&self, key: &str) -> Result<Option<String>, String> {
        kv_get(key)
            .await
            .map(|value| value.as_string())
            .map_err(js_error)
    }

    async fn save(&self, key: &str, value: &str) -> Result<(), String> {
        self.write(kv_set(key, value)).await
    }

    async fn remove(&self, key: &str) -> Result<(), String> {
        self.write(kv_remove(key)).await
    }

    async fn update(&self, key: &str, change: Change) -> Result<(), String> {
        // Called once, inside the transaction, with what is stored.
        let change = Closure::once_into_js(move |stored: Option<String>| -> JsValue {
            match change(stored) {
                Update::Keep => JsValue::UNDEFINED,
                Update::Set(value) => JsValue::from(value),
                Update::Remove => JsValue::NULL,
            }
        });
        self.write(kv_update(key, change)).await
    }

    async fn set_media_session(
        &self,
        slot: &str,
        sign_in: Option<&str>,
        session: Option<MediaSession>,
    ) -> Result<(), String> {
        // The service worker reads these and adds the token to media
        // requests, so pages load media by plain address.
        self.write(async {
            match session {
                Some(session) => {
                    media_session_set(
                        slot,
                        &session.sign_in,
                        &session.homeserver,
                        &session.access_token,
                    )
                    .await
                }
                None => media_session_remove(slot, sign_in).await,
            }
        })
        .await
    }

    async fn take_file(&self, id: &str) -> Option<Vec<u8>> {
        self.files.borrow_mut().remove(id)
    }

    fn derives_key_exports(&self) -> bool {
        true
    }

    async fn pbkdf2_sha512(
        &self,
        passphrase: &str,
        salt: &[u8],
        rounds: u32,
    ) -> Result<Vec<u8>, String> {
        let bits = pbkdf2_sha512(passphrase, salt, rounds)
            .await
            .map_err(js_error)?;
        Ok(js_sys::Uint8Array::new(&bits).to_vec())
    }
}

/// What the workers tell each other.
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Bus {
    /// The hub started: accounts announce themselves again.
    Hello,
    /// An account's current summary.
    Summary {
        summary: AccountSummary,
    },
    /// The hub removes an account; its worker wipes itself.
    Wipe {
        slot: String,
    },
    /// The account's worker took the `Wipe` up.
    Wiping {
        slot: String,
    },
    /// How the wipe went: the account is kept if it failed.
    Wiped {
        slot: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<BackendError>,
        #[serde(default)]
        session_ended: bool,
    },
    InstallTakeover {
        takeover: dirac_core::app::Takeover,
    },
    TakeoverInstalled {
        slot: String,
        sign_in: String,
        error: Option<BackendError>,
    },
    /// An account asks the hub to record which user it is signed in as,
    /// for one login.
    Claim {
        slot: String,
        nonce: u32,
        user_id: String,
        attempt: String,
    },
    /// An account gives its user up: that login's claim only, with an
    /// attempt.
    Release {
        slot: String,
        nonce: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attempt: Option<String>,
    },
    /// An account records the cleanup of its sign-in before anything of it
    /// changes (`Claims::begin_cleanup`).
    BeginCleanup {
        slot: String,
        nonce: u32,
        cleanup: Cleanup,
    },
    /// An account finished the cleanup of its sign-in
    /// (`Claims::finish_cleanup`).
    FinishCleanup {
        slot: String,
        nonce: u32,
        cleanup: Cleanup,
    },
    /// An account did its part of a recorded cleanup, and nothing of it
    /// runs until a removal finishes it (`Claims::cleanup_stopped`).
    CleanupStopped {
        slot: String,
    },
    /// An account records a change to the deletion of its sign-in on its
    /// homeserver (`Claims::deletion`); the hub answers with `Cleaning`.
    Deletion {
        slot: String,
        nonce: u32,
        change: DeletionChange,
    },
    /// The hub's answer to `BeginCleanup` (with the cleanup in force) or
    /// `FinishCleanup`.
    Cleaning {
        slot: String,
        nonce: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<BackendError>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cleanup: Option<Cleanup>,
    },
    /// The hub's answer to `Claim` or `Release`. `existing` when another
    /// account is the user and the login switches to it: then nothing was
    /// recorded.
    Claimed {
        slot: String,
        nonce: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<BackendError>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        existing: Option<Existing>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        recovery: Option<dirac_protocol::accounts::ResumeLogin>,
    },
}

/// The account a login switches to, as `Bus::Claimed` names it.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Existing {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    device_id: Option<String>,
}

impl Bus {
    /// The hub's answer to a claim or a release.
    fn claimed(slot: String, nonce: u32, answer: Result<Claim, BackendError>) -> Self {
        let (error, existing, recovery) = match answer {
            Ok(Claim::Made) => (None, None, None),
            Ok(Claim::RecoveryStaged(recovery)) => (None, None, Some(recovery)),
            Ok(Claim::Existing { device_id }) => (None, Some(Existing { device_id }), None),
            Err(error) => (Some(error), None, None),
        };
        Bus::Claimed {
            slot,
            nonce,
            error,
            existing,
            recovery,
        }
    }
}

/// How long an account waits for the hub to answer a claim.
const CLAIM_PATIENCE: Duration = Duration::from_secs(10);

/// What the hub answered an account.
enum Answer {
    Claim(Claim),
    Cleanup(Option<Cleanup>),
}

/// An account's claims, made through the hub, which keeps the registry.
struct BusClaims {
    channel: RefCell<std::rc::Weak<Channel>>,
    next: std::cell::Cell<u32>,
    waiting: RefCell<HashMap<u32, oneshot::Sender<Result<Answer, BackendError>>>>,
}

impl BusClaims {
    async fn ask(&self, message: impl FnOnce(u32) -> Bus) -> Result<Answer, BackendError> {
        let nonce = self.next.get();
        self.next.set(nonce.wrapping_add(1));
        let (answer, answered) = oneshot::channel();
        self.waiting.borrow_mut().insert(nonce, answer);
        match self.channel.borrow().upgrade() {
            Some(channel) => channel.post(&message(nonce)),
            None => return Err(BackendError::internal("the account's worker is closing")),
        }
        let timeout = sleep(CLAIM_PATIENCE);
        pin_mut!(answered, timeout);
        match select(answered, timeout).await {
            Either::Left((Ok(answer), _)) => answer,
            Either::Left((Err(_), _)) | Either::Right(_) => {
                self.waiting.borrow_mut().remove(&nonce);
                Err(BackendError::internal(
                    "the account registry did not answer",
                ))
            }
        }
    }

    fn answered(&self, nonce: u32, answer: Result<Answer, BackendError>) {
        if let Some(waiting) = self.waiting.borrow_mut().remove(&nonce) {
            let _ = waiting.send(answer);
        }
    }
}

#[async_trait(?Send)]
impl Claims for BusClaims {
    async fn claim(&self, slot: &str, user_id: &str, attempt: &str) -> Result<Claim, BackendError> {
        // A claim the hub records after this stopped waiting is given up by
        // the account, by its attempt (see `Inner::start_session`).
        match self
            .ask(|nonce| Bus::Claim {
                slot: slot.to_owned(),
                nonce,
                user_id: user_id.to_owned(),
                attempt: attempt.to_owned(),
            })
            .await?
        {
            Answer::Claim(claim) => Ok(claim),
            Answer::Cleanup(_) => Err(BackendError::internal("the hub answered something else")),
        }
    }

    async fn release(&self, slot: &str, attempt: Option<&str>) -> Result<(), BackendError> {
        self.ask(|nonce| Bus::Release {
            slot: slot.to_owned(),
            nonce,
            attempt: attempt.map(str::to_owned),
        })
        .await
        .map(|_| ())
    }

    async fn begin_cleanup(&self, slot: &str, cleanup: Cleanup) -> Result<Cleanup, BackendError> {
        match self
            .ask(|nonce| Bus::BeginCleanup {
                slot: slot.to_owned(),
                nonce,
                cleanup,
            })
            .await?
        {
            Answer::Cleanup(Some(cleanup)) => Ok(cleanup),
            _ => Err(BackendError::internal("the hub answered something else")),
        }
    }

    async fn finish_cleanup(&self, slot: &str, cleanup: &Cleanup) -> Result<(), BackendError> {
        self.ask(|nonce| Bus::FinishCleanup {
            slot: slot.to_owned(),
            nonce,
            cleanup: cleanup.clone(),
        })
        .await
        .map(|_| ())
    }

    async fn cleanup_stopped(&self, slot: &str) {
        if let Some(channel) = self.channel.borrow().upgrade() {
            channel.post(&Bus::CleanupStopped {
                slot: slot.to_owned(),
            });
        }
    }

    async fn deletion(&self, slot: &str, change: DeletionChange) -> Result<(), BackendError> {
        self.ask(|nonce| Bus::Deletion {
            slot: slot.to_owned(),
            nonce,
            change,
        })
        .await
        .map(|_| ())
    }
}

struct Channel {
    channel: JsValue,
    /// Keeps the message callback alive for as long as the worker runs.
    _on_message: Closure<dyn FnMut(JsValue)>,
}

impl Drop for Channel {
    fn drop(&mut self) {
        // The callback goes with this; nothing may call it after.
        close_bus(&self.channel);
    }
}

impl Channel {
    fn open(build: &str, mut on_message: impl FnMut(Bus) + 'static) -> Self {
        let callback = Closure::<dyn FnMut(JsValue)>::new(move |data: JsValue| {
            if let Some(message) = from_js::<Bus>(data) {
                on_message(message);
            }
        });
        let channel = open_bus(&bus_name(build), callback.as_ref().unchecked_ref());
        Self {
            channel,
            _on_message: callback,
        }
    }

    fn post(&self, message: &Bus) {
        post_bus(&self.channel, to_js(message));
    }
}

struct Hub {
    takeovers: RefCell<HashMap<String, oneshot::Sender<Result<(), BackendError>>>>,
    host: Arc<dyn Host>,
    app: Arc<AppBackend>,
    channel: RefCell<Option<Channel>>,
    /// Accounts being removed, waiting for their worker to take the wipe up
    /// and then to say how it went.
    wiping: RefCell<HashMap<String, Wiping>>,
}

struct Wiping {
    /// Set once the removal is recorded in the registry: until then no
    /// worker is asked to wipe anything.
    marked: bool,
    taken: Option<oneshot::Sender<()>>,
    done: Option<oneshot::Sender<Result<bool, BackendError>>>,
    /// Removals of the account asked for while this one runs: they get its
    /// outcome.
    joined: Vec<oneshot::Sender<Result<bool, BackendError>>>,
}

enum Role {
    Hub(Rc<Hub>),
    Account {
        account: AccountBackend,
        /// None once the worker has stopped.
        channel: RefCell<Option<Rc<Channel>>>,
        /// None once the worker has stopped: a newer worker answers then.
        media: RefCell<Option<MediaChannel>>,
    },
}

/// What the service worker asks an account's worker on the account's media
/// channel (`dirac-media-<slot>`; see `web/src/sw.ts`): the bytes of a file
/// the send queue holds, which only the account's stores have; or a renewed
/// session, when the homeserver refused the access token the service worker
/// had.
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum MediaAsk {
    #[serde(rename_all = "camelCase")]
    Get {
        id: String,
        media_id: String,
        /// The sign-in the address was made for: never answered from
        /// another's stores.
        #[serde(default)]
        sign_in: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Renew {
        id: String,
        /// The access token the homeserver refused.
        refused: String,
        #[serde(default)]
        sign_in: Option<String>,
    },
}

struct MediaChannel {
    channel: Rc<JsValue>,
    _on_message: Closure<dyn FnMut(JsValue)>,
}

impl MediaChannel {
    fn open(account: AccountBackend) -> Self {
        let name = format!("dirac-media-{}", account.slot());
        let channel: Rc<RefCell<Option<Rc<JsValue>>>> = Rc::new(RefCell::new(None));
        let answer_on = channel.clone();
        let callback = Closure::<dyn FnMut(JsValue)>::new(move |data: JsValue| {
            let Some(ask) = from_js::<MediaAsk>(data) else {
                return;
            };
            let Some(channel) = answer_on.borrow().clone() else {
                return;
            };
            let (id, media_id, sign_in) = match ask {
                MediaAsk::Get {
                    id,
                    media_id,
                    sign_in,
                } => (id, media_id, sign_in),
                MediaAsk::Renew {
                    id,
                    refused,
                    sign_in,
                } => {
                    // Bound to the session in force now, before anything waits.
                    let renewal = account.renew_media_session(sign_in.as_deref(), refused);
                    spawn(async move {
                        let answer = js_sys::Object::new();
                        let set = |key: &str, value: &JsValue| {
                            let _ = js_sys::Reflect::set(&answer, &key.into(), value);
                        };
                        set("t", &"renewed".into());
                        set("id", &id.into());
                        set("ok", &renewal.await.is_ok().into());
                        post_bus(&channel, answer.into());
                    });
                    return;
                }
            };
            // Bound to the session in force now, before anything waits.
            let media = account.local_media(media_id, sign_in.as_deref());
            spawn(async move {
                let answer = js_sys::Object::new();
                let set = |key: &str, value: &JsValue| {
                    let _ = js_sys::Reflect::set(&answer, &key.into(), value);
                };
                set("t", &"got".into());
                set("id", &id.into());
                match media.await {
                    Ok((data, mime_type)) => {
                        set("ok", &true.into());
                        set("data", &js_sys::Uint8Array::from(&data[..]).into());
                        if let Some(mime_type) = mime_type {
                            set("mimeType", &mime_type.into());
                        }
                    }
                    Err(error) => {
                        set("ok", &false.into());
                        set("error", &error.message.into());
                    }
                }
                post_bus(&channel, answer.into());
            });
        });
        let opened = Rc::new(open_bus(&name, callback.as_ref().unchecked_ref()));
        *channel.borrow_mut() = Some(opened.clone());
        Self {
            channel: opened,
            _on_message: callback,
        }
    }
}

impl Drop for MediaChannel {
    fn drop(&mut self) {
        close_bus(&self.channel);
    }
}

/// One worker's backend. The worker script creates it with the worker's
/// name and hands it every port that connects.
#[wasm_bindgen]
pub struct Worker {
    role: Role,
    host: Arc<WebHost>,
    connections: RefCell<HashMap<u32, Arc<Connection>>>,
}

fn reply<C: Command>(result: C::Result) -> Result<Value, BackendError> {
    serde_json::to_value(result).map_err(|e| BackendError::internal(e.to_string()))
}

/// Whether this worker's scope has Web Locks.
fn web_locks() -> bool {
    let global = js_sys::global();
    js_sys::Reflect::get(&global, &"navigator".into())
        .ok()
        .filter(|navigator| navigator.is_object())
        .and_then(|navigator| js_sys::Reflect::get(&navigator, &"locks".into()).ok())
        .is_some_and(|locks| locks.is_object())
}

#[wasm_bindgen]
impl Worker {
    /// Starts the backend this worker is for, decided by its name. `build`
    /// names the build of the app the worker belongs to. `alone` says that
    /// no other worker can run the same account meanwhile: it holds the
    /// account's Web Lock, or is the one shared worker of its name.
    pub async fn start(name: String, build: String, alone: bool) -> Result<Worker, JsValue> {
        console_error_panic_hook::set_once();
        #[cfg(feature = "stack-meter")]
        stack_meter::paint(&name);
        // A newer version of the app, in another tab, upgraded the stores
        // this worker has open: they closed, and the worker stops.
        matrix_sdk_indexeddb::set_upgrade_listener(store_upgraded);
        let web_host = Arc::new(WebHost {
            // The hub deletes a slot's stores only while it holds that
            // slot's worker lock (`Hub::start`, `Hub::remove`).
            alone: alone || name == HUB,
            locked: web_locks(),
            ..WebHost::default()
        });
        let host: Arc<dyn Host> = web_host.clone();
        let role = if name == HUB {
            let hub = Hub::start(host, &build)
                .await
                .map_err(|e| JsValue::from_str(&e.to_string()))?;
            let foreground = hub
                .app
                .app_state()
                .last_active
                .and_then(|account| hub.app.slot_of(&account));
            matrix_sdk::sliding_sync::start_browser_poll_scheduler(&build, None, foreground);
            Role::Hub(hub)
        } else if let Some(slot) = name.strip_prefix(ACCOUNT_PREFIX) {
            matrix_sdk::sliding_sync::start_browser_poll_scheduler(
                &build,
                Some(slot.to_owned()),
                None,
            );
            start_account(host, slot, &build)
        } else {
            return Err(JsValue::from_str("not a backend worker name"));
        };
        Ok(Worker {
            role,
            host: web_host,
            connections: RefCell::new(HashMap::new()),
        })
    }

    /// Whether closing this worker could interrupt a session renewal.
    #[wasm_bindgen(js_name = renewingSession)]
    pub fn renewing_session(&self) -> bool {
        match &self.role {
            Role::Account { account, .. } => account.renewing_session(),
            Role::Hub(_) => false,
        }
    }

    /// Calls `tell` with whether a renewal of the account's session is under
    /// way, now and at every change: a tab that is the worker's last asks
    /// the user to stay meanwhile, since closing it ends the worker, and an
    /// answer the homeserver gave would be lost with the refresh token it
    /// spent.
    #[wasm_bindgen(js_name = watchRenewals)]
    pub fn watch_renewals(&self, tell: js_sys::Function) {
        let Role::Account { account, .. } = &self.role else {
            return;
        };
        let mut renewals = account.renewals();
        spawn(async move {
            loop {
                let on = *renewals.borrow_and_update();
                let _ = tell.call1(&JsValue::NULL, &JsValue::from_bool(on));
                if renewals.changed().await.is_err() {
                    break;
                }
            }
        });
    }

    /// Stops the backend, for a newer version of the app to take over: an
    /// account stops syncing, sending and answering and lets go of its
    /// stores, the hub stops answering. Every tab's streams end. Once this
    /// returns, which the worker waits for before it lets go of its lock,
    /// nothing this worker still has under way (a logout on a slow
    /// homeserver, a registry change) writes or deletes any of the host's
    /// records (`WebHost::fence`), nor the account's stores, where all of it
    /// ended in the time it is given (`AccountBackend::shutdown`). What did
    /// not is cut off, so that a request nothing answers keeps no tab waiting.
    pub async fn shutdown(&self) {
        for (_, connection) in self.connections.borrow_mut().drain() {
            connection.close();
        }
        match &self.role {
            Role::Hub(hub) => {
                hub.channel.borrow_mut().take();
            }
            Role::Account {
                account,
                channel,
                media,
            } => {
                channel.borrow_mut().take();
                media.borrow_mut().take();
                account.shutdown().await;
            }
        }
        matrix_sdk::sliding_sync::stop_browser_poll_scheduler();
        self.host.fence().await;
    }

    /// Gives the account rendered by the focused tab its own sync capacity.
    #[wasm_bindgen(js_name = showAccount)]
    pub fn show_account(&self, account: String) {
        if let Role::Hub(hub) = &self.role
            && let Some(slot) = hub.app.slot_of(&account)
        {
            matrix_sdk::sliding_sync::set_browser_poll_foreground(&slot, true);
        }
    }

    /// Takes in a file from a tab, for a command that follows to name.
    #[wasm_bindgen(js_name = putFile)]
    pub fn put_file(&self, id: String, data: Vec<u8>) {
        self.host.files.borrow_mut().insert(id, data);
    }

    /// Attaches a tab. `send` delivers one message to it.
    pub fn connect(&self, id: u32, send: js_sys::Function) {
        let sink = Arc::new(move |down: Down| {
            let _ = send.call1(&JsValue::NULL, &to_js(&down));
        });
        self.connections
            .borrow_mut()
            .insert(id, Connection::new(sink));
    }

    /// The tab went away: its streams close.
    pub fn disconnect(&self, id: u32) {
        if let Some(connection) = self.connections.borrow_mut().remove(&id) {
            connection.close();
        }
    }

    /// Takes in one message from a tab.
    pub fn receive(&self, id: u32, message: JsValue) {
        #[cfg(feature = "stack-meter")]
        stack_meter::check();
        let Some(conn) = self.connections.borrow().get(&id).cloned() else {
            return;
        };
        let Some(up) = from_js::<Up>(message) else {
            return;
        };
        match up {
            Up::Req {
                id,
                account: key,
                sign_in,
                method,
                params,
            } => {
                let request = match Request::parse(&method, params) {
                    Ok(request) => request,
                    Err(error) => return conn.respond::<()>(id, Err(error.into())),
                };
                match (&self.role, request.scope()) {
                    (Role::Hub(hub), Scope::App) => {
                        // The account a removal names is the one listed under
                        // that key now, never one signed in by the time its
                        // turn comes.
                        let slot = match &request {
                            Request::AccountsRemove(p) => match hub.app.slot_of(&p.account) {
                                Some(slot) => Some(slot),
                                None => {
                                    let error = BackendError::not_found(format!(
                                        "no account {}",
                                        p.account
                                    ));
                                    return conn.respond::<()>(id, Err(error));
                                }
                            },
                            _ => None,
                        };
                        let hub = hub.clone();
                        spawn(async move {
                            let beat = Beat::new(conn.clone(), id);
                            let result = watched(beat, None, hub.request(request, slot))
                                .await
                                .unwrap_or_else(|| Err(BackendError::internal("given up")));
                            conn.respond(id, result);
                        });
                    }
                    // Progress the command reports goes out under the key
                    // the page named the account by.
                    (Role::Account { account, .. }, Scope::Account) => {
                        account.request(&conn, id, request, key, sign_in)
                    }
                    _ => conn.respond::<()>(
                        id,
                        Err(BackendError::bad_request("sent to the wrong worker")),
                    ),
                }
            }
            Up::Sub {
                id,
                sign_in,
                stream,
                params,
                ..
            } => {
                let emitter = Emitter::new(conn.clone(), id);
                let subscribe = match Subscribe::parse(&stream, params) {
                    Ok(subscribe) => subscribe,
                    Err(error) => return emitter.end(error.into()),
                };
                match (&self.role, subscribe.scope()) {
                    (Role::Hub(hub), Scope::App) => {
                        let app = hub.app.clone();
                        let task = spawn(async move {
                            if let Err(error) = app.accounts_stream(&emitter).await {
                                emitter.end(error);
                            }
                            emitter.connection().sub_finished(id);
                        });
                        conn.add_sub(id, task);
                    }
                    (Role::Account { account, .. }, Scope::Account) => {
                        account.subscribe(&conn, id, subscribe, sign_in)
                    }
                    _ => emitter.end(BackendError::bad_request("sent to the wrong worker")),
                }
            }
            Up::Unsub { id } => conn.remove_sub(id),
            Up::Answer { id, result } => conn.answer(id, result),
        }
    }
}

fn start_account(host: Arc<dyn Host>, slot: &str, build: &str) -> Role {
    let claims = Arc::new(BusClaims {
        channel: RefCell::new(std::rc::Weak::new()),
        next: std::cell::Cell::new(0),
        waiting: RefCell::new(HashMap::new()),
    });
    let account = AccountBackend::new(host, slot, claims.clone());

    let wiping = Rc::new(std::cell::Cell::new(false));
    let channel = Rc::new_cyclic(|channel: &std::rc::Weak<Channel>| {
        let channel = channel.clone();
        let account = account.clone();
        let claims = claims.clone();
        Channel::open(build, move |message| match message {
            Bus::Hello => {
                if let Some(channel) = channel.upgrade() {
                    channel.post(&Bus::Summary {
                        summary: account.current_summary(),
                    });
                }
            }
            Bus::Wipe { slot } if slot == account.slot() => {
                if let Some(channel) = channel.upgrade() {
                    channel.post(&Bus::Wiping { slot: slot.clone() });
                }
                // Asked again while it runs, by a hub that has not heard yet.
                if wiping.replace(true) {
                    return;
                }
                let (channel, account, wiping) = (channel.clone(), account.clone(), wiping.clone());
                spawn(async move {
                    let (error, session_ended) = match account.wipe().await {
                        Ok(ended) => (None, ended),
                        Err(error) => {
                            tracing::error!(%error, "could not wipe the account");
                            (Some(error), false)
                        }
                    };
                    wiping.set(false);
                    if let Some(channel) = channel.upgrade() {
                        channel.post(&Bus::Wiped {
                            slot,
                            error,
                            session_ended,
                        });
                    }
                });
            }
            Bus::InstallTakeover { takeover } if takeover.slot == account.slot() => {
                let (account, channel) = (account.clone(), channel.clone());
                spawn(async move {
                    let error = account.apply_takeover(&takeover).await.err();
                    if let Some(channel) = channel.upgrade() {
                        channel.post(&Bus::TakeoverInstalled {
                            slot: takeover.slot,
                            sign_in: takeover.sign_in,
                            error,
                        });
                    }
                });
            }
            Bus::Claimed {
                slot,
                nonce,
                error,
                existing,
                recovery,
            } if slot == account.slot() => {
                claims.answered(
                    nonce,
                    match (error, existing, recovery) {
                        (Some(error), _, _) => Err(error),
                        (None, _, Some(recovery)) => {
                            Ok(Answer::Claim(Claim::RecoveryStaged(recovery)))
                        }
                        (None, Some(Existing { device_id }), None) => {
                            Ok(Answer::Claim(Claim::Existing { device_id }))
                        }
                        (None, None, None) => Ok(Answer::Claim(Claim::Made)),
                    },
                );
            }
            Bus::Cleaning {
                slot,
                nonce,
                error,
                cleanup,
            } if slot == account.slot() => {
                claims.answered(
                    nonce,
                    match error {
                        Some(error) => Err(error),
                        None => Ok(Answer::Cleanup(cleanup)),
                    },
                );
            }
            _ => {}
        })
    });
    *claims.channel.borrow_mut() = Rc::downgrade(&channel);

    let mut summaries = account.summary();
    let announce = channel.clone();
    announce.post(&Bus::Summary {
        summary: account.current_summary(),
    });
    let announce = Rc::downgrade(&announce);
    spawn(async move {
        while let Some(summary) = summaries.next().await {
            let Some(announce) = announce.upgrade() else {
                break;
            };
            announce.post(&Bus::Summary { summary });
        }
    });

    Role::Account {
        media: RefCell::new(Some(MediaChannel::open(account.clone()))),
        account,
        channel: RefCell::new(Some(channel)),
    }
}

/// Deletes what slots that went left in this browser (`storedSlots` in
/// glue.js): only under a slot the registry made (`unlisted_known`), and
/// only while no worker can run it, which holding its worker's lock proves.
/// What else bears Dirac's names is left alone, and counted.
async fn sweep(host: &dyn Host, app: &AppBackend) {
    let stored: Vec<String> = match stored_slots().await {
        Ok(slots) => js_sys::Array::from(&slots)
            .iter()
            .filter_map(|slot| slot.as_string())
            .collect(),
        Err(error) => {
            tracing::warn!(error = %js_error(error), "could not look for what removed accounts left");
            return;
        }
    };
    let unknown = stored.iter().filter(|slot| !app.knows(slot)).count();
    if unknown > 0 {
        tracing::info!(unknown, "left alone stores Dirac has no record of making");
    }
    for slot in app.unlisted_known() {
        let release = try_lock(&format!("dirac-worker:{ACCOUNT_PREFIX}{slot}")).await;
        let Ok(release) = release.dyn_into::<js_sys::Function>() else {
            continue;
        };
        let swept = if stored.contains(&slot) {
            match host.delete_stores(&slot, None).await {
                Ok(()) => host.set_media_session(&slot, None, None).await,
                Err(error) => Err(error),
            }
        } else {
            Ok(())
        };
        match swept {
            Ok(()) => {
                if let Err(error) = app.forget_known(&slot).await {
                    tracing::warn!(%error, %slot, "could not record a slot swept");
                }
            }
            Err(error) => tracing::warn!(%error, %slot, "could not delete what a slot left"),
        }
        let _ = release.call0(&JsValue::NULL);
    }
}

impl Hub {
    async fn start(host: Arc<dyn Host>, build: &str) -> Result<Rc<Self>, BackendError> {
        let dirac_core::app::Loaded {
            app,
            abandoned,
            removing,
            ..
        } = AppBackend::load(host.clone()).await?;
        let mut removing = removing;
        for slot in abandoned {
            // A login that was never finished left at most empty stores, and
            // perhaps a session to end. Only while no worker runs the slot,
            // which holding its worker's lock proves: an older version's
            // worker may still be signing a session out there. Otherwise,
            // or without Web Locks, it is left for the next start. Recorded
            // as a removal before anything goes, and finished with the
            // removals below.
            let release = try_lock(&format!("dirac-worker:{ACCOUNT_PREFIX}{slot}")).await;
            let Ok(release) = release.dyn_into::<js_sys::Function>() else {
                continue;
            };
            // Recorded for the search index before the slot can go, so the
            // index cleanup (`retry_search_cleanup`) knows the slot is
            // abandoned. Left for the next start if that cannot be written.
            if let Err(error) = index_abandon_slot(&slot).await {
                tracing::warn!(error = %js_error(error), %slot, "could not record search index cleanup");
                let _ = release.call0(&JsValue::NULL);
                continue;
            }
            match app.begin_prune(&slot).await {
                Ok(Some(_)) => removing.push(slot),
                Ok(None) => {}
                Err(error) => {
                    // Not used, and shown as a cleanup that stopped, until a
                    // removal of it can be recorded.
                    tracing::warn!(%error, %slot, "could not forget an unfinished login");
                    app.block(&slot);
                }
            }
            let _ = release.call0(&JsValue::NULL);
        }
        retry_search_cleanup("");
        app.end_unended_later();
        {
            let (host, app) = (host.clone(), app.clone());
            spawn(async move { sweep(host.as_ref(), &app).await });
        }
        let hub = Rc::new(Hub {
            takeovers: RefCell::new(HashMap::new()),
            host,
            app,
            channel: RefCell::new(None),
            wiping: RefCell::new(HashMap::new()),
        });

        let listener = Rc::downgrade(&hub);
        let channel = Channel::open(build, move |message| {
            let Some(hub) = listener.upgrade() else {
                return;
            };
            match message {
                Bus::Summary { summary } => {
                    // An account's worker that started after it was asked
                    // to wipe itself: it is asked again.
                    let untaken = hub
                        .wiping
                        .borrow()
                        .get(&summary.slot)
                        .is_some_and(|wiping| wiping.marked && wiping.taken.is_some());
                    if untaken {
                        hub.post(&Bus::Wipe {
                            slot: summary.slot.clone(),
                        });
                    }
                    spawn(async move {
                        if let Err(error) = hub.app.update_summary(summary).await {
                            tracing::error!(%error, "could not record an account");
                        }
                    });
                }
                Bus::Wiping { slot } => {
                    if let Some(wiping) = hub.wiping.borrow_mut().get_mut(&slot)
                        && let Some(taken) = wiping.taken.take()
                    {
                        let _ = taken.send(());
                    }
                }
                Bus::Wiped {
                    slot,
                    error,
                    session_ended,
                } => {
                    if let Some(wiping) = hub.wiping.borrow_mut().get_mut(&slot)
                        && let Some(done) = wiping.done.take()
                    {
                        let _ = done.send(match error {
                            Some(error) => Err(error),
                            None => Ok(session_ended),
                        });
                    }
                }
                // Recorded in the order they arrive: a claim a worker gave
                // up after waiting too long is released right after it.
                Bus::Claim {
                    slot,
                    nonce,
                    user_id,
                    attempt,
                } => {
                    spawn(async move {
                        let answer = hub.app.claim(&slot, &user_id, &attempt).await;
                        hub.post(&Bus::claimed(slot, nonce, answer));
                    });
                }
                Bus::Release {
                    slot,
                    nonce,
                    attempt,
                } => {
                    spawn(async move {
                        let answer = hub.app.release(&slot, attempt.as_deref()).await;
                        hub.post(&Bus::claimed(slot, nonce, answer.map(|()| Claim::Made)));
                    });
                }
                Bus::BeginCleanup {
                    slot,
                    nonce,
                    cleanup,
                } => {
                    spawn(async move {
                        let answer = hub.app.begin_cleanup(&slot, cleanup).await;
                        let (error, cleanup) = match answer {
                            Ok(cleanup) => (None, Some(cleanup)),
                            Err(error) => (Some(error), None),
                        };
                        hub.post(&Bus::Cleaning {
                            slot,
                            nonce,
                            error,
                            cleanup,
                        });
                    });
                }
                Bus::FinishCleanup {
                    slot,
                    nonce,
                    cleanup,
                } => {
                    spawn(async move {
                        let error = hub.app.finish_cleanup(&slot, &cleanup).await.err();
                        hub.post(&Bus::Cleaning {
                            slot,
                            nonce,
                            error,
                            cleanup: None,
                        });
                    });
                }
                Bus::CleanupStopped { slot } => {
                    hub.app.cleanup_running(&slot, false);
                    // An account its homeserver deleted did its part of its
                    // removal: the hub does the rest, as at a start.
                    if hub
                        .app
                        .cleanup_of(&slot)
                        .is_some_and(|cleanup| cleanup.op == CleanupOp::Deleted)
                    {
                        let hub = hub.clone();
                        spawn(async move {
                            if let Err(error) = hub.removal(&slot, None).await {
                                tracing::warn!(%error, %slot, "could not finish removing a deleted account");
                            }
                        });
                    }
                }
                Bus::Deletion {
                    slot,
                    nonce,
                    change,
                } => {
                    spawn(async move {
                        let error = hub.app.deletion(&slot, change).await.err();
                        hub.post(&Bus::Cleaning {
                            slot,
                            nonce,
                            error,
                            cleanup: None,
                        });
                    });
                }
                Bus::TakeoverInstalled {
                    slot: _,
                    sign_in,
                    error,
                } => {
                    if let Some(waiter) = hub.takeovers.borrow_mut().remove(&sign_in) {
                        let _ = waiter.send(error.map_or(Ok(()), Err));
                    }
                }
                Bus::InstallTakeover { .. } => {}
                Bus::Hello | Bus::Wipe { .. } | Bus::Claimed { .. } | Bus::Cleaning { .. } => {}
            }
        });
        channel.post(&Bus::Hello);
        *hub.channel.borrow_mut() = Some(channel);
        for slot in removing {
            // An account its homeserver deleted, whose removal the app did
            // not live to finish: noted before any page reads the app's
            // state, which tells the user once the account is gone.
            if hub
                .app
                .cleanup_of(&slot)
                .is_some_and(|cleanup| cleanup.op == CleanupOp::Deleted)
            {
                let left = SessionLeft {
                    user_id: hub.app.user_of(&slot),
                    never_reached: false,
                    deleted: true,
                };
                if let Err(error) = hub.app.note_session_left(left).await {
                    tracing::warn!(%error, "could not keep a session left to tell");
                }
            }
            // A removal that stopped part way is finished.
            let hub = hub.clone();
            spawn(async move {
                if let Err(error) = hub.removal(&slot, None).await {
                    tracing::warn!(%error, %slot, "could not finish removing an account");
                }
            });
        }
        Ok(hub)
    }

    fn post(&self, message: &Bus) {
        if let Some(channel) = self.channel.borrow().as_ref() {
            channel.post(message);
        }
    }

    /// Removes an account: its worker wipes it, or the hub does when no
    /// worker runs it. The account stays listed until its data is gone, so
    /// a removal that fails can be tried again. A removal asked for while
    /// one runs gets that one's outcome.
    async fn remove(&self, slot: &str, asked: &RemoveParams) -> Result<bool, BackendError> {
        self.removal(slot, Some(asked)).await
    }

    /// Wipes an account whose removal was recorded, after `mark`ing it for
    /// the request that asks for it if it was not (which the registry may
    /// refuse: `AppBackend::begin_removal`), and drops it from the registry
    /// once its data is gone.
    async fn removal(&self, slot: &str, mark: Option<&RemoveParams>) -> Result<bool, BackendError> {
        let (taken, was_taken) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        let joined = {
            let mut wiping = self.wiping.borrow_mut();
            match wiping.get_mut(slot) {
                Some(running) => {
                    let (joined, outcome) = oneshot::channel();
                    running.joined.push(joined);
                    Some(outcome)
                }
                None => {
                    wiping.insert(
                        slot.to_owned(),
                        Wiping {
                            marked: false,
                            taken: Some(taken),
                            done: Some(done),
                            joined: Vec::new(),
                        },
                    );
                    None
                }
            }
        };
        if let Some(outcome) = joined {
            return outcome
                .await
                .unwrap_or_else(|_| Err(BackendError::internal("the removal stopped part way")));
        }
        let outcome = self.wipe(slot, mark, was_taken, finished).await;
        if outcome.is_err() {
            // Shown as unfinished, for the user to try again.
            self.app.cleanup_running(slot, false);
        } else {
            // The account worker may go away. Keep retrying any removal of
            // its revoked index from the hub while the app runs.
            retry_search_cleanup(slot);
        }
        if let Some(wiping) = self.wiping.borrow_mut().remove(slot) {
            for joined in wiping.joined {
                let _ = joined.send(outcome.clone());
            }
        }
        outcome
    }

    async fn wipe(
        &self,
        slot: &str,
        mark: Option<&RemoveParams>,
        was_taken: oneshot::Receiver<()>,
        finished: oneshot::Receiver<Result<bool, BackendError>>,
    ) -> Result<bool, BackendError> {
        if let Some(asked) = mark {
            // Recorded before anything goes: a login of its user no longer
            // switches to it, and a removal that stops part way is
            // finished. Only for who may ask it.
            self.app.begin_removal(slot, asked).await?;
        } else {
            self.app.cleanup_running(slot, true);
        }
        // From here a worker that starts is asked again (see `Hub::start`).
        if let Some(wiping) = self.wiping.borrow_mut().get_mut(slot) {
            wiping.marked = true;
        }
        self.post(&Bus::Wipe {
            slot: slot.to_owned(),
        });
        // Either the account's worker takes the wipe up, or the hub gets the
        // lock that worker holds while it runs, which proves that none does.
        // Silence proves nothing: a worker may still be starting.
        let mut lock = WorkerLock::wait(&format!("{ACCOUNT_PREFIX}{slot}"));
        enum Next {
            Unrun,
            Taken,
            Stuck,
            Unprovable,
        }
        let next = {
            let unrun = async {
                match lock.as_mut() {
                    Some(lock) => {
                        lock.granted().await;
                        true
                    }
                    None => {
                        sleep(WIPE_PATIENCE).await;
                        false
                    }
                }
            };
            let patience = sleep(WIPING_PATIENCE);
            pin_mut!(was_taken, unrun, patience);
            match select(select(was_taken, unrun), patience).await {
                Either::Left((Either::Left(_), _)) => Next::Taken,
                Either::Left((Either::Right((true, _)), _)) => Next::Unrun,
                Either::Left((Either::Right((false, _)), _)) => Next::Unprovable,
                Either::Right(_) => Next::Stuck,
            }
        };
        let session_ended = match next {
            Next::Unrun => {
                // No worker runs this account, nor can one start until the
                // lock goes, which is after its entry is gone.
                // The sign-in it holds is recorded before its session goes.
                let recorded = self.app.cleanup_of(slot).unwrap_or_else(Cleanup::removal);
                let cleanup = located(self.host.as_ref(), slot, recorded.clone()).await?;
                let cleanup = if cleanup == recorded {
                    cleanup
                } else {
                    self.app.begin_cleanup(slot, cleanup).await?
                };
                let session_ended = erase(self.host.as_ref(), slot, &cleanup, true).await?;
                self.app.finish_cleanup(slot, &cleanup).await?;
                drop(lock);
                return Ok(session_ended);
            }
            Next::Taken => {
                // The worker took it up: the wait for its lock stops.
                drop(lock);
                let patience = sleep(WIPING_PATIENCE);
                pin_mut!(finished, patience);
                match select(finished, patience).await {
                    Either::Left((Ok(result), _)) => result?,
                    Either::Left((Err(_), _)) | Either::Right(_) => {
                        return Err(BackendError::internal(
                            "the account's worker did not finish removing it",
                        ));
                    }
                }
            }
            Next::Stuck => {
                return Err(BackendError::internal(
                    "the account is still open in a version of Dirac that does not let go of it",
                ));
            }
            Next::Unprovable => {
                // Silence proves nothing: a worker may still be starting.
                return Err(BackendError::internal(
                    "this browser cannot tell whether another Dirac tab still uses the account; \
                     close the other Dirac tabs and try again",
                ));
            }
        };
        let cleanup = self.app.cleanup_of(slot).unwrap_or_else(Cleanup::removal);
        self.app.finish_cleanup(slot, &cleanup).await?;
        Ok(session_ended)
    }

    /// Runs an app-level command; `slot` is the slot an `accounts.remove`
    /// named when it was accepted.
    async fn request(&self, request: Request, slot: Option<String>) -> Result<Value, BackendError> {
        match request {
            Request::AppHello(p) => reply::<AppHello>(self.app.hello(p)?),
            Request::AppGetState(_) => reply::<AppGetState>(self.app.app_state()),
            Request::AppDismissSessionsLeft(dismiss) => reply::<AppDismissSessionsLeft>(
                self.app.dismiss_sessions_left(&dismiss.told).await?,
            ),
            Request::AppDismissRetired(dismiss) => {
                reply::<AppDismissRetired>(self.app.dismiss_retired(&dismiss.done).await?)
            }
            Request::AccountsBeginLogin(p) => {
                // The tab starts the account's worker by talking to it.
                let slot = self.app.begin_login_for(p.attempt, p.resume).await?;
                reply::<AccountsBeginLogin>(BeginLogin {
                    account: pending_key(&slot),
                })
            }
            Request::AccountsConfirmRecovery(p) => {
                let takeover = self.app.confirm_recovery(p).await?;
                let (done, installed) = oneshot::channel();
                {
                    let mut waiting = self.takeovers.borrow_mut();
                    if waiting.contains_key(&takeover.sign_in) {
                        return Err(BackendError::new(
                            ErrorCode::Conflict,
                            "the replacement login is already starting",
                        ));
                    }
                    waiting.insert(takeover.sign_in.clone(), done);
                }
                self.post(&Bus::InstallTakeover {
                    takeover: takeover.clone(),
                });
                let result = matrix_sdk::timeout::timeout(installed, Duration::from_secs(30)).await;
                self.takeovers.borrow_mut().remove(&takeover.sign_in);
                result
                    .map_err(|_| {
                        BackendError::new(
                            ErrorCode::Timeout,
                            "the account did not install its replacement session",
                        )
                    })?
                    .map_err(|_| {
                        BackendError::internal("installing the replacement session stopped")
                    })??;
                self.app.finish_takeover(&takeover.slot, &takeover).await?;
                reply::<dirac_protocol::AccountsConfirmRecovery>(takeover.sign_in)
            }
            Request::AccountsRemove(p) => {
                let slot = slot
                    .ok_or_else(|| BackendError::not_found(format!("no account {}", p.account)))?;
                reply::<AccountsRemove>(Removed {
                    session_ended: self.remove(&slot, &p).await?,
                    // A browser reaches whatever homeserver its page can.
                    never_reached: false,
                })
            }
            Request::AccountsReorder(p) => {
                reply::<AccountsReorder>(self.app.reorder(&p.accounts).await?)
            }
            Request::AccountsSetLabel(p) => {
                reply::<AccountsSetLabel>(self.app.set_label(&p.account, p.label).await?)
            }
            Request::AccountsSetActive(p) => {
                self.app.set_active(&p.account).await?;
                if let Some(slot) = self.app.slot_of(&p.account) {
                    matrix_sdk::sliding_sync::set_browser_poll_foreground(&slot, false);
                }
                reply::<AccountsSetActive>(())
            }
            Request::PushSetToken(_) => Err(BackendError::unsupported(
                "pushes do not reach the backend in a browser",
            )),
            other => Err(BackendError::bad_request(format!(
                "{} is not an app command",
                other.name()
            ))),
        }
    }
}

/// How much of its stack the backend uses, in a build made to measure it.
/// The linker puts the stack first in memory, below everything else, and
/// it does not grow: a module that runs past its low end traps, and the
/// worker is lost. At its start the worker writes a pattern over the
/// stack's unused part; each message from a tab then reads how far down the
/// pattern was overwritten, says so when it is deeper than before
/// (`dirac-stack: <worker>: <bytes> of <bytes> bytes`), and panics past
/// half the stack. It says so on the console and on the broadcast channel
/// `dirac-stack`, where the tabs hear it (`web/tests/support/stack-meter.mjs`):
/// a shared worker's console reaches a test only through the browser's
/// debugger, which changes how the app runs. Between two messages no frame
/// of the backend is on the stack, so the pattern is written where nothing
/// lives.
#[cfg(feature = "stack-meter")]
mod stack_meter {
    use std::cell::{Cell, RefCell};

    use wasm_bindgen::prelude::*;

    /// At most this share of the stack: half.
    const BUDGET_SHARE: usize = 2;
    const PAINT: u32 = 0x5a17_e5a1;
    /// Left alone at the low end, which holds address 0.
    const SKIP: usize = 1024;

    unsafe extern "C" {
        /// The stack's ends, from the linker.
        static __stack_low: u8;
        static __stack_high: u8;
    }

    #[wasm_bindgen]
    extern "C" {
        #[wasm_bindgen(js_namespace = console)]
        fn log(line: &str);

        type BroadcastChannel;
        #[wasm_bindgen(constructor)]
        fn new(name: &str) -> BroadcastChannel;
        #[wasm_bindgen(method, js_name = postMessage)]
        fn post_message(this: &BroadcastChannel, message: &str);
    }

    thread_local! {
        static SEEN: Cell<usize> = const { Cell::new(0) };
        static WORKER: RefCell<String> = const { RefCell::new(String::new()) };
        static CHANNEL: BroadcastChannel = BroadcastChannel::new("dirac-stack");
    }

    /// Says a line on the console and to the tabs.
    fn say(what: &str) {
        let line = WORKER.with_borrow(|worker| format!("dirac-stack: {worker}: {what}"));
        log(&line);
        CHANNEL.with(|channel| channel.post_message(&line));
    }

    /// The addresses of the linker's symbols.
    fn ends() -> (usize, usize) {
        (
            std::ptr::addr_of!(__stack_low) as usize,
            std::ptr::addr_of!(__stack_high) as usize,
        )
    }

    #[inline(never)]
    pub fn paint(worker: &str) {
        let (low, high) = ends();
        let here = 0u8;
        let below = (std::ptr::addr_of!(here) as usize).saturating_sub(64 * 1024);
        WORKER.set(worker.to_owned());
        say(&format!("the stack is {} bytes", high - low));
        let mut at = (low + SKIP).next_multiple_of(4);
        while at < below {
            // SAFETY: the stack, below every frame that is there now.
            unsafe { std::ptr::write_volatile(at as *mut u32, PAINT) };
            at += 4;
        }
    }

    pub fn check() {
        let (low, high) = ends();
        let mut at = (low + SKIP).next_multiple_of(4);
        // SAFETY: the stack, below every frame that is there now.
        while at < high && unsafe { std::ptr::read_volatile(at as *const u32) } == PAINT {
            at += 4;
        }
        let (used, size) = (high - at, high - low);
        if used >= SEEN.get() + 4096 {
            SEEN.set(used);
            say(&format!("{used} of {size} bytes"));
        }
        let budget = size / BUDGET_SHARE;
        if used > budget {
            let over = format!("over budget: {used} bytes of {size}, more than {budget}");
            say(&over);
            panic!("the backend's stack is {over}");
        }
    }
}
