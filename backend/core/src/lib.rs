//! The Dirac backend: matrix-rust-sdk behind the protocol the UI speaks.
//!
//! This crate has no host dependencies and compiles for native targets and
//! for `wasm32`. A host gives it storage ([`Host`]) and a way to deliver
//! messages to the UI ([`Sink`]), and feeds it the UI's messages.
//!
//! [`Backend`] runs the registry and every account in one process, which is
//! what the desktop and mobile apps and the bouncer do. The web host runs
//! [`AppBackend`] and each [`AccountBackend`] in workers of their own.

#![recursion_limit = "256"]
// Nothing is shared across threads on the web, where the SDK's types are
// not `Send`; the same code is on native targets, where they are.
#![cfg_attr(target_family = "wasm", allow(clippy::arc_with_non_send_sync))]

pub mod account;
pub mod app;
pub mod conn;
pub mod error;
pub mod host;
pub mod log_redact;
#[cfg(not(target_family = "wasm"))]
pub mod media_http;
#[cfg(not(target_family = "wasm"))]
pub mod page_journal;
#[cfg(not(target_family = "wasm"))]
pub mod page_storage;
#[cfg(not(target_family = "wasm"))]
pub mod prefetch;
pub mod push;
#[cfg(not(target_family = "wasm"))]
pub mod runtime;
#[cfg(not(target_family = "wasm"))]
pub mod store_conversion;
#[cfg(not(target_family = "wasm"))]
pub mod store_key;
#[cfg(feature = "test-hooks")]
pub mod test_hooks;
#[cfg(not(target_family = "wasm"))]
pub(crate) mod transport;
#[cfg(not(target_family = "wasm"))]
pub mod tweets;
#[cfg(not(target_family = "wasm"))]
pub use transport::{LinkedAsk, public as is_public_address};
pub mod util;

use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

pub use account::AccountBackend;
pub use account::MediaOwner;
pub use account::cut_text;
#[cfg(feature = "own-calls")]
pub use account::own_call;
#[cfg(not(target_family = "wasm"))]
pub use account::{Budget, MediaDownload, Session, Within};
pub use account::{came_back, set_in_background};
pub use app::AppBackend;
pub use conn::{Connection, Emitter, Sink};
pub use dirac_protocol as protocol;
use dirac_protocol::{
    AccountsBeginLogin, AccountsRemove, AccountsReorder, AccountsSetActive, AccountsSetLabel,
    AppDismissRetired, AppDismissSessionsLeft, AppGetState, AppHello, BackendError, Command,
    Request, Scope, StorageGetUse, Subscribe, Up,
    accounts::{AccountSummary, BeginLogin, Removed},
    storage::{AccountUse, StorageUse},
};
#[cfg(not(target_family = "wasm"))]
use dirac_protocol::{
    PrefetchClear, PrefetchGetState, PrefetchSetSettings, PushSetToken, push::SetPushTokenParams,
};
pub use host::{Host, MediaSession, StoresSize};
use matrix_sdk::executor::spawn;
use serde_json::Value;

use crate::{
    app::{Cleanup, pending_key},
    conn::to_json,
    error::Result,
};

struct Inner {
    host: Arc<dyn Host>,
    app: Arc<AppBackend>,
    /// Every account, by slot.
    accounts: Mutex<HashMap<String, AccountBackend>>,
    /// Whether the app is in the background, where no account syncs but
    /// the one in a call (`in_call`).
    background: AtomicBool,
    /// The slot of the account in a call the host keeps going, also in the
    /// background (`Backend::set_call`).
    in_call: Mutex<Option<String>>,
    /// Taken by a change of the push token.
    #[cfg(not(target_family = "wasm"))]
    push_turn: tokio::sync::Mutex<()>,
    #[cfg(not(target_family = "wasm"))]
    notification_media: std::sync::OnceLock<reqwest::Client>,
}

/// How long a host that is about to end the process waits for a session
/// renewal under way to be answered and stored (`Backend::close_renewals`):
/// the renewal's own wait for the answer to the send under way (the SDK fork
/// gives it 120 s; once renewals are closed it sends nothing more, even
/// after a failure it would otherwise send again for), and the store after
/// it.
pub const RENEWAL_PATIENCE: std::time::Duration = std::time::Duration::from_secs(130);

/// The registry and every account in one process.
#[derive(Clone)]
pub struct Backend {
    inner: Arc<Inner>,
}

fn reply<C: Command>(result: C::Result) -> Result<Value> {
    to_json(&result)
}

impl Backend {
    /// Loads the registry and starts every account in it.
    pub async fn start(host: Arc<dyn Host>) -> Result<Self> {
        Self::start_with_background(host, false).await
    }

    /// `start`, with `background` in force before any account starts: in the
    /// background (`set_background`) no account syncs until the app comes
    /// to the front. What a host that starts for a push, without a window,
    /// calls with `true`: then an account's stored session is restored only
    /// once a push names the account or the app comes to the front, so
    /// that a push waits for its own account's restore alone, and the
    /// others cost nothing meanwhile.
    pub async fn start_with_background(host: Arc<dyn Host>, background: bool) -> Result<Self> {
        let app::Loaded {
            app,
            slots,
            abandoned,
            mut removing,
        } = AppBackend::load(host.clone()).await?;
        let backend = Self {
            inner: Arc::new(Inner {
                host: host.clone(),
                app,
                accounts: Mutex::new(HashMap::new()),
                background: AtomicBool::new(background),
                in_call: Mutex::default(),
                #[cfg(not(target_family = "wasm"))]
                push_turn: tokio::sync::Mutex::new(()),
                #[cfg(not(target_family = "wasm"))]
                notification_media: std::sync::OnceLock::new(),
            }),
        };
        for slot in abandoned {
            // A login that was never finished left at most empty stores and
            // perhaps a session to end. Nothing else runs this process's
            // accounts. Recorded as a removal before anything goes, and
            // finished with the removals below.
            match backend.inner.app.begin_prune(&slot).await {
                Ok(Some(_)) => removing.push(slot),
                Ok(None) => {}
                Err(error) => {
                    // Not used, and shown as a cleanup that stopped, until
                    // a removal of it can be recorded.
                    tracing::warn!(%error, %slot, "could not forget an unfinished login");
                    backend.inner.app.block(&slot);
                }
            }
        }
        for slot in slots {
            backend.inner.start_account(&slot, background);
        }
        for slot in removing {
            // An account its homeserver deleted, whose removal the app did
            // not live to finish: noted before any UI reads the app's state,
            // which tells the user once the account is gone.
            let deleted = backend
                .inner
                .app
                .cleanup_of(&slot)
                .is_some_and(|cleanup| cleanup.op == app::CleanupOp::Deleted);
            if deleted {
                let left = dirac_protocol::accounts::SessionLeft {
                    user_id: backend.inner.app.user_of(&slot),
                    never_reached: false,
                    deleted: true,
                };
                if let Err(error) = backend.inner.app.note_session_left(left).await {
                    tracing::warn!(%error, "could not keep a session left to tell");
                }
            }
            // A removal that stopped part way: its account does not start
            // again, and what is left of it goes.
            let inner = backend.inner.clone();
            spawn(async move {
                // Read before the removal deletes them.
                let user_id = inner.app.user_of(&slot);
                let never_reached = account::stored_never_reached(inner.host.as_ref(), &slot).await;
                match inner.finish_removal(&slot).await {
                    // Nobody waits on this removal: the UI tells the user at
                    // its next look at the app's state.
                    Ok(ended) if !deleted && (!ended || never_reached) => {
                        let left = dirac_protocol::accounts::SessionLeft {
                            user_id,
                            never_reached,
                            deleted: false,
                        };
                        if let Err(error) = inner.app.note_session_left(left).await {
                            tracing::warn!(%error, "could not keep a session left to tell");
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(%error, %slot, "could not finish removing an account")
                    }
                }
            });
        }
        // An account its homeserver deleted while the app runs did its part
        // of its removal; the rest is done here, as at a start.
        let mut wanted = backend.inner.app.wanted_removals();
        let weak = Arc::downgrade(&backend.inner);
        spawn(async move {
            while let Some(slot) = wanted.recv().await {
                let Some(inner) = weak.upgrade() else {
                    return;
                };
                if let Err(error) = inner.finish_removal(&slot).await {
                    tracing::warn!(%error, %slot, "could not finish removing a deleted account");
                }
            }
        });
        backend.inner.app.end_unended_later();
        Ok(backend)
    }

    /// Attaches a UI. Dropping the connection closes its streams.
    pub fn connect(&self, sink: Sink) -> Arc<Connection> {
        Connection::new(sink)
    }

    /// Takes in one message from a UI.
    pub fn handle(&self, conn: &Arc<Connection>, up: Up) {
        match up {
            Up::Req {
                id,
                account,
                sign_in,
                method,
                params,
            } => {
                let request = match Request::parse(&method, params) {
                    Ok(request) => request,
                    Err(error) => return conn.respond::<()>(id, Err(error.into())),
                };
                match request.scope() {
                    Scope::App => {
                        // The account a removal names is the one listed under
                        // that key now, never one signed in by the time its
                        // turn comes.
                        let slot = match &request {
                            Request::AccountsRemove(p) => {
                                match self.inner.app.slot_of(&p.account) {
                                    Some(slot) => Some(slot),
                                    None => {
                                        let error = BackendError::not_found(format!(
                                            "no account {}",
                                            p.account
                                        ));
                                        return conn.respond::<()>(id, Err(error));
                                    }
                                }
                            }
                            _ => None,
                        };
                        let inner = self.inner.clone();
                        let conn = conn.clone();
                        spawn(async move {
                            let beat = crate::conn::Beat::new(conn.clone(), id);
                            let result =
                                crate::conn::watched(beat, None, inner.app_request(request, slot))
                                    .await
                                    .unwrap_or_else(|| Err(BackendError::internal("given up")));
                            conn.respond(id, result);
                        });
                    }
                    Scope::Account => match self.inner.account(account.as_deref()) {
                        Ok(backend) => backend.request(conn, id, request, account, sign_in),
                        Err(error) => conn.respond::<()>(id, Err(error)),
                    },
                }
            }
            Up::Sub {
                id,
                account,
                sign_in,
                stream,
                params,
            } => {
                let emitter = Emitter::new(conn.clone(), id);
                let subscribe = match Subscribe::parse(&stream, params) {
                    Ok(subscribe) => subscribe,
                    Err(error) => return emitter.end(error.into()),
                };
                match subscribe.scope() {
                    Scope::App => {
                        let app = self.inner.app.clone();
                        let task = spawn(async move {
                            if let Err(error) = app.accounts_stream(&emitter).await {
                                emitter.end(error);
                            }
                            emitter.connection().sub_finished(id);
                        });
                        conn.add_sub(id, task);
                    }
                    Scope::Account => match self.inner.account(account.as_deref()) {
                        Ok(account) => account.subscribe(conn, id, subscribe, sign_in),
                        Err(error) => emitter.end(error),
                    },
                }
            }
            Up::Unsub { id } => conn.remove_sub(id),
            Up::Answer { id, result } => conn.answer(id, result),
        }
    }

    /// The content of a piece of media of an account, named by its MXID:
    /// what a host that serves media by URL answers with.
    pub async fn media_content(
        &self,
        account: &str,
        request: &matrix_sdk::media::MediaRequestParameters,
    ) -> Result<Vec<u8>> {
        let account = self.inner.account(Some(account))?;
        account.media_content(request).await
    }

    /// What this device keeps for `request` of an account, named by its MXID,
    /// from the pre-fetch or the media cache, without asking the homeserver:
    /// what a host that serves media by URL answers where only that is wanted.
    pub async fn kept_media(
        &self,
        account: &str,
        request: &matrix_sdk::media::MediaRequestParameters,
    ) -> Result<Option<Vec<u8>>> {
        let account = self.inner.account(Some(account))?;
        account.kept_media(request).await
    }

    /// What an account's media cache holds for `request`, named by its MXID,
    /// without asking the homeserver.
    pub async fn cached_media(
        &self,
        account: &str,
        request: &matrix_sdk::media::MediaRequestParameters,
    ) -> Result<Option<Vec<u8>>> {
        let account = self.inner.account(Some(account))?;
        account.cached_media(request).await
    }

    /// Notes that the media of `source` of an account, named by its MXID,
    /// were just served for `owner`, as a host does once it answered a media
    /// address that names one (see [`MediaOwner`]).
    pub async fn note_media_owner(
        &self,
        account: &str,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        owner: &MediaOwner,
    ) {
        if let Ok(account) = self.inner.account(Some(account)) {
            account.note_media_owner(source, owner).await;
        }
    }

    /// Whether the media of `source` of an account, named by its MXID, or
    /// what was shown for `owner`, belong to a message deleted while it ran:
    /// a host drops what it holds of them in memory.
    pub fn media_withdrawn(
        &self,
        account: &str,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        owner: Option<&MediaOwner>,
    ) -> bool {
        self.inner
            .account(Some(account))
            .is_ok_and(|account| account.media_withdrawn(source, owner))
    }

    /// Whether the media of `source` of an account, named by its MXID, as
    /// asked for `owner`, are those of a message deleted while it ran: a
    /// host answers that they are gone ([`AccountBackend::media_gone`]).
    pub fn media_gone(
        &self,
        account: &str,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        owner: Option<&MediaOwner>,
    ) -> bool {
        self.inner
            .account(Some(account))
            .is_ok_and(|account| account.media_gone(source, owner))
    }

    /// Artwork for a native notification, bound to the sign-in which
    /// received it. With no sender, this is the room's own artwork. `found`
    /// gets the picture kept from before at once, then the current one if
    /// it is another.
    #[cfg(not(target_family = "wasm"))]
    pub async fn notification_avatar(
        &self,
        account: &str,
        sign_in: &str,
        room: &str,
        sender: Option<&str>,
        found: impl FnMut(Vec<u8>),
    ) {
        let Ok(account) = self.inner.account(Some(account)) else {
            return;
        };
        let client = &self.inner.notification_media;
        if client.get().is_none()
            && let Ok(made) = crate::transport::notification_media_client(self.inner.host.proxy())
        {
            let _ = client.set(made);
        }
        if let Some(client) = client.get() {
            account
                .notification_avatar(sign_in, room, sender, client, found)
                .await;
        }
    }

    /// Starts a download of a whole file of an account, named by its MXID, a
    /// part at a time, from the homeserver: what a native host writes to disk
    /// when the user saves an attachment. `declared` is the size the event
    /// gives, which the file must have.
    #[cfg(not(target_family = "wasm"))]
    pub async fn download(
        &self,
        account: &str,
        source: &matrix_sdk::ruma::events::room::MediaSource,
        declared: Option<u64>,
    ) -> Result<MediaDownload> {
        let account = self.inner.account(Some(account))?;
        account.download(source, declared).await
    }

    /// Starts a download of a file linked from a message, at `url` (the
    /// picture of a link preview or a gallery, outside Matrix), a part at a
    /// time: what a native host writes to disk when the user saves it. It is
    /// fetched under the backend's rules for linked pictures, never with a
    /// token: from where `asked` allows (see [`LinkedAsk`]). A host says
    /// [`LinkedAsk::ByTheUsersSave`] only once the user picked where the file
    /// goes in the system's Save dialog, which no page can do for them.
    #[cfg(not(target_family = "wasm"))]
    pub async fn download_linked(&self, url: &str, asked: LinkedAsk) -> Result<MediaDownload> {
        MediaDownload::linked(url, self.inner.host.proxy(), asked).await
    }

    /// A whole file of an account, named by its MXID, as
    /// [`Self::media_content`] answers it, if it has at most `limit` bytes:
    /// a larger one is not fetched, and its size is answered when known.
    /// With a `budget`, the read takes its share of it first.
    #[cfg(not(target_family = "wasm"))]
    pub async fn media_content_within(
        &self,
        account: &str,
        request: &matrix_sdk::media::MediaRequestParameters,
        limit: u64,
        budget: Option<&Budget>,
    ) -> Result<Within> {
        let account = self.inner.account(Some(account))?;
        account.media_content_within(request, limit, budget).await
    }

    /// The first `bytes` of a file of an account, named by its MXID, that is
    /// not encrypted. The homeserver's transfer ends there; the media cache
    /// is read, and not written.
    #[cfg(not(target_family = "wasm"))]
    pub async fn media_head(
        &self,
        account: &str,
        request: &matrix_sdk::media::MediaRequestParameters,
        bytes: usize,
    ) -> Result<Vec<u8>> {
        let account = self.inner.account(Some(account))?;
        account.media_head(request, bytes).await
    }

    /// Whether an account, named by its MXID, is logged in or being
    /// restored: what a host checks before it answers from what it keeps
    /// for the account.
    pub fn may_be_logged_in(&self, account: &str) -> bool {
        self.inner
            .account(Some(account))
            .is_ok_and(|account| account.may_be_logged_in())
    }

    /// The session of an account, named by its MXID, when it is logged in
    /// now: what a host ties what it keeps for the account to.
    #[cfg(not(target_family = "wasm"))]
    pub fn session(&self, account: &str) -> Option<Session> {
        self.inner.account(Some(account)).ok()?.session()
    }

    /// The homeserver's base URL of an account, named by its MXID, when it
    /// is logged in now.
    #[cfg(not(target_family = "wasm"))]
    pub fn homeserver(&self, account: &str) -> Option<String> {
        self.inner.account(Some(account)).ok()?.homeserver()
    }

    /// The addresses of an account's own call services, named by its MXID,
    /// when it is logged in now.
    #[cfg(not(target_family = "wasm"))]
    pub async fn call_services(&self, account: &str) -> Option<Vec<String>> {
        let account = self.inner.account(Some(account)).ok()?;
        account.call_services().await
    }

    /// Passes this account's current access token directly to the native
    /// clipboard writer. The token is never a protocol reply.
    #[cfg(not(target_family = "wasm"))]
    pub fn copy_access_token(
        &self,
        account: &str,
        write_clipboard: impl FnOnce(String) -> Result<()>,
    ) -> Result<()> {
        self.inner
            .account(Some(account))?
            .copy_access_token(write_clipboard)
    }

    /// Tells the backend the app went to the background (Android paused it)
    /// or came back: in the background no account asks about presence or
    /// tells its own, and every account's sync says offline. Also before
    /// the backend starts: [`set_in_background`].
    pub fn set_in_background(&self, background: bool) {
        set_in_background(background);
        for account in self.inner.accounts.lock().unwrap().values() {
            account.wake_presence();
        }
    }

    /// Stops every account's sync while the app is in the background, and
    /// starts them again once it is back. An account added meanwhile
    /// follows. The host says when, after a grace period of its choosing.
    pub fn set_background(&self, background: bool) {
        self.inner.background.store(background, Ordering::SeqCst);
        self.inner.apply_background();
    }

    /// The account whose call the host keeps going while the app is in the
    /// background, or none any more: that one alone goes on syncing there,
    /// as in front. Who joins the call late sends the keys of their sound
    /// and picture as messages of the sync, and who left is known from it.
    /// Once there is no such call, it follows the app as the others do.
    pub fn set_call(&self, account: Option<&str>) {
        let slot = account.and_then(|account| self.inner.app.slot_of(account));
        self.inner.set_call_slot(slot);
    }

    /// Joins the call of a room with an account, named by its MXID, without
    /// Element Call: an experiment (`account/own_call.rs`).
    #[cfg(feature = "own-calls")]
    pub async fn own_call(
        &self,
        account: &str,
        room_id: String,
        begin: own_call::Begin,
        media: own_call::Media,
    ) -> Result<own_call::OwnCall> {
        let account = self.inner.account(Some(account))?;
        let proxy = self.inner.host.proxy();
        account.own_call(room_id, begin, proxy, media).await
    }

    /// Waits until every account's sync has stopped, after
    /// `set_background(true)`, for `patience` at most; says whether they
    /// have. For a host whose system suspends the app next.
    pub async fn syncs_stopped(&self, patience: std::time::Duration) -> bool {
        let accounts: Vec<_> = (self.inner.accounts.lock().unwrap().values())
            .cloned()
            .collect();
        let stopped = futures_util::future::join_all(
            (accounts.iter()).map(|account| account.sync_stopped(patience)),
        );
        stopped.await.into_iter().all(|stopped| stopped)
    }

    /// The system is short of memory: every account lets go of the
    /// timelines no screen can be showing. Never for the app merely being
    /// hidden: its rooms would open cold on return.
    pub async fn release_under_pressure(&self) {
        let accounts: Vec<_> = self
            .inner
            .accounts
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        for account in accounts {
            account.release_under_pressure().await;
        }
    }

    /// Hands the backend this device's push token, or says it has none
    /// (`push.setToken`): what the host calls when the platform gives it a
    /// token, a new one, or takes it away. It is kept for the next start,
    /// and every account sets its pusher with it, or deletes it.
    #[cfg(not(target_family = "wasm"))]
    pub async fn set_push_token(&self, token: SetPushTokenParams) -> Result<()> {
        self.inner.set_push_token(token).await
    }

    /// Handles a push the platform delivered: finds the account by the
    /// push's tag and, unless its sync runs and tells about the event
    /// itself, fetches the event, decrypts it, and judges it by this
    /// device's rules. What notifies goes out on the account's
    /// `notifications` stream, as the sync's own notifications do; a push
    /// that says nothing is unread any more goes out on `readElsewhere`.
    /// Returns once that is done. Pushes may be handed over at once; those
    /// of one account are handled one after the other.
    #[cfg(not(target_family = "wasm"))]
    pub async fn push(&self, push: push::Push) -> push::PushOutcome {
        self.push_within(push, push::PUSH_BUDGET).await
    }

    /// `push`, answered within `budget` whatever happens: the host's own
    /// budget for one push, from when it handed it over.
    #[cfg(not(target_family = "wasm"))]
    pub async fn push_within(
        &self,
        push: push::Push,
        budget: std::time::Duration,
    ) -> push::PushOutcome {
        let deadline = matrix_sdk::ruma::time::Instant::now() + budget;
        self.inner.push(push, deadline).await
    }

    /// The account (its Matrix ID) whose pusher carries `tag`; None when no
    /// account here has it, an error when that cannot be told now.
    #[cfg(not(target_family = "wasm"))]
    pub async fn account_of_push(&self, tag: &str) -> Result<Option<String>> {
        let Some((slot, sign_in)) = self.inner.slot_of_tag(tag).await? else {
            return Ok(None);
        };
        // A slot signed in anew without a pusher keeps the earlier tag.
        let accounts = self.inner.app.accounts();
        let now = accounts.iter().find(|one| one.slot == slot);
        if now.is_some_and(|one| one.sign_in.as_ref().is_some_and(|now| *now != sign_in)) {
            return Ok(None);
        }
        // Asked of the registry: an account being restored does not say yet
        // who it is.
        Ok(self.inner.app.user_of(&slot))
    }

    /// The push token the accounts' pushers carry, as it was given last, in
    /// this run or an earlier one.
    #[cfg(not(target_family = "wasm"))]
    pub fn push_token(&self) -> Option<SetPushTokenParams> {
        self.inner.app.push_token()
    }

    /// Catches up the account of `tag`, whose oldest alerts the device's
    /// push queue collapsed into one: announces what is still unread in
    /// `rooms` by this device's rules, as a push of each would, answered
    /// within `budget` (the outcomes of `push`).
    #[cfg(not(target_family = "wasm"))]
    pub async fn catch_up_within(
        &self,
        tag: String,
        rooms: push::CatchUpRooms,
        budget: std::time::Duration,
    ) -> push::PushOutcome {
        let deadline = matrix_sdk::ruma::time::Instant::now() + budget;
        match self.inner.account_of_tag(&tag).await {
            Ok(Some((account, sign_in))) => {
                account.catch_up(&sign_in, &tag, &rooms, deadline).await
            }
            Ok(None) => push::PushOutcome::UnknownAccount,
            Err(outcome) => outcome,
        }
    }

    /// Has the account of `tag` sync for a moment, for a host whose app is
    /// in the background and that handled all its pushes: what they told of
    /// is there when the app opens. Takes `budget` at the most, and
    /// [`push::BRIEF_SYNC_BUDGET`]; see `account::brief`.
    #[cfg(not(target_family = "wasm"))]
    pub async fn sync_briefly_within(
        &self,
        tag: String,
        budget: std::time::Duration,
    ) -> push::BriefSync {
        let deadline = matrix_sdk::ruma::time::Instant::now() + budget.min(push::BRIEF_SYNC_BUDGET);
        match self.inner.account_of_tag(&tag).await {
            Ok(Some((account, sign_in))) => account.sync_briefly(&sign_in, deadline).await,
            Ok(None) => push::BriefSync::UnknownAccount,
            Err(_) => push::BriefSync::Failed,
        }
    }

    /// Ends every account's brief sync under way: its host has no more time
    /// for it, or a push came.
    #[cfg(not(target_family = "wasm"))]
    pub fn end_brief_syncs(&self) {
        self.inner.end_brief_syncs();
    }

    /// Waits until no account is restoring its stored session any more, and
    /// tells how many accounts there are and how many of them are signed in.
    /// A host that started the backend for one job (a push, without a
    /// window) learns when it can be done. An account whose restore waits
    /// to begin (a start without a window) is not waited for, and does not
    /// count as signed in.
    pub async fn restored(&self) -> (usize, usize) {
        let accounts: Vec<_> = self
            .inner
            .accounts
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        let mut ready = 0;
        for account in &accounts {
            if !account.begun() {
                continue;
            }
            let mut summaries = account.summary();
            let mut phase = account.current_summary().phase;
            while phase == dirac_protocol::accounts::AccountPhase::Restoring {
                match summaries.next().await {
                    Some(summary) => phase = summary.phase,
                    None => break,
                }
            }
            if phase == dirac_protocol::accounts::AccountPhase::Ready {
                ready += 1;
            }
        }
        (accounts.len(), ready)
    }

    /// Waits for every account's session renewal under way to be stored,
    /// and lets none start after it, before the process is ended without a
    /// shutdown (`AccountBackend::close_renewals`).
    pub async fn close_renewals(&self) {
        let accounts: Vec<_> = self
            .inner
            .accounts
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        futures_util::future::join_all(accounts.iter().map(AccountBackend::close_renewals)).await;
    }

    /// Waits until no account's session renewal is under way, its answer
    /// stored or the renewal failed; others may start after it. For a host
    /// whose system suspends the app, and may end it then, but which goes on
    /// when it does not.
    pub async fn renewals_ended(&self) {
        let accounts: Vec<_> = (self.inner.accounts.lock().unwrap().values())
            .cloned()
            .collect();
        let ended = accounts.iter().map(|account| async {
            let mut renewals = account.renewals();
            // An error says that the account is gone, and its renewals too.
            let _ = renewals.wait_for(|under_way| !under_way).await;
        });
        futures_util::future::join_all(ended).await;
    }

    /// `close_renewals` for at most `patience`; says whether every renewal
    /// under way was stored in that time.
    pub async fn close_renewals_within(&self, patience: std::time::Duration) -> bool {
        matrix_sdk::timeout::timeout(self.close_renewals(), patience)
            .await
            .is_ok()
    }

    /// Waits until a session renewal of an account that is here now is under
    /// way: for good if none ever is. For a host that asks its system for
    /// time while one is (`renewals_ended`).
    pub async fn renewal_began(&self) {
        use futures_util::StreamExt;
        let accounts: Vec<_> = (self.inner.accounts.lock().unwrap().values())
            .cloned()
            .collect();
        let mut began: futures_util::stream::FuturesUnordered<_> = (accounts.iter())
            .map(|account| async {
                let mut renewals = account.renewals();
                renewals.wait_for(|under_way| *under_way).await.is_ok()
            })
            .collect();
        while let Some(began) = began.next().await {
            // Otherwise the account is gone.
            if began {
                return;
            }
        }
        std::future::pending().await
    }

    /// Stops every account's sync, before the process exits.
    pub async fn shutdown(&self) {
        let accounts: Vec<_> = self
            .inner
            .accounts
            .lock()
            .unwrap()
            .values()
            .cloned()
            .collect();
        // Together, so that an account that is slow to stop does not take
        // the time the others have.
        futures_util::future::join_all(accounts.iter().map(AccountBackend::shutdown)).await;
    }
}

impl Inner {
    /// What the pusher of the account of `slot` carries now: this device's
    /// push token, unless the account stays quiet where a push shows by
    /// itself.
    #[cfg(not(target_family = "wasm"))]
    fn push_target(&self, slot: &str) -> Option<Arc<account::pushers::Target>> {
        let token = self.app.push_token()?;
        let accounts = self.app.accounts();
        account::pushers::Target::of_account(&token, &accounts, slot).map(Arc::new)
    }

    /// Hands every account what its pusher carries, after the token, the
    /// accounts or which of them stay quiet changed. An account whose own
    /// did not change does nothing.
    #[cfg(not(target_family = "wasm"))]
    fn set_push_targets(&self) {
        for (slot, account) in self.accounts.lock().unwrap().iter() {
            account.set_push_target(self.push_target(slot));
        }
    }

    /// The `prefetch.*` commands of the app, where the host has the
    /// pre-fetch.
    #[cfg(not(target_family = "wasm"))]
    async fn prefetch_request(&self, request: Request) -> Result<Value> {
        let service = self
            .host
            .prefetch()
            .ok_or_else(|| BackendError::unsupported("this app does not pre-fetch media"))?;
        // The store's work is disk work: off the async threads.
        let blocking = |f: Box<dyn FnOnce() -> std::result::Result<(), String> + Send>| async move {
            tokio::task::spawn_blocking(f)
                .await
                .map_err(|e| BackendError::internal(e.to_string()))?
                .map_err(BackendError::internal)
        };
        match request {
            Request::PrefetchGetState(_) => reply::<PrefetchGetState>(service.state()),
            Request::PrefetchSetSettings(settings) => {
                blocking(Box::new(move || service.set_settings(settings))).await?;
                reply::<PrefetchSetSettings>(())
            }
            Request::PrefetchClear(_) => {
                blocking(Box::new(move || service.clear())).await?;
                reply::<PrefetchClear>(())
            }
            other => Err(BackendError::bad_request(format!(
                "{} is not a pre-fetch command",
                other.name()
            ))),
        }
    }

    #[cfg(target_family = "wasm")]
    async fn prefetch_request(&self, _request: Request) -> Result<Value> {
        Err(BackendError::unsupported(
            "the web app does not pre-fetch media",
        ))
    }

    /// `storage.use`.
    async fn storage_use(&self) -> StorageUse {
        let mut accounts = Vec::new();
        for AccountSummary { account, slot, .. } in self.app.accounts() {
            if let Some(StoresSize {
                rooms,
                media,
                index,
            }) = self.host.stores_size(&slot).await
            {
                accounts.push(AccountUse {
                    account,
                    rooms,
                    media,
                    index,
                });
            }
        }
        StorageUse { accounts }
    }

    #[cfg(not(target_family = "wasm"))]
    async fn set_push_token(&self, token: SetPushTokenParams) -> Result<()> {
        let target = account::pushers::Target::from_params(&token)?;
        // One at a time, so that the accounts follow the token stored last.
        let _turn = self.push_turn.lock().await;
        self.app
            .set_push_token(target.is_some().then_some(token))
            .await?;
        self.set_push_targets();
        Ok(())
    }

    #[cfg(not(target_family = "wasm"))]
    async fn push(
        &self,
        push: push::Push,
        deadline: matrix_sdk::ruma::time::Instant,
    ) -> push::PushOutcome {
        // It is told first, whichever account it is for. One that only
        // counts holds nothing up.
        if push.event_id.is_some() {
            self.end_brief_syncs();
        }
        match self.account_of_tag(&push.tag).await {
            Ok(Some((account, sign_in))) => account.push(&sign_in, &push, deadline).await,
            Ok(None) => push::PushOutcome::UnknownAccount,
            Err(outcome) => outcome,
        }
    }

    #[cfg(not(target_family = "wasm"))]
    fn end_brief_syncs(&self) {
        for account in self.accounts.lock().unwrap().values() {
            account.end_brief_sync();
        }
    }

    /// The account whose pusher carries `tag`, and the sign-in the tag is
    /// of; None when no account here has it.
    #[cfg(not(target_family = "wasm"))]
    async fn account_of_tag(
        &self,
        tag: &str,
    ) -> std::result::Result<Option<(AccountBackend, String)>, push::PushOutcome> {
        let found = self.slot_of_tag(tag).await;
        let Some((slot, sign_in)) = found.map_err(push::PushOutcome::Failed)? else {
            return Ok(None);
        };
        let account = self.accounts.lock().unwrap().get(&slot).cloned();
        Ok(account.map(|account| {
            // Restored now, if its restore waited for this.
            account.begin();
            (account, sign_in)
        }))
    }

    /// The slot of the account whose pusher carries `tag`, and the sign-in
    /// the tag is of.
    #[cfg(not(target_family = "wasm"))]
    async fn slot_of_tag(&self, tag: &str) -> Result<Option<(String, String)>> {
        let slots: Vec<String> = self.accounts.lock().unwrap().keys().cloned().collect();
        // The tag is read from what each account keeps, so that a push that
        // started the process finds its account before any is restored.
        for slot in slots {
            let record = match account::pushers::stored_record(self.host.as_ref(), &slot).await {
                Ok(Some(record)) => record,
                Ok(None) => continue,
                // Unreadable now, perhaps the one asked for: tried again.
                Err(error) => {
                    tracing::warn!(%slot, "could not read an account's push tag");
                    return Err(error);
                }
            };
            if record.tag == tag {
                return Ok(Some((slot, record.sign_in)));
            }
        }
        Ok(None)
    }

    /// Wipes an account whose removal has been recorded and drops it from
    /// the registry. The entry stays until everything stored for it is
    /// gone. Says whether the homeserver took the end of its session.
    async fn finish_removal(&self, slot: &str) -> Result<bool> {
        let cleanup = self.app.cleanup_of(slot).unwrap_or_else(Cleanup::removal);
        self.app.cleanup_running(slot, true);
        let removed = async {
            let account = self.accounts.lock().unwrap().get(slot).cloned();
            let session_ended = match account {
                Some(account) => account.wipe().await?,
                // Not running: what it stored is all that is left, and the
                // sign-in it holds is recorded before its session goes.
                None => {
                    let located =
                        account::located(self.host.as_ref(), slot, cleanup.clone()).await?;
                    if located != cleanup {
                        self.app.begin_cleanup(slot, located).await?;
                    }
                    let cleanup = self.app.cleanup_of(slot).unwrap_or_else(Cleanup::removal);
                    account::erase(self.host.as_ref(), slot, &cleanup, true).await?
                }
            };
            let cleanup = self.app.cleanup_of(slot).unwrap_or(cleanup);
            self.app.finish_cleanup(slot, &cleanup).await?;
            Ok(session_ended)
        }
        .await;
        match removed {
            Ok(_) => {
                self.accounts.lock().unwrap().remove(slot);
                #[cfg(not(target_family = "wasm"))]
                self.set_push_targets();
            }
            Err(_) => self.app.cleanup_running(slot, false),
        }
        removed
    }

    /// Whether the account does not sync now, the app being in the
    /// background and the account in no call that goes on there.
    fn away(&self, slot: &str) -> bool {
        self.background.load(Ordering::SeqCst)
            && self.in_call.lock().unwrap().as_deref() != Some(slot)
    }

    fn set_call_slot(&self, slot: Option<String>) {
        *self.in_call.lock().unwrap() = slot;
        self.apply_background();
    }

    /// Tells every account whether it syncs. Under the accounts' lock, so
    /// that of two changes at once the last one here has seen both.
    fn apply_background(&self) {
        for (slot, account) in self.accounts.lock().unwrap().iter() {
            let away = self.away(slot);
            account.set_background(away);
            // In front: every account is restored now.
            if !away {
                account.begin();
            }
        }
    }

    /// Creates the account for a slot and forwards what it reports about
    /// itself to the registry.
    /// `waiting`: its restore waits until a push names it or the app comes
    /// to the front (`AccountBackend::new_waiting`).
    fn start_account(self: &Arc<Self>, slot: &str, waiting: bool) -> AccountBackend {
        let mut accounts = self.accounts.lock().unwrap();
        if let Some(account) = accounts.get(slot) {
            return account.clone();
        }
        let background = self.away(slot);
        let account = if waiting && background {
            AccountBackend::new_waiting(self.host.clone(), slot, self.app.clone())
        } else {
            AccountBackend::new_with(self.host.clone(), slot, self.app.clone(), background)
        };
        #[cfg(not(target_family = "wasm"))]
        account.set_push_target(self.push_target(slot));
        accounts.insert(slot.to_owned(), account.clone());

        let app = self.app.clone();
        #[cfg(not(target_family = "wasm"))]
        let inner = Arc::downgrade(self);
        let mut summaries = account.summary();
        let first = account.current_summary();
        spawn(async move {
            let mut summary = Some(first);
            while let Some(current) = summary {
                match app.update_summary(current).await {
                    // The account was removed.
                    Ok(false) => break,
                    Ok(true) => {}
                    Err(error) => tracing::error!(%error, "could not record an account"),
                }
                // Another account may be signed in now, or one fewer.
                #[cfg(not(target_family = "wasm"))]
                if let Some(inner) = inner.upgrade() {
                    inner.set_push_targets();
                }
                summary = summaries.next().await;
            }
        });
        account
    }

    fn account(&self, key: Option<&str>) -> Result<AccountBackend> {
        let key = key.ok_or_else(|| BackendError::bad_request("this needs an account"))?;
        let accounts = self.accounts.lock().unwrap();
        let account = match self.app.slot_of(key) {
            Some(slot) => accounts.get(&slot),
            // Right after a login the registry may not have recorded the
            // MXID yet, while the account itself already knows it.
            None => accounts
                .values()
                .find(|a| a.current_summary().user_id.as_deref() == Some(key)),
        };
        account
            .cloned()
            .ok_or_else(|| BackendError::not_found(format!("no account {key}")))
    }

    /// Runs an app-level command; `slot` is the slot an `accounts.remove`
    /// named when it was accepted.
    async fn app_request(
        self: &Arc<Self>,
        request: Request,
        slot: Option<String>,
    ) -> Result<Value> {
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
                let slot = self.app.begin_login_for(p.attempt, p.resume).await?;
                self.start_account(&slot, false);
                reply::<AccountsBeginLogin>(BeginLogin {
                    account: pending_key(&slot),
                })
            }
            Request::AccountsConfirmRecovery(p) => {
                let takeover = self.app.confirm_recovery(p).await?;
                let account = self.start_account(&takeover.slot, false);
                account.apply_takeover(&takeover).await?;
                self.app.finish_takeover(&takeover.slot, &takeover).await?;
                self.accounts.lock().unwrap().remove(&takeover.source);
                reply::<dirac_protocol::AccountsConfirmRecovery>(takeover.sign_in)
            }
            Request::AccountsRemove(p) => {
                let slot = slot
                    .ok_or_else(|| BackendError::not_found(format!("no account {}", p.account)))?;
                // Recorded before anything goes: a login of its user no
                // longer switches to it, and a removal that stops part way
                // is finished, by the next or at the next start.
                // Only for who may ask it (`AppBackend::begin_removal`).
                self.app.begin_removal(&slot, &p).await?;
                // Read before the removal deletes the session.
                let never_reached = account::stored_never_reached(self.host.as_ref(), &slot).await;
                let session_ended = self.finish_removal(&slot).await?;
                reply::<AccountsRemove>(Removed {
                    session_ended: session_ended && !never_reached,
                    never_reached,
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
            #[cfg(not(target_family = "wasm"))]
            Request::PushSetToken(p) => reply::<PushSetToken>(self.set_push_token(p).await?),
            #[cfg(target_family = "wasm")]
            Request::PushSetToken(_) => Err(BackendError::unsupported(
                "pushes do not reach the backend in a browser",
            )),
            Request::PrefetchGetState(_)
            | Request::PrefetchSetSettings(_)
            | Request::PrefetchClear(_) => self.prefetch_request(request).await,
            Request::StorageGetUse(_) => reply::<StorageGetUse>(self.storage_use().await),
            other => Err(BackendError::bad_request(format!(
                "{} is not an app command",
                other.name()
            ))),
        }
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod call_in_background_tests {
    use super::*;

    /// Off screen no account syncs but the one whose call goes on there, for
    /// as long as it does; an account added meanwhile does not either.
    #[tokio::test]
    async fn only_the_account_in_the_call_syncs_in_the_background() {
        let dir = std::env::temp_dir().join(format!("dirac-call-{}", util::random_id()));
        let host: Arc<dyn Host> = Arc::new(host::native::DirHost::new(&dir, "Dirac test"));
        let backend = Backend::start(host).await.unwrap();
        let account = |slot: &str| backend.inner.start_account(slot, false);
        let (calls, other) = (account("calls"), account("other"));
        let away = || (calls.in_background(), other.in_background());
        let slot = |slot: &str| Some(slot.to_owned());

        backend.inner.set_call_slot(slot("calls"));
        assert_eq!(away(), (false, false), "in front both sync");
        backend.set_background(true);
        assert_eq!(away(), (false, true));
        assert!(account("late").in_background());

        // Hung up off screen: it stops at once.
        backend.inner.set_call_slot(None);
        assert_eq!(away(), (true, true));

        // A call kept from before, then back in front and away again.
        backend.inner.set_call_slot(slot("other"));
        assert_eq!(away(), (true, false));
        backend.set_background(false);
        assert_eq!(away(), (false, false));
        backend.inner.set_call_slot(None);
        assert_eq!(away(), (false, false), "the app is in front");
        backend.set_background(true);
        assert_eq!(away(), (true, true));

        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
