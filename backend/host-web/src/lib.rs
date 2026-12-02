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
    account::{Claim, Claims, wipe_stored},
    app::pending_key,
};
use dirac_protocol::{
    AccountsBeginLogin, AccountsRemove, AccountsReorder, AccountsSetActive, AccountsSetLabel,
    AppGetState, AppHello, BackendError, Capability, Command, Down, HostKind, Request, Scope,
    Subscribe, Up,
    accounts::{AccountSummary, BeginLogin, Removed},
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
    #[wasm_bindgen(js_name = deleteDatabases, catch)]
    async fn delete_databases(prefix: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = mediaSessionSet, catch)]
    async fn media_session_set(
        slot: &str,
        base_url: &str,
        access_token: &str,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = mediaSessionRemove, catch)]
    async fn media_session_remove(slot: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(js_name = openBus)]
    fn open_bus(name: &str, on_message: &js_sys::Function) -> JsValue;
    #[wasm_bindgen(js_name = postBus)]
    fn post_bus(channel: &JsValue, message: JsValue);
    #[wasm_bindgen(js_name = closeBus)]
    fn close_bus(channel: &JsValue);
    #[wasm_bindgen(js_name = storeUpgraded)]
    fn store_upgraded(name: &str);
}

/// The bus of one build of the app. Workers of another build, which tabs
/// of another version start, never hear this one: their messages may not
/// mean the same.
fn bus_name(build: &str) -> String {
    format!("dirac-backend:{build}")
}
/// The name of the hub worker. Account workers are named by `ACCOUNT_PREFIX`
/// and their slot.
const HUB: &str = "dirac-hub";
const ACCOUNT_PREFIX: &str = "dirac-account-";
/// How long the hub waits for an account's worker to say it is wiping
/// itself, before it takes it that no worker runs the account and deletes
/// the account's data directly.
const WIPE_PATIENCE: Duration = Duration::from_secs(5);
/// How long a worker that is wiping its account may take: ending the
/// session on a slow homeserver, and deleting the stores.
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
    let serializer = serde_wasm_bindgen::Serializer::json_compatible();
    value.serialize(&serializer).unwrap_or(JsValue::NULL)
}

#[derive(Default)]
struct WebHost {
    /// Files a tab handed over, until a command takes them.
    files: RefCell<HashMap<String, Vec<u8>>>,
}

impl WebHost {
    fn store_prefix(slot: &str) -> String {
        format!("dirac-{slot}")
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

    fn store_location(&self, slot: &str) -> String {
        Self::store_prefix(slot)
    }

    async fn delete_stores(&self, slot: &str) -> Result<(), String> {
        // The SDK names its databases `<location>::<store>`.
        delete_databases(&format!("{}::", Self::store_prefix(slot)))
            .await
            .map_err(js_error)
    }

    async fn load(&self, key: &str) -> Result<Option<String>, String> {
        kv_get(key)
            .await
            .map(|value| value.as_string())
            .map_err(js_error)
    }

    async fn save(&self, key: &str, value: &str) -> Result<(), String> {
        kv_set(key, value).await.map_err(js_error)
    }

    async fn remove(&self, key: &str) -> Result<(), String> {
        kv_remove(key).await.map_err(js_error)
    }

    async fn set_media_session(
        &self,
        slot: &str,
        session: Option<MediaSession>,
    ) -> Result<(), String> {
        // The service worker reads these and adds the token to media
        // requests, so pages load media by plain address.
        match session {
            Some(session) => {
                media_session_set(slot, &session.homeserver, &session.access_token).await
            }
            None => media_session_remove(slot).await,
        }
        .map_err(js_error)
    }

    async fn take_file(&self, id: &str) -> Option<Vec<u8>> {
        self.files.borrow_mut().remove(id)
    }
}

/// What the workers tell each other.
#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Bus {
    /// The hub started: accounts announce themselves again.
    Hello,
    /// An account's current summary.
    Summary { summary: AccountSummary },
    /// The hub removes an account; its worker wipes itself.
    Wipe { slot: String },
    /// The account's worker took the `Wipe` up.
    Wiping { slot: String },
    /// How the wipe went: the account is kept if it failed.
    Wiped {
        slot: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<BackendError>,
        #[serde(default)]
        session_ended: bool,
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
        let (error, existing) = match answer {
            Ok(Claim::Made) => (None, None),
            Ok(Claim::Existing { device_id }) => (None, Some(Existing { device_id })),
            Err(error) => (Some(error), None),
        };
        Bus::Claimed {
            slot,
            nonce,
            error,
            existing,
        }
    }
}

/// How long an account waits for the hub to answer a claim.
const CLAIM_PATIENCE: Duration = Duration::from_secs(10);

/// An account's claims, made through the hub, which keeps the registry.
struct BusClaims {
    channel: RefCell<std::rc::Weak<Channel>>,
    next: std::cell::Cell<u32>,
    waiting: RefCell<HashMap<u32, oneshot::Sender<Result<Claim, BackendError>>>>,
}

impl BusClaims {
    async fn ask(&self, message: impl FnOnce(u32) -> Bus) -> Result<Claim, BackendError> {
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

    fn answered(&self, nonce: u32, answer: Result<Claim, BackendError>) {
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
        self.ask(|nonce| Bus::Claim {
            slot: slot.to_owned(),
            nonce,
            user_id: user_id.to_owned(),
            attempt: attempt.to_owned(),
        })
        .await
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
            if let Ok(message) = serde_wasm_bindgen::from_value::<Bus>(data) {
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
    host: Arc<dyn Host>,
    app: Arc<AppBackend>,
    channel: RefCell<Option<Channel>>,
    /// Accounts being removed, waiting for their worker to take the wipe up
    /// and then to say how it went.
    wiping: RefCell<HashMap<String, Wiping>>,
}

struct Wiping {
    taken: Option<oneshot::Sender<()>>,
    done: Option<oneshot::Sender<Result<bool, BackendError>>>,
}

enum Role {
    Hub(Rc<Hub>),
    Account {
        account: AccountBackend,
        /// None once the worker has stopped.
        channel: RefCell<Option<Rc<Channel>>>,
    },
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

#[wasm_bindgen]
impl Worker {
    /// Starts the backend this worker is for, decided by its name. `build`
    /// names the build of the app the worker belongs to.
    pub async fn start(name: String, build: String) -> Result<Worker, JsValue> {
        console_error_panic_hook::set_once();
        // A newer version of the app, in another tab, upgraded the stores
        // this worker has open: they closed, and the worker stops.
        matrix_sdk_indexeddb::set_upgrade_listener(store_upgraded);
        let web_host = Arc::new(WebHost::default());
        let host: Arc<dyn Host> = web_host.clone();
        let role = if name == HUB {
            Role::Hub(
                Hub::start(host, &build)
                    .await
                    .map_err(|e| JsValue::from_str(&e.to_string()))?,
            )
        } else if let Some(slot) = name.strip_prefix(ACCOUNT_PREFIX) {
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

    /// Stops the backend, for a newer version of the app to take over: an
    /// account stops syncing and lets go of its stores, the hub stops
    /// answering. Every tab's streams end.
    pub async fn shutdown(&self) {
        for (_, connection) in self.connections.borrow_mut().drain() {
            connection.close();
        }
        match &self.role {
            Role::Hub(hub) => {
                hub.channel.borrow_mut().take();
            }
            Role::Account { account, channel } => {
                channel.borrow_mut().take();
                account.shutdown().await;
            }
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
        let Some(conn) = self.connections.borrow().get(&id).cloned() else {
            return;
        };
        let Ok(up) = serde_wasm_bindgen::from_value::<Up>(message) else {
            return;
        };
        match up {
            Up::Req {
                id, method, params, ..
            } => {
                let request = match Request::parse(&method, params) {
                    Ok(request) => request,
                    Err(error) => return conn.respond::<()>(id, Err(error.into())),
                };
                match (&self.role, request.scope()) {
                    (Role::Hub(hub), Scope::App) => {
                        let hub = hub.clone();
                        spawn(async move {
                            let result = hub.request(request).await;
                            conn.respond(id, result);
                        });
                    }
                    (Role::Account { account, .. }, Scope::Account) => {
                        account.request(&conn, id, request)
                    }
                    _ => conn.respond::<()>(
                        id,
                        Err(BackendError::bad_request("sent to the wrong worker")),
                    ),
                }
            }
            Up::Sub {
                id, stream, params, ..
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
                        });
                        conn.add_sub(id, task);
                    }
                    (Role::Account { account, .. }, Scope::Account) => {
                        account.subscribe(&conn, id, subscribe)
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
                let (channel, account) = (channel.clone(), account.clone());
                spawn(async move {
                    let (error, session_ended) = match account.wipe().await {
                        Ok(ended) => (None, ended),
                        Err(error) => {
                            tracing::error!(%error, "could not wipe the account");
                            (Some(error), false)
                        }
                    };
                    if let Some(channel) = channel.upgrade() {
                        channel.post(&Bus::Wiped {
                            slot,
                            error,
                            session_ended,
                        });
                    }
                });
            }
            Bus::Claimed {
                slot,
                nonce,
                error,
                existing,
            } if slot == account.slot() => {
                claims.answered(
                    nonce,
                    match (error, existing) {
                        (Some(error), _) => Err(error),
                        (None, Some(Existing { device_id })) => Ok(Claim::Existing { device_id }),
                        (None, None) => Ok(Claim::Made),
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
        account,
        channel: RefCell::new(Some(channel)),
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
        app.end_unended_later();
        for slot in abandoned {
            // A login that was never finished left at most empty stores.
            let _ = host.remove(&format!("session/{slot}")).await;
            let _ = host.delete_stores(&slot).await;
        }
        let hub = Rc::new(Hub {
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
                Bus::Hello | Bus::Wipe { .. } | Bus::Claimed { .. } => {}
            }
        });
        channel.post(&Bus::Hello);
        *hub.channel.borrow_mut() = Some(channel);
        for slot in removing {
            // A removal that stopped part way is finished.
            let hub = hub.clone();
            spawn(async move {
                if let Err(error) = hub.wipe(&slot).await {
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
    /// a removal that fails can be tried again.
    async fn remove(&self, slot: &str) -> Result<bool, BackendError> {
        // Recorded before anything goes: a login of its user no longer
        // switches to it, and a removal that stops part way is finished.
        self.app.mark_removing(slot).await?;
        self.wipe(slot).await
    }

    /// Wipes an account whose removal has been recorded, and drops it from
    /// the registry once its data is gone.
    async fn wipe(&self, slot: &str) -> Result<bool, BackendError> {
        let (taken, was_taken) = oneshot::channel();
        let (done, finished) = oneshot::channel();
        self.wiping.borrow_mut().insert(
            slot.to_owned(),
            Wiping {
                taken: Some(taken),
                done: Some(done),
            },
        );
        self.post(&Bus::Wipe {
            slot: slot.to_owned(),
        });
        let wiped = async {
            let timeout = sleep(WIPE_PATIENCE);
            pin_mut!(was_taken, timeout);
            if let Either::Right(_) = select(was_taken, timeout).await {
                // No worker runs this account. Should one still have its
                // stores open, their deletion fails rather than waits.
                return wipe_stored(self.host.as_ref(), slot).await;
            }
            let timeout = sleep(WIPING_PATIENCE);
            pin_mut!(finished, timeout);
            match select(finished, timeout).await {
                Either::Left((Ok(result), _)) => result,
                Either::Left((Err(_), _)) | Either::Right(_) => Err(BackendError::internal(
                    "the account's worker did not finish removing it",
                )),
            }
        }
        .await;
        self.wiping.borrow_mut().remove(slot);
        let session_ended = wiped?;
        self.app.remove(slot).await?;
        Ok(session_ended)
    }

    async fn request(&self, request: Request) -> Result<Value, BackendError> {
        match request {
            Request::AppHello(p) => reply::<AppHello>(self.app.hello(p)?),
            Request::AppGetState(_) => reply::<AppGetState>(self.app.app_state()),
            Request::AccountsBeginLogin(_) => {
                // The tab starts the account's worker by talking to it.
                let slot = self.app.begin_login().await?;
                reply::<AccountsBeginLogin>(BeginLogin {
                    account: pending_key(&slot),
                })
            }
            Request::AccountsRemove(p) => {
                let slot = self
                    .app
                    .slot_of(&p.account)
                    .ok_or_else(|| BackendError::not_found(format!("no account {}", p.account)))?;
                reply::<AccountsRemove>(Removed {
                    session_ended: self.remove(&slot).await?,
                })
            }
            Request::AccountsReorder(p) => {
                reply::<AccountsReorder>(self.app.reorder(&p.accounts).await?)
            }
            Request::AccountsSetLabel(p) => {
                reply::<AccountsSetLabel>(self.app.set_label(&p.account, p.label).await?)
            }
            Request::AccountsSetActive(p) => {
                reply::<AccountsSetActive>(self.app.set_active(&p.account).await?)
            }
            other => Err(BackendError::bad_request(format!(
                "{} is not an app command",
                other.name()
            ))),
        }
    }
}
