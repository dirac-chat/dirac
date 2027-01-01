//! Logging in, restoring a stored session, and logging out.
//!
//! A login never touches the account's stores until the homeserver has
//! accepted the credentials: `auth.discover` builds a client without stores,
//! the login request goes out through it, and only then is the real client
//! built on the account's stores and given the new session. A failed or
//! abandoned login therefore leaves nothing behind.

use std::sync::Arc;

use tokio::sync::{broadcast::error::RecvError, watch};

use dirac_protocol::{
    BackendError, ErrorCode,
    accounts::{
        AccountPhase, AccountSummary, Attention, Cleaning, Removed, WhyEnded, WhyEndedWhat,
    },
    auth::{
        DiscoverParams, LoggedIn, LoginPasswordParams, LoginSsoParams, LoginTokenParams,
        RegisterFlows, RegisterFlowsParams, RegisterParams, Registered, RegistrationStatus,
        ResetPasswordParams, ServerInfo, SsoAction, SsoInfo, SsoProvider, SsoUrl, SsoUrlParams,
    },
};
use matrix_sdk::{
    Client, SessionChange, SessionMeta, SessionTokens, ThreadingSupport,
    authentication::{
        AuthSession,
        matrix::MatrixSession,
        oauth::{
            OAuthSession,
            qrcode::{PendingSecrets, QRCodeLoginError, QrCodeSession},
        },
    },
    config::RequestConfig,
    cross_process_lock::CrossProcessLockConfig,
    encryption::{BackupDownloadStrategy, EncryptionSettings},
    executor::spawn,
    ruma::api::client::{
        account::{change_password, register},
        session::{
            get_login_types::v3::LoginType,
            login::v3::{LoginInfo, Password, Request as LoginRequest, Token},
        },
        uiaa::{
            AuthData, EmailUserIdentifier, MatrixUserIdentifier, Password as UiaaPassword,
            UserIdentifier,
        },
    },
    sliding_sync::{Version as SlidingSyncVersion, VersionBuilder},
};
use matrix_sdk_base::crypto::types::SecretsBundle;
use matrix_sdk_ui::sync_service::SyncService;
use serde::{Deserialize, Serialize};

use super::{
    Active, Asking, Claim, Cleanup, CleanupOp, Closing, Ends, Inner, Phase, notifications,
    timeline::Timelines,
    uia::{EmailPurpose, Refusal, Uia},
    unread, verification,
};
use crate::{
    conn::Asker,
    error::{Context, IntoBackendError, Result},
    host::{Host, MediaSession, Stores},
    util::random_id,
};

/// How many servers' lookups are kept for a login to pick from.
const REMEMBERED_SERVERS: usize = 4;

/// What `auth.discover` found, kept for the login that follows it.
pub(crate) struct Discovered {
    /// A client without stores, used only for requests that need no session.
    probe: Client,
    info: ServerInfo,
}

impl Discovered {
    pub(super) fn base_url(&self) -> &str {
        &self.info.base_url
    }
}

/// Said of a homeserver Dirac cannot sync with.
pub(super) const NO_SLIDING_SYNC: &str =
    "This homeserver doesn’t support simplified sliding sync, which Dirac needs to sign you in.";

/// A session as it is stored between runs.
#[derive(Clone, Serialize, Deserialize)]
struct StoredSession {
    homeserver: String,
    auth: StoredAuth,
    /// The name of the login's stores (`Stores::Login`); none for a session
    /// stored before each login had stores of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stores: Option<String>,
    /// The sign-in the session is (see `Active::sign_in`); none for a
    /// session stored before sign-ins had IDs, which gets one, once, when
    /// it is restored.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sign_in: Option<String>,
    /// Set from the moment the homeserver handed the session out until the
    /// sign-in has started on its stores. A session found so at a start is
    /// one a login left part way: it is ended, never used.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    staged: bool,
    /// The account's keys, which the device that signed this one in with a
    /// QR code handed over, until the session's own stores have them: only
    /// between a "Log in again" and the user's word to go on with it. They
    /// are as well kept here as there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secrets: Option<SecretsBundle>,
    /// Search storage stays in the generation where the account built it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    recovered_search: Option<RecoveredSearch>,
}

impl StoredSession {
    fn stores(&self) -> Stores<'_> {
        Stores::named(self.stores.as_deref())
    }
}

/// What a homeserver gave for a session, which says how it is renewed and
/// ended.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(super) enum StoredAuth {
    /// A session of the Matrix API, from every sign-in but the next.
    Matrix(MatrixSession),
    /// A session of the homeserver's OAuth 2.0 server, from a sign-in with a
    /// QR code. Its access token runs out within minutes, and its refresh
    /// token does not while it is not used.
    #[serde(rename = "oauth")]
    OAuth(OAuthSession),
}

impl StoredAuth {
    /// The session `client` runs.
    fn of(client: &Client) -> Option<Self> {
        match client.session()? {
            AuthSession::Matrix(session) => Some(Self::Matrix(session)),
            AuthSession::OAuth(session) => Some(Self::OAuth(*session)),
            // The SDK's other sessions are none Dirac makes.
            _ => None,
        }
    }

    fn meta(&self) -> &SessionMeta {
        match self {
            Self::Matrix(session) => &session.meta,
            Self::OAuth(session) => &session.user.meta,
        }
    }

    fn tokens(&self) -> &SessionTokens {
        match self {
            Self::Matrix(session) => &session.tokens,
            Self::OAuth(session) => &session.user.tokens,
        }
    }

    fn tokens_mut(&mut self) -> &mut SessionTokens {
        match self {
            Self::Matrix(session) => &mut session.tokens,
            Self::OAuth(session) => &mut session.user.tokens,
        }
    }
}

impl From<StoredAuth> for AuthSession {
    fn from(auth: StoredAuth) -> Self {
        match auth {
            StoredAuth::Matrix(session) => session.into(),
            StoredAuth::OAuth(session) => session.into(),
        }
    }
}

/// The server part of whatever the user typed: `example.org`, a URL, or an
/// MXID.
fn server_of(input: &str) -> &str {
    let input = input.trim();
    match input
        .strip_prefix('@')
        .and_then(|rest| rest.split_once(':'))
    {
        Some((_, server)) => server,
        None => input,
    }
}

/// Whether the backend can sync with a homeserver offering these sliding sync
/// versions. The SDK's sync loop sends the unstable (MSC4186) request only,
/// which is also what a login and a restart ask for, so a homeserver that
/// offers only the stable endpoint would take a login and then never send a
/// room list.
pub(super) fn can_sync_with(versions: &[SlidingSyncVersion]) -> bool {
    versions
        .iter()
        .any(|version| matches!(version, SlidingSyncVersion::Unstable))
}

/// A single sign-on address that tells the homeserver what the user came
/// for (`action`, in the spec since v1.8), which it may show or act on.
fn for_action(url: String, action: Option<SsoAction>) -> Result<String> {
    let action = match action {
        None | Some(SsoAction::Login) => return Ok(url),
        Some(SsoAction::Register) => "register",
    };
    let mut url = url::Url::parse(&url).context("reading the single sign-on address")?;
    url.query_pairs_mut().append_pair("action", action);
    Ok(url.to_string())
}

/// Requests sent while someone waits on the login or registration screen:
/// a refusal, a limit with the time to try again included, is theirs to
/// see at once. The SDK would otherwise wait out a rate limit, minutes on
/// common servers.
pub(super) fn at_once() -> RequestConfig {
    RequestConfig::default().disable_retry()
}

/// How long a removal waits for a sign-in with a QR code to end: the word to
/// the other device, and the end of a session it has already.
const QR_END_PATIENCE: std::time::Duration = std::time::Duration::from_secs(60);

/// Requests that carry a password or a login token: as `at_once`, and never
/// sent a second time. A token refresh does not replay them, and in a
/// browser they follow no redirect, so the secret reaches only the address
/// it was written for.
pub(super) fn with_secret() -> RequestConfig {
    at_once().no_replay()
}

/// The account was shut down before it could start.
pub(super) fn shut_down() -> BackendError {
    BackendError::new(ErrorCode::Cancelled, "the account was shut down")
}

/// Where a second copy of an account, set aside when the registry is read
/// (see `AppBackend::load`), records the user it is.
pub fn stranded_key(slot: &str) -> String {
    format!("stranded/{slot}")
}

/// Sessions of a slot that the homeserver was not told had ended, to try
/// again: a JSON list of stored sessions.
fn unended_key(slot: &str) -> String {
    format!("unended/{slot}")
}

/// Said to the user when a session a login made could not be signed out.
const SESSION_LEFT: &str = "Dirac couldn’t sign out the extra session created by this sign-in. It \
     may still appear in your device list.";

/// Said to the user when what a failed login stored could not all be
/// deleted: the slot shows the cleanup unfinished, with a way to finish it.
const LOCAL_LEFT: &str = "Dirac could not yet delete what this sign-in stored on this device; \
     finish signing out to delete it.";

/// Set by an earlier build while a slot's session was torn down; a slot
/// that still has it is cleaned up as a sign-out at its next start.
fn teardown_key(slot: &str) -> String {
    format!("teardown/{slot}")
}

/// A login on a slot that another login signed in on meanwhile: two forms
/// on one pending slot, in two tabs, sent at once. The second is told so
/// in words the forms show, and asks again on a slot of its own.
fn signed_in_already() -> BackendError {
    BackendError::new(
        ErrorCode::Conflict,
        "Another tab or window already used this sign-in form. Try signing in again here.",
    )
}

/// Whether the homeserver no longer knows the session: it is over already.
fn already_ended(error: &BackendError) -> bool {
    error
        .matrix
        .as_ref()
        .is_some_and(|matrix| matrix.errcode == "M_UNKNOWN_TOKEN")
}

/// How long the homeserver may take to end a session for a device this
/// app will not use. Past it the session is recorded to end later, and
/// whatever waits on it (a removal, a login) goes on.
#[cfg(not(test))]
const REVOKE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(30);
#[cfg(test)]
const REVOKE_PATIENCE: std::time::Duration = std::time::Duration::from_millis(120);

/// The most deleting an account's stores may take, all of it: in a browser
/// the list of its databases and each deletion. What is not done by then
/// is finished later, as after a failure.
#[cfg(not(test))]
const STORES_DELETE_LIMIT: std::time::Duration = std::time::Duration::from_secs(40);
#[cfg(test)]
const STORES_DELETE_LIMIT: std::time::Duration = std::time::Duration::from_millis(120);

/// A deletion of stores, failed once `STORES_DELETE_LIMIT` is over.
async fn within_limit(
    deletion: impl std::future::Future<Output = std::result::Result<(), String>>,
) -> std::result::Result<(), String> {
    matrix_sdk::timeout::timeout(deletion, STORES_DELETE_LIMIT)
        .await
        .unwrap_or_else(|_| Err("it did not finish in time".to_owned()))
}

/// How long a step of a login, or of the restore it waits for, goes before
/// the log says it is still waiting.
const SLOW_LOGIN_STEP: std::time::Duration = std::time::Duration::from_secs(10);

/// Awaits `step`, which has no time limit of its own, and says in the log
/// once it has taken `SLOW_LOGIN_STEP`, at the level every platform keeps: a
/// login that never reaches the homeserver then tells where it waits.
async fn noted_if_slow<T>(what: &'static str, step: impl std::future::Future<Output = T>) -> T {
    let mut step = std::pin::pin!(step);
    match matrix_sdk::timeout::timeout(step.as_mut(), SLOW_LOGIN_STEP).await {
        Ok(done) => done,
        Err(_) => {
            tracing::warn!(step = what, "a login step is still waiting");
            step.await
        }
    }
}

/// `REVOKE_PATIENCE`, or in tests the patience a test gave `homeserver`.
fn revoke_patience(homeserver: &str) -> std::time::Duration {
    #[cfg(test)]
    if let Some(patience) = tests::patience_with(homeserver) {
        return patience;
    }
    let _ = homeserver;
    REVOKE_PATIENCE
}

/// Ends `stored`, a session recorded among the slot's sessions to end
/// (`keep_unended`), on the homeserver from a client of its own that stores
/// nothing else. A session the homeserver no longer knows counts as ended;
/// one it does not answer for within `REVOKE_PATIENCE` does not. When the
/// attempt refreshes the session's tokens, each new pair takes the place of
/// the one recorded before the client uses it: the homeserver may refuse the
/// previous refresh token from then on, so the record always holds a pair
/// that works. A pair that cannot be recorded is not used. Comes back with
/// the session as recorded at the end, when the attempt changed it.
async fn end_session(
    host: &dyn Host,
    slot: &str,
    stored: &StoredSession,
) -> (Result<()>, Option<StoredSession>) {
    let current = std::sync::Mutex::new(stored.clone());
    let result = end_session_with(host, slot, &current).await;
    let latest = current.into_inner().unwrap();
    let changed = stored_tokens(&latest) != stored_tokens(stored);
    (result, changed.then_some(latest))
}

/// A refreshed pair the cleanup client asks to have recorded, with where
/// to say whether it was.
type ToRecord = (
    matrix_sdk::SessionTokens,
    tokio::sync::oneshot::Sender<std::result::Result<(), String>>,
);

async fn end_session_with(
    host: &dyn Host,
    slot: &str,
    current: &std::sync::Mutex<StoredSession>,
) -> Result<()> {
    let (homeserver, session) = {
        let stored = current.lock().unwrap();
        (stored.homeserver.clone(), stored.auth.clone())
    };
    let builder = Client::builder()
        .homeserver_url(&homeserver)
        // An access token that has run out is refreshed, not taken as the
        // end of the session.
        .handle_refresh_tokens();
    #[cfg(not(target_family = "wasm"))]
    let builder = {
        crate::transport::check(&homeserver)?;
        crate::transport::configure(builder, host.proxy())?
    };
    let client = builder.build().await.context("ending the session")?;
    // Each refreshed pair is recorded here, in this future, which holds the
    // host: the client's store only hands it over and waits for the answer.
    let (to_record, mut recording) = tokio::sync::mpsc::channel::<ToRecord>(1);
    let store = move |tokens: matrix_sdk::SessionTokens| {
        let to_record = to_record.clone();
        let recorded: matrix_sdk::BoxFuture<
            'static,
            std::result::Result<(), matrix_sdk::authentication::SessionCallbackError>,
        > = Box::pin(async move {
            let (answer, answered) = tokio::sync::oneshot::channel();
            let recorded: std::result::Result<(), String> =
                if to_record.send((tokens, answer)).await.is_err() {
                    Err("the end of the session stopped".to_owned())
                } else {
                    answered
                        .await
                        .unwrap_or_else(|_| Err("the end of the session stopped".to_owned()))
                };
            recorded.map_err(matrix_sdk::authentication::SessionCallbackError::from)
        });
        recorded
    };
    client
        .set_refreshed_tokens_store(Box::new(store))
        .map_err(|error| BackendError::internal(format!("ending the session: {error}")))?;
    let record = async {
        while let Some((tokens, answer)) = recording.recv().await {
            let before = current.lock().unwrap().clone();
            let mut next = before.clone();
            *next.auth.tokens_mut() = tokens;
            let recorded = keep_unended_entry(host, slot, Some(&before), next.clone()).await;
            if recorded.is_ok() {
                *current.lock().unwrap() = next;
            }
            let _ = answer.send(recorded.map_err(|error| {
                tracing::error!(%error, "could not record the refreshed session to end");
                error.message
            }));
        }
    };
    let ending = async {
        client
            .restore_session(AuthSession::from(session))
            .await
            .context("ending the session")?;
        match client.logout().await.context("ending the session") {
            Err(error) if !already_ended(&error) => Err(error),
            _ => Ok(()),
        }
    };
    let ending = async {
        tokio::select! {
            ended = ending => ended,
            () = record => Err(BackendError::internal("ending the session: the record stopped")),
        }
    };
    let patience = revoke_patience(&homeserver);
    matrix_sdk::timeout::timeout(ending, patience)
        .await
        .unwrap_or_else(|_| {
            Err(BackendError::internal(
                "ending the session: the homeserver did not answer in time",
            ))
        })
}

/// How long erasing a session waits for a write of it under way (a
/// refreshed token being stored) to land. Past it the cleanup fails for
/// now: it stays recorded, the slot shows it unfinished, and it is tried
/// again.
const SESSION_WRITE_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// The one writer at a time of a slot's session record and media route
/// token. A write, once begun, lands even when whoever asked for it stopped
/// waiting (a browser's transaction goes on), so the writer is held until it
/// has landed, and erasing the session waits for it: nothing written for a
/// sign-in comes back once its cleanup erased it.
fn session_writer(host: &dyn Host, slot: &str) -> Arc<tokio::sync::Mutex<()>> {
    type Writers = std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>;
    static WRITERS: std::sync::LazyLock<std::sync::Mutex<Writers>> =
        std::sync::LazyLock::new(Default::default);
    WRITERS
        .lock()
        .unwrap()
        .entry(host.store_location(slot, Stores::Legacy))
        .or_default()
        .clone()
}

/// Where the reasons accounts were last shown as ended or unable to start
/// are kept, newest last, for the user to copy from the browser's storage or
/// the app's data. Safe by construction: fixed fields from fixed lists only,
/// never anything a homeserver or an error message said (`Why`).
const WHY_ENDED_KEY: &str = "diagnostics/why-ended";

/// How many notes are kept.
const WHY_ENDED_KEPT: usize = 20;

/// Why an account was shown as it is: only values this code chose.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Why {
    /// Milliseconds since 1970, UTC.
    at: u64,
    what: WhyWhat,
    /// The homeserver called it a soft logout.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    soft_logout: Option<bool>,
    /// A refused refresh before it: its HTTP status, and whether the token
    /// was called unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_unknown_token: Option<bool>,
    /// For a start that failed: the error's code, from the protocol's list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<ErrorCode>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum WhyWhat {
    /// The homeserver refused the session's token.
    TokenRefused,
    /// The account could not start on this device.
    StartFailed,
}

impl Why {
    /// The note as the account's summary tells it.
    fn told(self) -> WhyEnded {
        WhyEnded {
            at: self.at,
            what: match self.what {
                WhyWhat::TokenRefused => WhyEndedWhat::TokenRefused,
                WhyWhat::StartFailed => WhyEndedWhat::StartFailed,
            },
            soft_logout: self.soft_logout,
            refresh_refused: self.refresh_status.is_some() || self.refresh_unknown_token.is_some(),
            refresh_status: self.refresh_status,
            error: self.error,
        }
    }
}

/// A note as stored: the slot (this device's own random ID for the
/// account) with a `Why`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct WhyNote {
    slot: String,
    #[serde(flatten)]
    why: Why,
}

/// The notes in `stored` that have exactly the shape of a `WhyNote`: any
/// other entry, as an earlier build wrote with free text, is dropped.
fn safe_notes(stored: Option<&str>) -> Vec<WhyNote> {
    let entries: Vec<serde_json::Value> = stored
        .and_then(|json| serde_json::from_str(json).ok())
        .unwrap_or_default();
    entries
        .into_iter()
        .filter_map(|entry| {
            let note: WhyNote = serde_json::from_value(entry.clone()).ok()?;
            // Nothing beyond the known fields, and a slot of this device's
            // own making (hex digits).
            let same = serde_json::to_value(&note).ok()? == entry;
            let slot_ok = !note.slot.is_empty()
                && note.slot.len() <= 64
                && note.slot.chars().all(|c| c.is_ascii_alphanumeric());
            (same && slot_ok).then_some(note)
        })
        .collect()
}

/// Notes `why` for `slot`, keeping the last `WHY_ENDED_KEPT`.
async fn note_why(host: &dyn Host, slot: &str, why: Why) {
    let note = WhyNote {
        slot: slot.to_owned(),
        why,
    };
    let noted = host
        .update(
            WHY_ENDED_KEY,
            Box::new(move |stored: Option<String>| {
                let mut notes = safe_notes(stored.as_deref());
                notes.push(note);
                let drop = notes.len().saturating_sub(WHY_ENDED_KEPT);
                notes.drain(..drop);
                match serde_json::to_string(&notes) {
                    Ok(json) => crate::host::Update::Set(json),
                    Err(_) => crate::host::Update::Remove,
                }
            }),
        )
        .await;
    if let Err(error) = noted {
        tracing::warn!(%error, "could not note why the account stopped");
    }
}

/// Where a slot's first observed refusal stays even as newer notes roll off.
fn first_refusal_key(slot: &str) -> String {
    format!("diagnostics/first-token-refusal/{slot}")
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FirstRefusal {
    #[serde(flatten)]
    why: Why,
    errcode: &'static str,
    refresh_reply_status: Option<u16>,
    refresh_reply_errcode: Option<&'static str>,
    renewal_in_flight: bool,
    worker_handoff: bool,
}

async fn note_first_refusal(host: &dyn Host, slot: &str, first: FirstRefusal) {
    let Ok(serialized) = serde_json::to_string(&first) else {
        return;
    };
    if let Err(error) = host
        .update(
            &first_refusal_key(slot),
            Box::new(move |stored| match stored {
                Some(_) => crate::host::Update::Keep,
                None => crate::host::Update::Set(serialized),
            }),
        )
        .await
    {
        tracing::warn!(%error, "could not record the first session refusal");
    }
}

/// A definitive rejection of the slot's currently stored token pair.
/// The value names only the sign-in, and storing a new pair takes it back.
fn refused_refresh_key(slot: &str) -> String {
    format!("auth-refused/{slot}")
}

async fn remember_refused_refresh(
    host: &dyn Host,
    slot: &str,
    sign_in: &str,
    tokens: SessionTokens,
) {
    let _writer = session_writer(host, slot).lock_owned().await;
    let current = host
        .load(&format!("session/{slot}"))
        .await
        .ok()
        .flatten()
        .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
    if current
        .is_some_and(|one| one.sign_in.as_deref() == Some(sign_in) && stored_tokens(&one) == tokens)
        && let Err(error) = host.save(&refused_refresh_key(slot), sign_in).await
    {
        tracing::warn!(%error, "could not record a definitive renewal refusal");
    }
}

/// Where it is kept that a slot's session is shown as ended ([`Over`]).
fn over_key(slot: &str) -> String {
    format!("session-over/{slot}")
}

/// A session shown as ended, kept so that the next start shows it so at once
/// and asks for nothing but whether it still is: on a phone each push may
/// start the app.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Over {
    sign_in: String,
    why: Why,
    /// When it was last asked about, in milliseconds since 1970.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    asked: Option<u64>,
}

impl Over {
    /// What is kept of the session of `sign_in`, if it is over.
    async fn load(host: &dyn Host, slot: &str, sign_in: &str) -> Option<Self> {
        let kept = host.load(&over_key(slot)).await.unwrap_or_else(|error| {
            tracing::warn!(%error, "could not read whether the session is over");
            None
        })?;
        let over: Self = serde_json::from_str(&kept).ok()?;
        (over.sign_in == sign_in).then_some(over)
    }

    /// Keeps it, unless the slot holds another sign-in's session by now, or
    /// none.
    async fn keep(&self, host: &dyn Host, slot: &str) {
        let _writer = session_writer(host, slot).lock_owned().await;
        let current = host.load(&format!("session/{slot}")).await.ok().flatten();
        let current = current.and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
        if current.is_none_or(|one| one.sign_in.as_deref() != Some(&self.sign_in)) {
            return;
        }
        let Ok(json) = serde_json::to_string(self) else {
            return;
        };
        if let Err(error) = host.save(&over_key(slot), &json).await {
            tracing::warn!(%error, "could not keep that the session is over");
        }
    }

    /// Whether it was asked about less than [`ENDED_RECHECK_BACK`] ago.
    fn asked_recently(&self) -> bool {
        let ago = self.asked.and_then(|at| now_ms().checked_sub(at));
        ago.is_some_and(|ago| u128::from(ago) < ENDED_RECHECK_BACK.as_millis())
    }

    fn attention(&self) -> Attention {
        if self.why.soft_logout == Some(true) {
            Attention::SoftLogout
        } else {
            Attention::LoggedOut
        }
    }
}

/// Drops from the notes whatever is not of their safe shape, as an earlier
/// build wrote it (with the homeserver's words or an error's text), and
/// what a write of them cut short left beside them, which nothing takes in.
/// Run when the backend starts (`AppBackend::load`), before any account can
/// note anything: also with no account listed.
pub async fn purge_unsafe_notes(host: &dyn Host) {
    if let Err(error) = host.discard_unsaved(WHY_ENDED_KEY).await {
        tracing::warn!(%error, "could not drop a note of why accounts stopped left part written");
    }
    let purged = host
        .update(
            WHY_ENDED_KEY,
            Box::new(move |stored: Option<String>| {
                let Some(stored) = stored else {
                    return crate::host::Update::Keep;
                };
                let notes = safe_notes(Some(&stored));
                match serde_json::to_string(&notes) {
                    Ok(json) if json == stored => crate::host::Update::Keep,
                    Ok(json) if !notes.is_empty() => crate::host::Update::Set(json),
                    _ => crate::host::Update::Remove,
                }
            }),
        )
        .await;
    if let Err(error) = purged {
        tracing::warn!(%error, "could not purge the notes of why accounts stopped");
    }
}

/// Now, in milliseconds since 1970: the browser's clock, as `SystemTime`
/// panics in a wasm worker.
pub(crate) use crate::util::now_ms;

/// How long the observer waits for its deliberate recheck to answer. Its
/// renewal itself runs to durable completion, even if the observer moves on.
#[cfg(not(test))]
const REFRESH_RECHECK_PATIENCE: std::time::Duration = std::time::Duration::from_secs(30);
#[cfg(test)]
const REFRESH_RECHECK_PATIENCE: std::time::Duration = std::time::Duration::from_millis(200);

/// After a refusal of the session, how long until it is asked about again:
/// the first time, the first time for a pair refused already when the app
/// started, and at most, as the pause grows threefold.
#[cfg(not(test))]
const ENDED_RECHECK_FIRST: std::time::Duration = std::time::Duration::from_secs(2);
#[cfg(test)]
const ENDED_RECHECK_FIRST: std::time::Duration = std::time::Duration::from_millis(40);
#[cfg(not(test))]
const ENDED_RECHECK_LATER: std::time::Duration = std::time::Duration::from_secs(30);
#[cfg(test)]
const ENDED_RECHECK_LATER: std::time::Duration = std::time::Duration::from_millis(120);
#[cfg(not(test))]
const ENDED_RECHECK_LONGEST: std::time::Duration = std::time::Duration::from_secs(60 * 60);
#[cfg(test)]
const ENDED_RECHECK_LONGEST: std::time::Duration = std::time::Duration::from_millis(300);
/// How long after it was last asked about, at most, it is asked about again
/// for somebody who comes back to the app.
#[cfg(not(test))]
const ENDED_RECHECK_BACK: std::time::Duration = std::time::Duration::from_secs(5 * 60);
#[cfg(test)]
const ENDED_RECHECK_BACK: std::time::Duration = std::time::Duration::from_millis(100);

/// Has the session's watcher look whether a session shown as ended is taken
/// again.
pub(super) struct EndedAsks {
    /// For a push: each is told once that is done, or not due.
    pushes: tokio::sync::mpsc::UnboundedSender<tokio::sync::oneshot::Sender<()>>,
    /// The network changed or is back: as when somebody comes back to the
    /// app.
    pub network: Arc<tokio::sync::Notify>,
}

impl Active {
    /// Whether a push may ask the homeserver for anything: not while the
    /// session is over. The homeserver may have been wrong about that, and
    /// its pushes must get through then, also while nobody sees the app: so
    /// it is asked about first, if that was not done for
    /// [`ENDED_RECHECK_BACK`].
    pub(super) async fn may_ask_for_push(&self, deadline: matrix_sdk::ruma::time::Instant) -> bool {
        if !self.ended.get() {
            return true;
        }
        let (sender, looked) = tokio::sync::oneshot::channel();
        if self.ended_asks.pushes.send(sender).is_ok() {
            let left = deadline.saturating_duration_since(matrix_sdk::ruma::time::Instant::now());
            let _ = matrix_sdk::timeout::timeout(looked, left).await;
        }
        !self.ended.get()
    }
}

/// What the session's watcher goes on for.
enum Woken {
    Change(std::result::Result<SessionChange, RecvError>),
    /// The session is asked about again: it is time to, or for a push.
    Ask(Option<tokio::sync::oneshot::Sender<()>>),
}

/// What asking about a session shown as ended came to.
enum Look {
    Valid,
    Refused,
    /// Nothing answered, or not as a homeserver does that works.
    Unanswered,
}

/// When a session shown as ended is asked about again: also while nobody sees
/// the app, as no message is told of until then, but not in the background of
/// a phone, where pushes come. It is the one request made for such a session
/// by itself.
struct EndedRecheck {
    pause: std::time::Duration,
    /// When it was refused, or last asked about.
    since: matrix_sdk::ruma::time::Instant,
    /// Somebody may have come back to the app since, or the network has.
    came_back: bool,
}

impl EndedRecheck {
    fn after(pause: std::time::Duration) -> Self {
        Self {
            pause,
            since: matrix_sdk::ruma::time::Instant::now(),
            came_back: false,
        }
    }

    /// The one after this, which came to `look`. Without an answer the
    /// session may be valid all the time: it does not wait as long.
    fn next(&self, look: &Look) -> Self {
        let longest = match look {
            Look::Unanswered => self.pause.max(ENDED_RECHECK_BACK),
            Look::Valid | Look::Refused => ENDED_RECHECK_LONGEST,
        };
        Self::after((self.pause * 3).clamp(ENDED_RECHECK_FIRST, longest))
    }

    /// Returns when it is time to ask.
    async fn due(
        &mut self,
        background: &mut watch::Receiver<bool>,
        in_view: &mut watch::Receiver<usize>,
        network: &tokio::sync::Notify,
    ) {
        let mut was_hidden = false;
        loop {
            let paused = *background.borrow_and_update();
            let hidden = paused || *in_view.borrow_and_update() == 0;
            self.came_back |= !hidden && was_hidden;
            was_hidden = hidden;
            let pause = if self.came_back {
                self.pause.min(ENDED_RECHECK_BACK)
            } else {
                self.pause
            };
            let left = pause.saturating_sub(self.since.elapsed());
            if !paused && left.is_zero() {
                return;
            }
            let wait = async {
                if paused {
                    std::future::pending::<()>().await;
                }
                matrix_sdk::sleep::sleep(left).await;
            };
            tokio::select! {
                () = wait => {}
                Ok(()) = background.changed() => {}
                Ok(()) = in_view.changed() => {}
                () = network.notified() => self.came_back = true,
            }
        }
    }
}

/// Whether the homeserver takes the session of `client` again: with a
/// refresh token, by renewing it once more (whose success the session's
/// watcher hears of as new tokens, stored first); without one, by asking
/// who the access token belongs to. Neither ends anything: a refusal or no
/// answer leaves the session as it is.
async fn session_taken_again(client: &Client) -> Look {
    let renews = client
        .session_tokens()
        .is_some_and(|tokens| tokens.refresh_token.is_some());
    if renews {
        let renewed =
            matrix_sdk::timeout::timeout(client.retry_rejected_refresh(), REFRESH_RECHECK_PATIENCE)
                .await;
        return match renewed {
            Ok(Ok(())) => Look::Valid,
            Ok(Err(error)) => match matrix_sdk::HttpError::RefreshToken(error).may_pass() {
                true => Look::Unanswered,
                false => Look::Refused,
            },
            Err(_) => Look::Unanswered,
        };
    }
    token_known(client).await
}

/// Whether the homeserver says that the access token of `client` is its
/// user's. One that ran out is renewed first, if it can be, as for any other
/// request; that the session is over is told as for one.
async fn token_known(client: &Client) -> Look {
    let Some(user_id) = client.user_id().map(ToOwned::to_owned) else {
        return Look::Refused;
    };
    let asked = matrix_sdk::timeout::timeout(
        std::future::IntoFuture::into_future(
            client
                .send(matrix_sdk::ruma::api::client::account::whoami::v3::Request::new())
                .with_request_config(at_once().although_over()),
        ),
        REFRESH_RECHECK_PATIENCE,
    )
    .await;
    match asked {
        Ok(Ok(answer)) if answer.user_id == user_id => Look::Valid,
        Ok(Err(error)) if error.may_pass() => Look::Unanswered,
        Ok(_) => Look::Refused,
        Err(_) => Look::Unanswered,
    }
}

/// Whether a request of the backend's own that the homeserver answered with
/// `error` is worth one more try: it refused the access token `sent_with`,
/// and the client holds another now. The SDK renews a token that ran out for
/// its own requests only, and one from an OAuth 2.0 server runs out within
/// minutes.
pub(super) async fn token_replaced(client: &Client, sent_with: &str, error: &BackendError) -> bool {
    let refused = error
        .matrix
        .as_ref()
        .is_some_and(|matrix| matrix.status == 401 && matrix.errcode == "M_UNKNOWN_TOKEN");
    refused && renew_token(client, sent_with).await
}

/// Has the access token `refused` replaced, unless that happened meanwhile,
/// and says whether the client holds another one now.
pub(super) async fn renew_token(client: &Client, refused: &str) -> bool {
    let renews = client
        .session_tokens()
        .is_some_and(|tokens| tokens.refresh_token.is_some());
    renews
        && client.refresh_access_token_replacing(refused).await.is_ok()
        && client.access_token().is_some_and(|token| token != refused)
}

/// Stores the new pair before the SDK uses it. Its renewal keeps the gate
/// open while this runs: a homeserver can already have spent the old pair,
/// and handing the session over before the write lands can lose it.
async fn store_refreshed(
    host: Arc<dyn Host>,
    slot: String,
    sign_in: String,
    tokens: SessionTokens,
) -> Result<()> {
    let _writer = session_writer(host.as_ref(), &slot).lock_owned().await;
    let key = format!("session/{slot}");
    let mut stored = host
        .load(&key)
        .await
        .context("storing the refreshed session")?
        .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
        .filter(|stored| stored.sign_in.as_deref() == Some(sign_in.as_str()))
        .ok_or_else(|| BackendError::new(ErrorCode::Cancelled, "the session was signed out"))?;
    *stored.auth.tokens_mut() = tokens;
    let json = serde_json::to_string(&stored).context("storing the refreshed session")?;
    host.save(&key, &json)
        .await
        .context("storing the refreshed session")?;
    if let Err(error) = host.remove(&refused_refresh_key(&slot)).await {
        tracing::warn!(%error, "could not clear the renewal refusal");
    }
    if let Err(error) = host.remove(&over_key(&slot)).await {
        tracing::warn!(%error, "could not clear that the session is over");
    }
    Ok(())
}

/// How long a sync stopped by a refused token waits before it is started
/// again, at first and at most: the pause doubles while it keeps stopping.
#[cfg(not(test))]
const SYNC_RESTART_FIRST: std::time::Duration = std::time::Duration::from_secs(1);
#[cfg(test)]
const SYNC_RESTART_FIRST: std::time::Duration = std::time::Duration::from_millis(100);
const SYNC_RESTART_LONGEST: std::time::Duration = std::time::Duration::from_secs(30);
/// How long a sync has to run for the pause before its next start to go back
/// to the first.
const SYNC_RAN_WELL: std::time::Duration = std::time::Duration::from_secs(60);

/// Starts the sync again when the homeserver stopped it by refusing its
/// access token while the session is not ended. The SDK stops its sync for
/// good on such a refusal, also when the renewal it starts for it succeeds
/// (the one replay was refused too, as when another renewal replaced the
/// token meanwhile), and nothing else starts it: the account would stay
/// disconnected without being shown as ended. A session the homeserver did
/// end is shown so before this looks (the session's watcher), and is left
/// alone; so is a sync the app stopped (in the background, or for a
/// sign-out).
async fn keep_syncing(
    this: Arc<Inner>,
    sync: Arc<SyncService>,
    ended: eyeball::SharedObservable<bool>,
) {
    use matrix_sdk::ruma::time::Instant;
    use matrix_sdk_ui::sync_service::State;
    let mut states = sync.state();
    let mut pause = SYNC_RESTART_FIRST;
    let mut running_since: Option<Instant> = None;
    loop {
        match states.get() {
            State::Error(_) => {
                if running_since
                    .take()
                    .is_some_and(|since| since.elapsed() >= SYNC_RAN_WELL)
                {
                    pause = SYNC_RESTART_FIRST;
                }
                tokio::select! {
                    next = states.next() => {
                        if next.is_none() {
                            return;
                        }
                        continue;
                    }
                    () = matrix_sdk::sleep::sleep(pause) => {}
                }
                let stopped = matches!(sync.state().get(), State::Error(_));
                let shown_ended = ended.get() || this.summary.get().attention.is_some();
                if stopped && !shown_ended && !*this.background.borrow() && !this.closing() {
                    tracing::info!("the sync stopped on a refused token; starting it again");
                    sync.start().await;
                }
                pause = (pause * 2).min(SYNC_RESTART_LONGEST);
            }
            state => {
                if matches!(state, State::Running) {
                    running_since.get_or_insert_with(Instant::now);
                } else {
                    running_since = None;
                }
                if states.next().await.is_none() {
                    return;
                }
            }
        }
    }
}

/// Keeps the records of sessions to end consistent: each change reads the
/// list, changes it and writes it back.
static UNENDED: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether this device can never tell `homeserver` that a session ended:
/// the app refuses to reach it (in cleartext, off the device, on Android).
fn never_reached(homeserver: &str) -> bool {
    #[cfg(not(target_family = "wasm"))]
    return crate::transport::never_reached(homeserver);
    #[cfg(target_family = "wasm")]
    {
        let _ = homeserver;
        false
    }
}

/// Set while a removal of `slot` whose session could never be ended
/// ([`never_reached`]) is under way, after the session itself was deleted:
/// a removal finished later still says why.
fn never_reached_key(slot: &str) -> String {
    format!("never-reached/{slot}")
}

/// How the SDK's stores at `location` are opened on `host`: their files
/// encrypted whole with the store key, if it has one, and the values inside
/// them encrypted with it too where the data was kept so before
/// (`Host::stores_seal_values`).
#[cfg(not(target_family = "wasm"))]
pub(crate) fn store_config(
    host: &dyn Host,
    location: impl AsRef<std::path::Path>,
) -> matrix_sdk::SqliteStoreConfig {
    // One of a store's connections writes. The single one left to read with
    // on Android is kept from everyone by a read that is started and then not
    // polled: the tests run with as few, so that such a read hangs there too.
    #[cfg(any(target_os = "android", test, feature = "test-hooks"))]
    const POOL_MAX_SIZE: usize = 2;
    #[cfg(not(any(target_os = "android", test, feature = "test-hooks")))]
    const POOL_MAX_SIZE: usize = 4;
    #[cfg(target_os = "android")]
    const CACHE_SIZE: u32 = 256 * 1024;
    #[cfg(not(target_os = "android"))]
    const CACHE_SIZE: u32 = 512 * 1024;
    #[cfg(target_os = "android")]
    const JOURNAL_SIZE_LIMIT: u32 = 2 * 1024 * 1024;
    #[cfg(not(target_os = "android"))]
    const JOURNAL_SIZE_LIMIT: u32 = 4 * 1024 * 1024;

    let key = host.store_key().map(|key| key.sdk_stores());
    let config = matrix_sdk::SqliteStoreConfig::new(location)
        .pool_max_size(POOL_MAX_SIZE)
        .cache_size(CACHE_SIZE)
        .journal_size_limit(JOURNAL_SIZE_LIMIT)
        .database_key(key.as_deref());
    match &key {
        Some(key) if host.stores_seal_values() => config.key(Some(&key[..])),
        _ => config,
    }
}

/// Whether the session stored for `slot` is one this device can never end
/// on its homeserver ([`never_reached`]), or was, for a removal that
/// stopped part way after deleting it.
pub async fn stored_never_reached(host: &dyn Host, slot: &str) -> bool {
    if matches!(host.load(&never_reached_key(slot)).await, Ok(Some(_))) {
        return true;
    }
    matches!(
        host.load(&format!("session/{slot}")).await,
        Ok(Some(json)) if serde_json::from_str::<StoredSession>(&json)
            .is_ok_and(|stored| never_reached(&stored.homeserver))
    )
}

/// The entries of a slot's record of sessions to end, as stored. One that
/// is not a stored session (damaged, or written by another version) is kept
/// as it is, and a record that is not a list is kept whole as one entry:
/// each may still name a session this device owes an end, so none is ever
/// dropped unread.
fn unended_entries(json: Option<String>) -> Vec<serde_json::Value> {
    match json {
        None => Vec::new(),
        Some(json) => serde_json::from_str::<Vec<serde_json::Value>>(&json)
            .unwrap_or_else(|_| vec![serde_json::Value::String(json)]),
    }
}

fn unended_session(entry: &serde_json::Value) -> Option<StoredSession> {
    serde_json::from_value(entry.clone()).ok()
}

/// The sessions to end, with those a write left beside the record when it
/// stopped before it was in place (`Host::load_unsaved`): every change of
/// the record starts from these, so that saving it never drops them. Read
/// under `UNENDED`.
async fn load_unended(host: &dyn Host, key: &str) -> Result<Vec<serde_json::Value>> {
    let mut entries = unended_entries(
        host.load(key)
            .await
            .context("reading the sessions to end")?,
    );
    let unsaved = host
        .load_unsaved(key)
        .await
        .context("reading the sessions to end")?;
    if let Some(left) =
        unsaved.and_then(|json| serde_json::from_str::<Vec<serde_json::Value>>(&json).ok())
    {
        for entry in left {
            if unended_session(&entry).is_some() && !entries.contains(&entry) {
                entries.push(entry);
            }
        }
    }
    Ok(entries)
}

async fn save_unended(host: &dyn Host, key: &str, entries: &[serde_json::Value]) -> Result<()> {
    if entries.is_empty() {
        host.remove(key).await
    } else {
        let json = serde_json::to_string(entries).context("recording the sessions to end")?;
        host.save(key, &json).await
    }
    .context("recording the sessions to end")
}

/// Records a session the homeserver was not told had ended, to try again;
/// not one whose homeserver is never reached, which no retry would end.
/// Every entry of the same device stays beside it: which tokens are the
/// latest cannot be told from here, so each is tried, and those that no
/// longer work are taken as ended (the homeserver does not know them).
async fn keep_unended(host: &dyn Host, slot: &str, session: StoredSession) -> Result<()> {
    keep_unended_entry(host, slot, None, session).await
}

/// `keep_unended`, in place of the exact entry `replaces` when it is still
/// recorded: the tokens an attempt to end it refreshed, which are the only
/// ones that work for it now.
async fn keep_unended_entry(
    host: &dyn Host,
    slot: &str,
    replaces: Option<&StoredSession>,
    session: StoredSession,
) -> Result<()> {
    if never_reached(&session.homeserver) {
        tracing::warn!("a session whose homeserver this device does not reach is not ended");
        return Ok(());
    }
    let _turn = UNENDED.lock().await;
    let key = unended_key(slot);
    let mut entries = load_unended(host, &key).await?;
    let entry = serde_json::to_value(&session).context("recording a session to end")?;
    if let Some(replaces) = replaces {
        let replaced = serde_json::to_value(replaces).context("recording a session to end")?;
        entries.retain(|kept| *kept != replaced);
    }
    if !entries.contains(&entry) {
        entries.push(entry);
    }
    save_unended(host, &key, &entries).await
}

/// Takes in what a write of a slot's sessions to end left beside the record
/// when it stopped before it was in place (`Host::load_unsaved`): the
/// sessions it names join those to end, and the leftover goes. Credentials
/// there are never left behind unread.
async fn settle_unended(host: &dyn Host, slot: &str) -> Result<()> {
    let key = unended_key(slot);
    let _turn = UNENDED.lock().await;
    if host
        .load_unsaved(&key)
        .await
        .context("reading the sessions to end")?
        .is_none()
    {
        return Ok(());
    }
    let entries = load_unended(host, &key).await?;
    save_unended(host, &key, &entries).await?;
    host.discard_unsaved(&key)
        .await
        .context("recording the sessions to end")
}

/// Takes in what a write of a slot's session left beside its record when
/// it stopped before it was in place. The latest tokens of the sign-in the
/// record holds (or, with no record, of a login that had just begun) become
/// the record; another sign-in's are kept to end. The caller holds the
/// slot's session writer.
async fn settle_session(host: &dyn Host, slot: &str) -> Result<()> {
    let key = format!("session/{slot}");
    let Some(unsaved) = host
        .load_unsaved(&key)
        .await
        .context("reading the stored session")?
    else {
        return Ok(());
    };
    if let Ok(left) = serde_json::from_str::<StoredSession>(&unsaved) {
        let current = host
            .load(&key)
            .await
            .context("reading the stored session")?
            .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
        match current {
            Some(current) if current.sign_in != left.sign_in => {
                keep_unended(host, slot, left).await?;
            }
            _ => host
                .save(&key, &unsaved)
                .await
                .context("storing the session")?,
        }
    }
    host.discard_unsaved(&key)
        .await
        .context("storing the session")
}

/// What writes of the slot's session and sessions to end left part way,
/// taken in (`settle_session`, `settle_unended`).
async fn settle_unsaved(host: &dyn Host, slot: &str) -> Result<()> {
    let writer = session_writer(host, slot).lock_owned().await;
    settle_session(host, slot).await?;
    drop(writer);
    settle_unended(host, slot).await
}

/// The tokens a stored session holds.
fn stored_tokens(stored: &StoredSession) -> SessionTokens {
    stored.auth.tokens().clone()
}

/// Drops a session from the ones to end: the homeserver took its end. Only
/// the very entry that was ended goes, not a newer one of the same device
/// recorded meanwhile.
async fn forget_unended(host: &dyn Host, slot: &str, session: &StoredSession) -> Result<()> {
    let _turn = UNENDED.lock().await;
    let key = unended_key(slot);
    let mut entries = load_unended(host, &key).await?;
    if entries.is_empty() {
        return Ok(());
    }
    let ended = serde_json::to_value(session).context("recording the sessions to end")?;
    entries.retain(|entry| *entry != ended);
    save_unended(host, &key, &entries).await
}

/// Drops the sessions of `user_id` this device kept to end on the slot: its
/// homeserver deleted the account, which ended every one of them, and their
/// credentials are of no use to anybody.
async fn forget_unended_of(host: &dyn Host, slot: &str, user_id: &str) -> Result<()> {
    let _turn = UNENDED.lock().await;
    let key = unended_key(slot);
    let mut entries = load_unended(host, &key).await?;
    let before = entries.len();
    entries.retain(|entry| {
        unended_session(entry).is_none_or(|session| session.auth.meta().user_id != user_id)
    });
    if entries.len() == before {
        return Ok(());
    }
    save_unended(host, &key, &entries).await
}

/// Records the session a failed attempt to end `stored` left, its tokens
/// refreshed by the attempt, in place of `stored`. Fails when that cannot
/// be recorded: the refreshed tokens are then only in memory, and nothing
/// that holds the old ones may be erased as if it were recorded.
async fn keep_refreshed(
    host: &dyn Host,
    slot: &str,
    stored: &StoredSession,
    latest: StoredAuth,
) -> Result<()> {
    let refreshed = StoredSession {
        auth: latest,
        ..stored.clone()
    };
    keep_unended_entry(host, slot, Some(stored), refreshed)
        .await
        .inspect_err(|error| tracing::error!(%error, "could not record the refreshed session"))
}

/// The account's keys, which the device that signs this one in hands over
/// once it hears that the session is there.
struct KeysToCome<'a> {
    pending: PendingSecrets,
    /// Set to what went wrong between the devices, if anything does.
    why: &'a mut Option<QRCodeLoginError>,
}

impl KeysToCome<'_> {
    async fn receive(self) -> Result<SecretsBundle> {
        self.pending.receive().await.map_err(|error| {
            let message = format!("getting the account's keys from the other device: {error}");
            *self.why = Some(error);
            BackendError::new(ErrorCode::Cancelled, message)
        })
    }
}

/// Takes in the account's keys before this device uploads its own, so that
/// the account vouches for it from its first moment.
async fn take_keys_in(client: &Client, secrets: &SecretsBundle) -> Result<()> {
    client
        .encryption()
        .import_secrets_bundle(secrets)
        .await
        .map_err(|error| {
            BackendError::internal(format!("taking in the account's keys: {error}"))
        })?;
    let verified = client
        .encryption()
        .get_own_device()
        .await
        .map_err(|error| BackendError::internal(format!("reading this device's keys: {error}")))?
        .is_some_and(|device| device.is_cross_signed_by_owner());
    if verified {
        Ok(())
    } else {
        Err(BackendError::internal(
            "the account's keys from the other device do not vouch for this one",
        ))
    }
}

/// Deletes the stores of a slot this backend may delete: all of them where
/// it provably runs the slot alone, otherwise only `own`'s, those of a login
/// of the slot that it knows of (none when None). Stores it cannot name may
/// be those of a login another backend is making in the slot right now, in
/// a browser where two tabs can run one account; since no login opens
/// stores where another's were, what is left is only garbage, for a backend
/// that runs alone to delete. Fails once `STORES_DELETE_LIMIT` is over.
async fn delete_own_stores(
    host: &dyn Host,
    slot: &str,
    own: Option<Stores<'_>>,
) -> std::result::Result<(), String> {
    within_limit(async {
        if host.runs_slots_alone() {
            host.delete_stores(slot, None).await
        } else if let Some(own) = own {
            host.delete_login_stores(slot, own).await
        } else {
            Ok(())
        }
    })
    .await
}

pub(crate) async fn staged_recovery_proof(host: &dyn Host, slot: &str) -> Result<(String, String)> {
    let stored = host
        .load(&format!("session/{slot}"))
        .await
        .context("reading the staged replacement")?
        .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
        .filter(|stored| stored.staged)
        .ok_or_else(|| BackendError::not_found("no staged replacement session"))?;
    let user_id = stored.auth.meta().user_id.to_string();
    let sign_in = stored
        .sign_in
        .ok_or_else(|| BackendError::not_found("the staged sign-in is missing"))?;
    Ok((sign_in, user_id))
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveredSearch {
    stores: Option<String>,
    previous_owner: String,
}

#[derive(Default, Serialize, Deserialize)]
struct RecoveryLineage {
    sign_in: String,
    replaced: Vec<String>,
}

fn recovery_lineage_key(slot: &str) -> String {
    format!("recovery-lineage/{slot}")
}

async fn recovery_lineage(host: &dyn Host, slot: &str) -> Result<RecoveryLineage> {
    Ok(host
        .load(&recovery_lineage_key(slot))
        .await
        .context("reading the replacement sign-in lineage")?
        .map(|json| serde_json::from_str(&json).context("reading the replacement sign-in lineage"))
        .transpose()?
        .unwrap_or_default())
}

fn retained_stores_key(slot: &str) -> String {
    format!("retained-stores/{slot}")
}

/// How long this device keeps the keys of a device of the account that a
/// "Log in again" replaced: the keys to the messages that device received,
/// which the new device may not be able to get from anywhere else.
pub(crate) const RETIRED_KEYS_KEPT: std::time::Duration =
    std::time::Duration::from_secs(30 * 24 * 60 * 60);
/// How many replaced devices' keys this device keeps for one account at
/// most: those of the latest.
pub(crate) const RETIRED_KEYS_MOST: usize = 3;

/// What this device still keeps of one replaced login's stores.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum RetiredKeeps {
    /// Everything: the replacement has not started on this device yet.
    All,
    /// The crypto store, and the search index if the account's is there.
    Keys,
    /// The account's search index alone: the keys are gone.
    Search,
}

/// A login of the account that a "Log in again" replaced (`install_takeover`),
/// whose stores the replacement does not open.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Retired {
    /// The name of its stores; None for the slot's own location, of a
    /// session from before each login had stores of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stores: Option<String>,
    /// The exact user it was signed in as: nothing of it ever serves another.
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    /// The homeserver it was signed in on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homeserver: Option<String>,
    /// When it was replaced, in milliseconds since the Unix epoch.
    pub retired_at: u64,
    pub keeps: RetiredKeeps,
    /// Where the carry of its keys to the new device is (`carry`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub carry: Option<super::carry::Journal>,
    /// When a start first could not read what it had not sent, in
    /// milliseconds since the Unix epoch; None once one could.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_since: Option<u64>,
    /// Since when the time of its keys counts, in milliseconds since the Unix
    /// epoch, if its stores stayed whole for longer than the first start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys_from: Option<u64>,
    /// How far what it had not sent is taken over, by room (`unsent`).
    #[serde(default, skip_serializing_if = "super::unsent::Takings::is_empty")]
    pub takings: super::unsent::Takings,
}

impl Retired {
    /// Until when this device keeps its keys. Those of stores that are whole
    /// stay with them.
    pub(crate) fn keys_until(&self) -> u64 {
        let kept_for = u64::try_from(RETIRED_KEYS_KEPT.as_millis()).unwrap_or(u64::MAX);
        match self.keeps {
            RetiredKeeps::All => u64::MAX,
            _ => (self.keys_from.unwrap_or_default())
                .max(self.retired_at)
                .saturating_add(kept_for),
        }
    }

    /// Whether its keys were all looked at for the device that replaced it.
    fn keys_carried(&self) -> bool {
        self.carry.as_ref().is_some_and(|carry| carry.done)
    }
}

/// The replaced logins of a slot whose stores are still on this device,
/// latest first. A field it lacks reads as its default, as in `Journal`; a
/// login's own fields that are not optional say which login it is and when
/// its keys' time is up, and have none.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct RetiredLogins {
    pub logins: Vec<Retired>,
}

/// The replaced logins recorded for `slot`; None when there is no record.
/// A record from before each was listed (a bare mark) lists the logins the
/// slot's lineage names as replaced now, of the user `user_id`.
async fn retired_logins(
    host: &dyn Host,
    slot: &str,
    user_id: Option<&str>,
) -> Result<Option<RetiredLogins>> {
    let Some(json) = host
        .load(&retained_stores_key(slot))
        .await
        .context("reading the replaced logins")?
    else {
        return Ok(None);
    };
    if let Ok(logins) = serde_json::from_str::<RetiredLogins>(&json) {
        return Ok(Some(logins));
    }
    let lineage = recovery_lineage(host, slot).await?;
    let retired_at = now_ms();
    Ok(Some(RetiredLogins {
        logins: user_id
            .map(|user_id| {
                lineage
                    .replaced
                    .iter()
                    .map(|sign_in| Retired {
                        stores: Some(Stores::name_for(sign_in)),
                        user_id: user_id.to_owned(),
                        device_id: None,
                        homeserver: None,
                        retired_at,
                        keeps: RetiredKeeps::All,
                        carry: None,
                        unread_since: None,
                        keys_from: None,
                        takings: Default::default(),
                    })
                    .collect()
            })
            .unwrap_or_default(),
    }))
}

async fn save_retired_logins(host: &dyn Host, slot: &str, logins: &RetiredLogins) -> Result<()> {
    let json = serde_json::to_string(logins).context("recording the replaced logins")?;
    host.save(&retained_stores_key(slot), &json)
        .await
        .context("recording the replaced logins")
}

/// The replaced logins of `slot` whose keys this device keeps for the exact
/// user `user_id` signed in on `homeserver`, latest first: those a carry may
/// take keys from (`carry`). Never the stores `current` the session runs on,
/// and never a login whose keys' time is up.
pub(crate) async fn retired_keys(
    host: &dyn Host,
    slot: &str,
    user_id: &str,
    homeserver: &str,
    current: Option<&str>,
) -> Result<Vec<Retired>> {
    let Some(retired) = retired_logins(host, slot, None).await? else {
        return Ok(Vec::new());
    };
    let now = now_ms();
    let mut logins: Vec<Retired> = retired
        .logins
        .into_iter()
        .filter(|login| {
            login.user_id == user_id
                && login.homeserver.as_deref() == Some(homeserver)
                && login.keeps != RetiredKeeps::Search
                && login.stores.as_deref().is_none_or(Stores::is_name)
                && login.stores.as_deref() != current
                && now < login.keys_until()
        })
        .collect();
    logins.sort_by_key(|login| std::cmp::Reverse(login.retired_at));
    Ok(logins)
}

/// Records how far what the replaced login `stores` of `slot`, of the user
/// `user_id`, had not sent in a room is taken over; None once it is, or none
/// of it is here.
pub(super) async fn save_taking(
    host: &dyn Host,
    (slot, user_id): (&str, &str),
    stores: &Option<String>,
    room_id: &matrix_sdk::ruma::RoomId,
    taking: Option<super::unsent::Taking>,
) -> Result<()> {
    let writer = session_writer(host, slot);
    let _writing = writer.lock().await;
    let gone = || BackendError::not_found("the replaced login is gone");
    let mut retired = retired_logins(host, slot, Some(user_id))
        .await?
        .ok_or_else(gone)?;
    let login = retired
        .logins
        .iter_mut()
        .find(|login| login.stores == *stores)
        .ok_or_else(gone)?;
    let before = login.takings.get(room_id).cloned();
    if before == taking {
        return Ok(());
    }
    match taking {
        Some(taking) => login.takings.insert(room_id.to_owned(), taking),
        None => login.takings.remove(room_id),
    };
    save_retired_logins(host, slot, &retired).await
}

/// The homeserver and the stores of the session stored for `slot`, when it
/// is the sign-in `sign_in`'s.
pub(crate) async fn stored_login(
    host: &dyn Host,
    slot: &str,
    sign_in: &str,
) -> Result<Option<(String, Option<String>)>> {
    Ok(host
        .load(&format!("session/{slot}"))
        .await
        .context("reading the stored session")?
        .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
        .filter(|stored| stored.sign_in.as_deref() == Some(sign_in) && !stored.staged)
        .map(|stored| (stored.homeserver, stored.stores)))
}

/// Records where the carry of the keys of the replaced login `stores` of
/// `slot` is.
pub(crate) async fn save_carry(
    host: &dyn Host,
    slot: &str,
    stores: Option<&str>,
    journal: super::carry::Journal,
) -> Result<()> {
    // The record is the slot's: a takeover adds to it meanwhile.
    let writer = session_writer(host, slot);
    let _writing = writer.lock().await;
    let Some(mut retired) = retired_logins(host, slot, None).await? else {
        return Err(BackendError::not_found("the replaced login is gone"));
    };
    let login = retired
        .logins
        .iter_mut()
        .find(|login| login.stores.as_deref() == stores && login.keeps != RetiredKeeps::Search)
        .ok_or_else(|| BackendError::not_found("the replaced login is gone"))?;
    login.carry = Some(journal);
    save_retired_logins(host, slot, &retired).await
}

/// Deletes the keys of the replaced login `stores` of `slot`, once they were
/// carried: the account's search index, if it is there, and the login's
/// listing for a removal to find it, stay. Nothing, when the login is no
/// longer listed with its keys, or its stores stay whole for what it had not
/// sent (`unsent`): its keys go with a later start that carried them again.
pub(crate) async fn forget_retired_keys(
    host: &dyn Host,
    slot: &str,
    stores: Option<&str>,
) -> Result<()> {
    let writer = session_writer(host, slot);
    let holds_search = {
        let _writing = writer.lock().await;
        let listed = retired_logins(host, slot, None)
            .await?
            .is_some_and(|retired| {
                retired.logins.iter().any(|login| {
                    login.stores.as_deref() == stores && login.keeps == RetiredKeeps::Keys
                })
            });
        if !listed {
            return Ok(());
        }
        host.load(&format!("session/{slot}"))
            .await
            .context("reading the stored session")?
            .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
            .is_some_and(|stored| {
                let search = stored
                    .recovered_search
                    .as_ref()
                    .map_or(&stored.stores, |binding| &binding.stores);
                search.as_deref() == stores
            })
    };
    // Not under the writer: a deletion can wait for a browser a while.
    let location = Stores::named(stores);
    if holds_search {
        within_limit(host.trim_login_stores(slot, location, false)).await
    } else {
        within_limit(host.delete_login_stores(slot, location)).await
    }
    .map_err(|error| BackendError::internal(format!("deleting the replaced keys: {error}")))?;
    let _writing = writer.lock().await;
    let Some(mut retired) = retired_logins(host, slot, None).await? else {
        return Ok(());
    };
    if holds_search {
        for login in &mut retired.logins {
            if login.stores.as_deref() == stores {
                login.keeps = RetiredKeeps::Search;
            }
        }
    } else {
        retired
            .logins
            .retain(|login| login.stores.as_deref() != stores);
    }
    if retired.logins.is_empty() {
        host.remove(&retained_stores_key(slot))
            .await
            .context("forgetting the replaced logins")
    } else {
        save_retired_logins(host, slot, &retired).await
    }
}

/// Opens the crypto store of the replaced login `stores` of `slot`, which
/// nothing else opens: its device's client is gone. None when the store is
/// gone: it is not made anew.
pub(crate) async fn open_retired_keys(
    host: &dyn Host,
    slot: &str,
    stores: Option<&str>,
) -> Result<Option<std::sync::Arc<matrix_sdk_base::crypto::store::DynCryptoStore>>> {
    use matrix_sdk_base::crypto::store::IntoCryptoStore as _;
    let named = Stores::named(stores);
    if !host
        .holds_crypto_store(slot, named)
        .await
        .map_err(|error| {
            BackendError::internal(format!("looking for the replaced keys: {error}"))
        })?
    {
        return Ok(None);
    }
    let location = host.store_location(slot, named);
    #[cfg(not(target_family = "wasm"))]
    // Kept as the login's own stores are: under the store key, if any.
    let store = matrix_sdk::SqliteCryptoStore::open_with_config(&store_config(host, &location))
        .await
        .map(|store| store.into_crypto_store())
        .map_err(|error| error.to_string());
    #[cfg(target_family = "wasm")]
    let store = matrix_sdk_indexeddb::IndexeddbCryptoStore::open_with_name(&location)
        .await
        .map(|store| store.into_crypto_store())
        .map_err(|error| error.to_string());
    store
        .map(Some)
        .map_err(|error| BackendError::internal(format!("opening the replaced keys: {error}")))
}

/// Deletes what is no longer kept of the replaced logins of `slot`, whose
/// session is `stored` now: their room lists, timelines and media at once,
/// their keys after `RETIRED_KEYS_KEPT`, beyond `RETIRED_KEYS_MOST` or when
/// they are another user's. The account's search index stays where it is.
/// What cannot be deleted now is tried again at the next start.
///
/// Before that, a start takes over what the replaced logins had not sent
/// (`unsent`), and the stores of those it is still in (`left`) stay whole.
/// Stores that no start could read for `RETIRED_KEYS_KEPT` are given up once
/// their keys were carried (`carry`), which goes on meanwhile; of any that
/// stayed whole, the time of the keys counts from when they no longer do.
/// Without `left`, while the account runs, only what is no longer kept goes,
/// and the stores of a login just replaced are left whole until the next
/// start, as its client may still hold them.
async fn settle_retired(
    host: &dyn Host,
    slot: &str,
    stored: &StoredSession,
    left: Option<&super::unsent::Left>,
) -> Result<()> {
    let user_id = stored.auth.meta().user_id.as_str();
    let Some(mut retired) = retired_logins(host, slot, Some(user_id)).await? else {
        return Ok(());
    };
    let before = retired.clone();
    let search = stored
        .recovered_search
        .as_ref()
        .map_or(&stored.stores, |binding| &binding.stores);
    let now = now_ms();
    let kept_for = u64::try_from(RETIRED_KEYS_KEPT.as_millis()).unwrap_or(u64::MAX);
    retired
        .logins
        .sort_by_key(|login| std::cmp::Reverse(login.retired_at));
    let mut with_keys = 0;
    let mut settled = Vec::new();
    let mut failed = None;
    for mut login in std::mem::take(&mut retired.logins) {
        // The stores the session runs on are never a replaced login's.
        if login.stores == stored.stores {
            continue;
        }
        let holds_search = login.stores == *search;
        // Its keys could be carried only late, and get their time for it.
        let late = login.keys_from.is_some() && !login.keys_carried();
        let expired = login.user_id != user_id
            || now >= login.keys_until()
            || with_keys >= RETIRED_KEYS_MOST && !late;
        if let Some(left) = left {
            login.unread_since = left
                .is_unread(&login.stores)
                .then(|| login.unread_since.unwrap_or(now));
        }
        let given_up = login
            .unread_since
            .is_some_and(|since| now.saturating_sub(since) >= kept_for)
            && login.keys_carried();
        let whole = login.keeps == RetiredKeeps::All
            && login.user_id == user_id
            && left.is_none_or(|left| left.holds(&login.stores, given_up));
        let keeps = match login.keeps {
            RetiredKeeps::Search => RetiredKeeps::Search,
            keeps if whole => keeps,
            _ if expired => RetiredKeeps::Search,
            _ => RetiredKeeps::Keys,
        };
        let waited = now.saturating_sub(login.retired_at) >= kept_for;
        if login.keeps == RetiredKeeps::All
            && left.is_some()
            && (whole || waited || login.keys_from.is_some())
        {
            login.keys_from = Some(now);
        }
        // Only a name a login makes is used to delete: a damaged record
        // names nothing outside the slot's logins.
        if login
            .stores
            .as_deref()
            .is_some_and(|name| !Stores::is_name(name))
        {
            continue;
        }
        if keeps != login.keeps {
            let location = Stores::named(login.stores.as_deref());
            let deleted = if keeps == RetiredKeeps::Keys || holds_search {
                host.trim_login_stores(slot, location, keeps == RetiredKeeps::Keys)
                    .await
            } else {
                host.delete_login_stores(slot, location).await
            };
            match deleted {
                Ok(()) => {
                    login.keeps = keeps;
                    login.takings.clear();
                }
                Err(error) => failed = Some(error),
            }
        }
        if login.keeps != RetiredKeeps::Search && !whole && !late {
            with_keys += 1;
        }
        // A login with only the search index left is listed while the
        // account's index is there, so that a removal finds it.
        if login.keeps != RetiredKeeps::Search || holds_search {
            settled.push(login);
        }
    }
    retired.logins = settled;
    if left.is_none() && failed.is_none() && retired.logins.len() == before.logins.len() {
        let mut unchanged = before.logins.clone();
        unchanged.sort_by_key(|login| std::cmp::Reverse(login.retired_at));
        if unchanged == retired.logins {
            return Ok(());
        }
    }
    if retired.logins.is_empty() {
        host.remove(&retained_stores_key(slot))
            .await
            .context("forgetting the replaced logins")?;
    } else {
        save_retired_logins(host, slot, &retired).await?;
    }
    match failed {
        Some(error) => Err(BackendError::internal(format!(
            "deleting what a replaced login left: {error}"
        ))),
        None => Ok(()),
    }
}

/// How long the task that keeps the bound on replaced logins sleeps at most
/// before it looks at their record again.
const RETIRED_RECHECK: std::time::Duration = std::time::Duration::from_secs(6 * 60 * 60);
/// How long it waits before it tries again a deletion that failed.
const RETIRED_RETRY: std::time::Duration = std::time::Duration::from_secs(60);

/// Keeps `RETIRED_KEYS_KEPT` while the account runs as `sign_in`: the keys
/// of a replaced login go when their time is up, not at the next start.
pub(super) async fn retired_expiry_task(host: Arc<dyn Host>, slot: String, sign_in: String) {
    loop {
        let (next, soonest) = {
            let writer = session_writer(host.as_ref(), &slot);
            let _writing = writer.lock().await;
            let stored = match host.load(&format!("session/{slot}")).await {
                Ok(Some(json)) => serde_json::from_str::<StoredSession>(&json).ok(),
                Ok(None) => None,
                Err(error) => {
                    tracing::warn!(%error, "could not read the session to settle replaced logins");
                    None
                }
            };
            let Some(stored) = stored.filter(|stored| {
                !stored.staged && stored.sign_in.as_deref() == Some(sign_in.as_str())
            }) else {
                return;
            };
            let settled = settle_retired(host.as_ref(), &slot, &stored, None).await;
            if let Err(error) = &settled {
                tracing::warn!(%error, "could not delete what replaced logins no longer keep");
            }
            let soonest = if settled.is_ok() {
                if cfg!(test) {
                    std::time::Duration::from_millis(50)
                } else {
                    std::time::Duration::from_secs(1)
                }
            } else {
                RETIRED_RETRY
            };
            let next = match retired_logins(host.as_ref(), &slot, None).await {
                Ok(retired) => retired
                    .into_iter()
                    .flat_map(|retired| retired.logins)
                    // Stores still whole are the next start's to look at.
                    .filter(|login| login.keeps == RetiredKeeps::Keys)
                    .map(|login| login.keys_until())
                    .min(),
                Err(_) => None,
            };
            (next, soonest)
        };
        let wait = next.map_or(RETIRED_RECHECK, |at| {
            std::time::Duration::from_millis(at.saturating_sub(now_ms()))
                .clamp(soonest, RETIRED_RECHECK)
        });
        matrix_sdk::sleep::sleep(wait).await;
    }
}

/// Installs only a session whose generation was committed by the
/// registry. Its staged token is copied into a fresh SDK store generation.
/// A retry can see the destination already installed, even if the source
/// was cleared before the registry could finish.
pub(crate) async fn install_takeover(
    host: &dyn Host,
    slot: &str,
    takeover: &crate::app::Takeover,
) -> Result<()> {
    let source_key = format!("session/{}", takeover.source);
    let target_key = format!("session/{slot}");
    let _source_writer = session_writer(host, &takeover.source).lock_owned().await;
    let _target_writer = session_writer(host, slot).lock_owned().await;
    let current = host
        .load(&target_key)
        .await
        .context("reading the previous session")?
        .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
    if !current.as_ref().is_some_and(|session| {
        !session.staged && session.sign_in.as_deref() == Some(&takeover.sign_in)
    }) {
        let conflict = || BackendError::new(ErrorCode::Conflict, "the recovery session changed");
        if current
            .as_ref()
            .and_then(|session| session.sign_in.as_ref())
            != takeover.previous_sign_in.as_ref()
        {
            return Err(conflict());
        }
        let mut replacement = host
            .load(&source_key)
            .await
            .context("reading the staged replacement")?
            .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
            .filter(|session| {
                session.staged && session.sign_in.as_deref() == Some(&takeover.sign_in)
            })
            .ok_or_else(conflict)?;
        if replacement.auth.meta().user_id.as_str() != takeover.user_id {
            return Err(conflict());
        }
        if let Some(current) = &current {
            let previous = current.auth.meta();
            let stores = current
                .recovered_search
                .as_ref()
                .map_or_else(|| current.stores.clone(), |binding| binding.stores.clone());
            replacement.recovered_search = Some(RecoveredSearch {
                stores,
                previous_owner: format!("{} {}", previous.user_id, previous.device_id),
            });
        }
        if replacement.recovered_search.is_none()
            && let Some(previous) = &takeover.previous_generation
        {
            replacement.recovered_search = Some(RecoveredSearch {
                stores: Some(Stores::name_for(previous)),
                previous_owner: format!("{} ", takeover.user_id),
            });
        }
        let mut lineage = recovery_lineage(host, slot).await?;
        if lineage.sign_in != takeover.sign_in {
            lineage.sign_in.clone_from(&takeover.sign_in);
            if let Some(previous) = takeover
                .previous_sign_in
                .as_ref()
                .or(takeover.previous_generation.as_ref())
            {
                lineage.replaced.insert(0, previous.clone());
            }
            let json = serde_json::to_string(&lineage).context("recording the sign-in handoff")?;
            host.save(&recovery_lineage_key(slot), &json)
                .await
                .context("recording the sign-in handoff")?;
        }
        replacement.staged = false;
        let retired = match &current {
            Some(current) => {
                let previous = current.auth.meta();
                Some(Retired {
                    stores: current.stores.clone(),
                    user_id: previous.user_id.to_string(),
                    device_id: Some(previous.device_id.to_string()),
                    homeserver: Some(current.homeserver.clone()),
                    retired_at: now_ms(),
                    keeps: RetiredKeeps::All,
                    carry: None,
                    unread_since: None,
                    keys_from: None,
                    takings: Default::default(),
                })
            }
            None => takeover
                .previous_generation
                .as_ref()
                .map(|previous| Retired {
                    stores: Some(Stores::name_for(previous)),
                    user_id: takeover.user_id.clone(),
                    device_id: None,
                    homeserver: None,
                    retired_at: now_ms(),
                    keeps: RetiredKeeps::All,
                    carry: None,
                    unread_since: None,
                    keys_from: None,
                    takings: Default::default(),
                }),
        };
        let mut logins = retired_logins(host, slot, Some(&takeover.user_id))
            .await?
            .unwrap_or_default();
        if let Some(retired) = retired
            && !logins
                .logins
                .iter()
                .any(|login| login.stores == retired.stores)
        {
            logins.logins.insert(0, retired);
        }
        // Recorded even when empty: what the slot holds stays until a start
        // of the replacement has settled it.
        save_retired_logins(host, slot, &logins)
            .await
            .context("protecting the previous stores")?;
        host.set_media_session(slot, takeover.previous_sign_in.as_deref(), None)
            .await
            .context("withdrawing the previous media session")?;
        #[cfg(not(target_family = "wasm"))]
        host.remove(&super::pushers::record_key(slot))
            .await
            .context("forgetting the previous push registration")?;
        let json =
            serde_json::to_string(&replacement).context("storing the replacement session")?;
        host.save(&target_key, &json)
            .await
            .context("storing the replacement session")?;
    }
    host.remove(&source_key)
        .await
        .context("clearing the staged replacement")?;
    Ok(())
}

/// Whether `stored`, the session stored for a slot, is one `cleanup` may
/// end and delete: that of its sign-in, or any for a cleanup of the whole
/// slot. A session of another sign-in is left alone.
fn owned_by(stored: &StoredSession, cleanup: &Cleanup) -> bool {
    cleanup.sign_in.is_none() || stored.sign_in == cleanup.sign_in
}

/// The stores of the sign-in a cleanup names, which a backend that does
/// not run the slot alone may still delete (`delete_own_stores`): the
/// recorded name, once it is one a sign-in makes, or for a cleanup of the
/// whole slot the name its stored session gives. None when nothing may be
/// named.
fn cleanup_stores<'a>(
    cleanup: &'a Cleanup,
    stored: Option<&'a StoredSession>,
) -> Option<Stores<'a>> {
    let name = match (&cleanup.sign_in, stored) {
        (None, Some(stored)) => stored.stores.as_deref(),
        _ => cleanup.stores.as_deref(),
    };
    match name {
        Some(name) if Stores::is_name(name) => Some(Stores::Login(name)),
        Some(_) => None,
        // A session from before each sign-in had stores of its own.
        None => Some(Stores::Legacy),
    }
}

/// Erases what this device stored for the sign-in a recorded `cleanup`
/// names, or for the whole slot: its session, which is ended on the
/// homeserver first when `revoke` (a session the homeserver did not take
/// the end of is recorded to try again), the media route's token, the
/// unread rules and the stores. Each step can be repeated: a cleanup that
/// stops part way is finished by calling this again. Says whether the
/// homeserver took the end of the session. The caller then finishes the
/// cleanup in the registry (`Claims::finish_cleanup`).
///
/// Boxed: see `AccountBackend::apply_takeover`.
#[inline(never)]
pub fn erase<'a>(
    host: &'a dyn Host,
    slot: &'a str,
    cleanup: &'a Cleanup,
    revoke: bool,
) -> matrix_sdk::BoxFuture<'a, Result<bool>> {
    Box::pin(erase_stored(host, slot, cleanup, revoke))
}

async fn erase_stored(
    host: &dyn Host,
    slot: &str,
    cleanup: &Cleanup,
    revoke: bool,
) -> Result<bool> {
    let session_key = format!("session/{slot}");
    // A write of the session under way lands first, and none begins until
    // the session is gone.
    let writer = matrix_sdk::timeout::timeout(
        session_writer(host, slot).lock_owned(),
        SESSION_WRITE_PATIENCE,
    )
    .await
    .map_err(|_| BackendError::internal("a write of the session did not finish in time"))?;
    settle_session(host, slot).await?;
    settle_unended(host, slot).await?;
    // An account its homeserver deleted: it ended the sessions, and this
    // device keeps nothing of them to end.
    let deleted = cleanup.op == CleanupOp::Deleted;
    let revoke = revoke && !deleted;
    // A removal that stopped part way after deleting a session it could
    // never end: still not ended.
    let mut ended = !matches!(host.load(&never_reached_key(slot)).await, Ok(Some(_)));
    let stored = match host
        .load(&session_key)
        .await
        .context("reading the stored session")?
    {
        None => None,
        Some(json) => match serde_json::from_str::<StoredSession>(&json) {
            Ok(stored) => Some(stored),
            Err(_) => {
                // A record that cannot be read may still hold a session this
                // device owes an end: kept, whole, with those to end (where
                // it shows and stays until it is forgotten), never dropped.
                tracing::warn!(%slot, "the stored session cannot be read; it is kept to end");
                let _turn = UNENDED.lock().await;
                let key = unended_key(slot);
                let mut entries = load_unended(host, &key).await?;
                let kept = serde_json::Value::String(json);
                if !entries.contains(&kept) {
                    entries.push(kept);
                }
                save_unended(host, &key, &entries).await?;
                None
            }
        },
    };
    // A later sign-in's session, which this cleanup must not touch, nor
    // the stores it runs on.
    let foreign = stored.as_ref().is_some_and(|s| !owned_by(s, cleanup));
    // The stores the later sign-in runs on, which no name a cleanup holds
    // may reach.
    let foreign_stores = stored
        .as_ref()
        .filter(|_| foreign)
        .map(|s| s.stores.clone());
    let stored = if foreign {
        tracing::warn!(%slot, "the stored session is not the one being cleaned up");
        None
    } else {
        // Ending a session needs none of the account's keys.
        stored.map(|stored| StoredSession {
            secrets: None,
            ..stored
        })
    };
    if deleted && let Some(stored) = &stored {
        forget_unended_of(host, slot, stored.auth.meta().user_id.as_str()).await?;
    }
    if let Some(stored) = &stored {
        let session = stored.auth.meta();
        if never_reached(&stored.homeserver) {
            // Nothing to try now or later; a removal says so, also when it
            // is finished later.
            if cleanup.ends == Ends::Removed {
                host.save(&never_reached_key(slot), "1")
                    .await
                    .context("recording the removal")?;
            }
            ended = false;
        } else if revoke {
            // Recorded before the homeserver is asked: whatever stops this
            // part way, the device is signed out later.
            keep_unended(host, slot, stored.clone()).await?;
            match end_session(host, slot, stored).await {
                (Ok(()), latest) => {
                    // Its calls are a later sign-in's to clear before the
                    // session is forgotten; otherwise it stays to end, and
                    // the next try records that.
                    let marked = super::membership::mark_ended(
                        host,
                        session.user_id.as_str(),
                        session.device_id.as_str(),
                    )
                    .await
                    .inspect_err(|error| {
                        tracing::warn!(%error, "could not record that a device's calls ended")
                    })
                    .is_ok();
                    if marked
                        && let Err(error) =
                            forget_unended(host, slot, latest.as_ref().unwrap_or(stored)).await
                    {
                        tracing::warn!(%error, "could not record that the session ended");
                    }
                }
                // Recorded already, with the tokens the attempt refreshed.
                (Err(error), _) => {
                    tracing::warn!(%error, "could not end the stored session");
                    ended = false;
                }
            }
        }
    }
    // The media route must not keep the token of a session that is gone; a
    // later sign-in's stays, which the host decides where the token is kept.
    let own = cleanup
        .sign_in
        .clone()
        .or_else(|| stored.as_ref().and_then(|s| s.sign_in.clone()));
    host.set_media_session(slot, own.as_deref(), None)
        .await
        .context("withdrawing the session from the media route")?;
    if !foreign {
        host.remove(&session_key)
            .await
            .context("removing the stored session")?;
        host.remove(&super::unread::rules_key(slot))
            .await
            .context("removing the unread rules")?;
        for key in [
            super::settings::record_key(slot),
            super::settings::aside_key(slot),
            super::settings::damaged_key(slot),
        ] {
            host.remove(&key)
                .await
                .context("removing the settings kept here")?;
        }
        host.remove(&over_key(slot))
            .await
            .context("erasing what was kept of the session's end")?;
        host.remove(&super::presence::idle_key(slot))
            .await
            .context("removing the account's idle")?;
        #[cfg(not(target_family = "wasm"))]
        host.remove(&super::pushers::record_key(slot))
            .await
            .context("removing the push tag")?;
        host.remove(&super::pushed::unread_key(slot))
            .await
            .context("removing the events told unread")?;
        host.remove(&super::pushed::posted_key(slot))
            .await
            .context("removing the notifications told")?;
        host.remove(&super::pushed::early_key(slot))
            .await
            .context("removing the deletions owed")?;
        host.remove(&super::elsewhere::wrote_key(slot))
            .await
            .context("removing the reads written here")?;
    }
    drop(writer);
    // Nothing waits for an old client to let go of its files: requests the
    // SDK still has under way keep it a while (until the homeserver answers
    // them), and a sign-in opens stores of its own, never where these were.
    // Windows does not delete an open file: the deletion tries again for a
    // moment, and what is left then is finished later.
    let own = cleanup_stores(cleanup, stored.as_ref());
    if foreign {
        if let Some(own @ Stores::Login(name)) = own
            && foreign_stores
                .as_ref()
                .is_some_and(|f| f.as_deref() != Some(name))
        {
            // Its stores alone: the slot's search index is the later
            // sign-in's now (it claimed it when it started).
            within_limit(host.delete_sign_in_stores(slot, own))
                .await
                .context("deleting the sign-in's stores")?;
        }
    } else {
        delete_own_stores(host, slot, own)
            .await
            .context("deleting the account's stores")?;
        // A clear of the cache left unfinished has nothing left to finish.
        host.remove(&super::cache::clearing_key(slot))
            .await
            .context("deleting the account's stores")?;
    }
    if !foreign {
        // The replaced logins of the slot's user go with it, also where a
        // backend deletes only the stores it can name.
        if let Some(retired) = retired_logins(host, slot, None).await? {
            for login in &retired.logins {
                if login
                    .stores
                    .as_deref()
                    .is_some_and(|name| !Stores::is_name(name))
                {
                    continue;
                }
                within_limit(
                    host.delete_login_stores(slot, Stores::named(login.stores.as_deref())),
                )
                .await
                .context("deleting the stores of replaced logins")?;
            }
        }
        host.remove(&retained_stores_key(slot))
            .await
            .context("forgetting retained stores")?;
    }
    if cleanup.ends == Ends::Removed {
        host.remove(&recovery_lineage_key(slot))
            .await
            .context("forgetting the sign-in handoff")?;
        host.remove(&stranded_key(slot))
            .await
            .context("removing the account")?;
    }
    host.remove(&teardown_key(slot))
        .await
        .context("finishing the cleanup")?;
    host.remove(&never_reached_key(slot))
        .await
        .context("finishing the cleanup")?;
    Ok(ended)
}

/// `cleanup`, of a whole slot, with the sign-in and stores of the session
/// stored for the slot filled in when it names none. Recorded before that
/// session is deleted (`Claims::begin_cleanup` takes them in), they still
/// name what is left of it should the cleanup stop part way after. A
/// cleanup that names a sign-in already is left as it is.
pub async fn located(host: &dyn Host, slot: &str, cleanup: Cleanup) -> Result<Cleanup> {
    if cleanup.sign_in.is_some() {
        return Ok(cleanup);
    }
    let stored = host
        .load(&format!("session/{slot}"))
        .await
        .context("reading the stored session")?
        .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
    Ok(match stored {
        Some(StoredSession {
            sign_in: Some(sign_in),
            stores,
            ..
        }) => Cleanup {
            sign_in: Some(sign_in),
            stores,
            ..cleanup
        },
        _ => cleanup,
    })
}

/// Hands the host's media route the current access token of `client`.
async fn publish_media_session(host: &dyn Host, slot: &str, sign_in: &str, client: &Client) {
    let session = client.access_token().map(|access_token| MediaSession {
        homeserver: client.homeserver().to_string(),
        access_token,
        sign_in: sign_in.to_owned(),
    });
    if let Err(error) = host.set_media_session(slot, Some(sign_in), session).await {
        tracing::warn!(%error, "could not hand the media session to the host");
    }
}

/// Whether a slot has sessions the homeserver was not told had ended.
/// Whether the slot stores the session of a sign-in other than the one
/// `cleanup` is of (`owned_by`): a later sign-in, which that cleanup left
/// alone and must not be finished over. A session that cannot be read is no
/// other sign-in's.
pub async fn held_by_other(host: &dyn Host, slot: &str, cleanup: &Cleanup) -> bool {
    match host.load(&format!("session/{slot}")).await {
        Ok(Some(json)) => serde_json::from_str::<StoredSession>(&json)
            .is_ok_and(|stored| !owned_by(&stored, cleanup)),
        _ => false,
    }
}

pub async fn has_unended(host: &dyn Host, slot: &str) -> bool {
    if let Err(error) = settle_unended(host, slot).await {
        tracing::warn!(%error, "could not take in sessions to end left part way");
        return true;
    }
    !matches!(host.load(&unended_key(slot)).await, Ok(None))
}

/// Tries again to end the sessions of a slot that the homeserver was not
/// told had ended. True once none is left. The record is not held while
/// the homeserver answers: a session recorded meanwhile is kept.
pub async fn end_unended(host: &dyn Host, slot: &str) -> bool {
    if let Err(error) = settle_unended(host, slot).await {
        tracing::warn!(%error, "could not take in sessions to end left part way");
        return false;
    }
    let key = unended_key(slot);
    let entries = {
        let _turn = UNENDED.lock().await;
        match load_unended(host, &key).await {
            Ok(entries) if entries.is_empty() => return true,
            Ok(entries) => entries,
            Err(error) => {
                tracing::warn!(%error, "could not read the sessions to end");
                return false;
            }
        }
    };
    // The entries ended, as recorded when they ended: an attempt that
    // refreshed a session's tokens recorded the new pair in place of the
    // entry read (`end_session`), so that is the one to drop. An entry
    // recorded meanwhile is neither dropped nor overwritten.
    let mut ended = Vec::new();
    for entry in &entries {
        let Some(stored) = unended_session(entry) else {
            continue;
        };
        let session = stored.auth.meta();
        // Recorded before such sessions were left out: dropped.
        if never_reached(&stored.homeserver) {
            ended.push(entry.clone());
            continue;
        }
        match end_session(host, slot, &stored).await {
            // Its calls are a later sign-in's to clear before the session is
            // forgotten: otherwise nothing would ever say they ended.
            (Ok(()), latest) => match super::membership::mark_ended(
                host,
                session.user_id.as_str(),
                session.device_id.as_str(),
            )
            .await
            {
                Ok(()) => match latest.map(|latest| serde_json::to_value(&latest)) {
                    Some(Ok(latest)) => ended.push(latest),
                    Some(Err(_)) => {}
                    None => ended.push(entry.clone()),
                },
                Err(error) => {
                    tracing::warn!(%error, "could not record that a device's calls ended");
                }
            },
            (Err(error), _) => {
                tracing::warn!(%error, "the homeserver did not take the end of a session yet");
            }
        }
    }
    let _turn = UNENDED.lock().await;
    // Read again: sessions may have been recorded while this asked.
    let left: Vec<serde_json::Value> = match load_unended(host, &key).await {
        Ok(entries) => entries
            .into_iter()
            .filter(|entry| !ended.contains(entry))
            .collect(),
        Err(error) => {
            tracing::warn!(%error, "could not read the sessions to end");
            return false;
        }
    };
    if let Err(error) = save_unended(host, &key, &left).await {
        tracing::warn!(%error, "could not record the sessions still to end");
        return false;
    }
    left.is_empty()
}

/// Gives an account that has never used encryption its identity, in the
/// background, on the session `active` its login started and on no other:
/// the task is that session's, and stops with it. An account that has an
/// identity is left alone.
///
/// The setup is the login's own, and goes out once: the first upload
/// carries no password. Only when the homeserver answers that very upload
/// with its question, offering the password stage, is `password` sent, once,
/// as the answer, and only for that same attempt (see
/// `Encryption::continue_cross_signing_setup`). Any other outcome (a refusal,
/// a lost answer, a question the password does not answer) leaves the
/// account as the homeserver has it: the start's query puts the keys in use
/// if the homeserver took them, and otherwise the user sets the identity up
/// from Settings or the sidebar.
fn set_up_identity(active: &Arc<Active>, password: Option<(UserIdentifier, String)>) {
    let client = active.client.clone();
    let session = Arc::downgrade(active);
    active.keep(spawn(async move {
        client
            .encryption()
            .wait_for_e2ee_initialization_tasks()
            .await;
        // A reset the user started meanwhile runs first, or this waits:
        // the two would each make an identity.
        let Some(active) = session.upgrade() else {
            return;
        };
        let _resetting = active.resetting.lock().await;
        let encryption = client.encryption();
        let error = match encryption.bootstrap_cross_signing_if_needed(None).await {
            Ok(()) => return,
            Err(error) => error,
        };
        let asks_password = error.as_uiaa_response().is_some_and(|info| {
            info.flows
                .iter()
                .any(|flow| flow.stages.len() == 1 && flow.stages[0].as_str() == "m.login.password")
        });
        let (Some((identifier, password)), true) = (password, asks_password) else {
            tracing::warn!(%error, "could not set up the account's identity");
            return;
        };
        let session_id = error
            .as_uiaa_response()
            .and_then(|info| info.session.clone());
        let attempt = match encryption.identity_archive_state().await {
            Ok(state) => state.generation,
            Err(error) => {
                tracing::warn!(%error, "could not read the identity archive");
                return;
            }
        };
        let mut answer = UiaaPassword::new(identifier, password);
        answer.session = session_id;
        match encryption
            .continue_cross_signing_setup(attempt, AuthData::Password(answer))
            .await
        {
            Ok(true) => {}
            Ok(false) => tracing::info!("the identity's setup ended before the password went"),
            Err(error) => tracing::warn!(%error, "could not set up the account's identity"),
        }
    }));
}

impl Discovered {
    /// Refuses a homeserver the backend cannot sync with, before an account
    /// is made or logged in there.
    fn check_can_sync(&self) -> Result<()> {
        if self.info.sliding_sync {
            Ok(())
        } else {
            Err(BackendError::unsupported(NO_SLIDING_SYNC))
        }
    }
}

/// Says whether no client of this run of the app was built on the stores at
/// `location` before, and records that one is now. A client built as the
/// only user of its stores must be the first on them: one that went before
/// may still have store work under way (a write that runs on after the
/// command that started it, the answer to a request still in flight), and
/// the SDK gives no way to wait for all of it. No location is opened twice
/// in a run: a login opens stores of its own (`Stores::new_name`), and a
/// stored session is restored once, when its account starts; deleting the
/// stores of a client that is gone needs no such wait, since nothing opens
/// them again.
fn first_client_on(location: &str) -> bool {
    static OPENED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::LazyLock::new(Default::default);
    OPENED.lock().unwrap().insert(location.to_owned())
}

/// How ending a session this device will not use went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Abandoned {
    /// The homeserver took its end.
    Ended,
    /// Recorded, to end later.
    Recorded,
    /// Neither: its credential is only where it was found.
    Lost,
}

impl Inner {
    fn session_key(&self) -> String {
        format!("session/{}", self.slot)
    }

    /// The client on the stores of one login of the account.
    async fn build_client(&self, homeserver: &str, stores: Stores<'_>) -> Result<Client> {
        let location = self.host.store_location(&self.slot, stores);
        let exclusive = self.host.opens_stores_alone();
        if exclusive && !first_client_on(&location) {
            // Never in this backend: a login opens stores of its own, and a
            // session is restored once, when its account starts. Should it
            // come to pass, the account stays closed until the app starts
            // again rather than build a client that trusts it is alone while
            // the other's store work may go on.
            return Err(BackendError::internal(
                "these stores were opened before in this run of the app; start it again to use them",
            ));
        }
        self.client_on(homeserver, &location, exclusive).await
    }

    /// The client on the stores at `location`, built as their only user when
    /// `exclusive`.
    async fn client_on(&self, homeserver: &str, location: &str, exclusive: bool) -> Result<Client> {
        let builder = Client::builder()
            .homeserver_url(homeserver)
            .media_fetcher(Arc::new(super::web_page::FilesOnly))
            // The backend requires simplified sliding sync; asking for it
            // outright keeps a restart from needing the network. Unstable
            // is the only version the SDK's sync loop speaks; see
            // `can_sync_with`.
            .sliding_sync_version_builder(VersionBuilder::Unstable)
            .handle_refresh_tokens()
            // Threads are kept apart from the room's own timeline, with a
            // summary on the message each starts at. Subscribing to threads
            // is a matter of homeserver support that is not there yet.
            .with_threading_support(ThreadingSupport::Enabled {
                with_subscriptions: false,
            })
            .with_encryption_settings(EncryptionSettings {
                // No identity is set up on its own at a start, as in v1.9.3:
                // only a login's own setup (`set_up_identity`) or the user's
                // does that.
                auto_enable_cross_signing: false,
                backup_download_strategy: BackupDownloadStrategy::AfterDecryptionFailure,
                auto_enable_backups: true,
            })
            // Each client holds the stores' cross-process locks under a name
            // of its own. Under a shared name, a client would take another's
            // lease as its own: one still letting go of the stores while the
            // next one opens them, or any second process on them, would write
            // at the same time.
            .cross_process_store_config(CrossProcessLockConfig::multi_process(format!(
                "dirac-{}",
                random_id()
            )))
            // Where the host proves that this backend alone opens the stores,
            // the client takes no cross-process lock and skips the reads that
            // only another backend's writes would need: about a third less
            // reading and writing while the rooms come in after a login.
            .exclusive_store_access(exclusive);
        #[cfg(not(target_family = "wasm"))]
        let builder = {
            crate::transport::check(homeserver)?;
            crate::transport::configure_with(
                crate::transport::HTTPS_ONLY,
                builder,
                self.host.proxy(),
                self.connected.clone(),
            )?
        };
        // With the host's store key, the stores' files are encrypted whole
        // (SQLCipher), as a folder kept in the clear is once converted
        // (`store_conversion`).
        #[cfg(not(target_family = "wasm"))]
        let builder = builder.sqlite_store_with_config_and_cache_path(
            store_config(self.host.as_ref(), location),
            None::<&str>,
        );
        #[cfg(target_family = "wasm")]
        let builder = builder.indexeddb_store(location, None);
        builder
            .build()
            .await
            .context("opening the account's stores")
    }

    /// Runs once when the account is created, holding the account's
    /// lifecycle: finishes a teardown that stopped part way, then picks up
    /// a stored session.
    pub(super) async fn restore(self: &Arc<Self>) {
        // Sessions an earlier logout could not end are tried again in the
        // background, once a cleanup under way has recorded what it did not
        // end: nothing here waits on the homeserver for them.
        let retry_unended = || {
            let host = self.host.clone();
            let slot = self.slot.clone();
            spawn(async move {
                end_unended(host.as_ref(), &slot).await;
            });
        };
        // What a write stopped part way left (a crash between writing and
        // renaming), taken in before anything reads the session.
        if let Err(error) = settle_unsaved(self.host.as_ref(), &self.slot).await {
            self.teardown_failed(&error);
            return;
        }
        // A cleanup recorded for the slot goes on before anything else, and
        // the session it cleans up is never used. One that cannot be read
        // keeps the account down.
        let pending = noted_if_slow("the restore's cleanup", self.pending_cleanup()).await;
        let cleaned = match &pending {
            Ok(Some(cleanup)) => Some(self.finish(cleanup, None).await),
            _ => None,
        };
        retry_unended();
        match pending {
            Ok(None) => {}
            Ok(Some(cleanup)) => {
                match cleaned.expect("cleaned up") {
                    Ok(_) if cleanup.ends == Ends::Freed => {
                        self.blank_summary();
                        self.phase.send_replace(Phase::NoSession);
                    }
                    // A removal: whoever removes the slot finishes it.
                    Ok(_) => {
                        self.phase.send_replace(Phase::NoSession);
                    }
                    Err(error) => self.teardown_failed(&error),
                }
                return;
            }
            Err(error) => {
                self.teardown_failed(&error);
                return;
            }
        }
        match self.host.load(&stranded_key(&self.slot)).await {
            Ok(Some(user_id)) => {
                // A second copy of an account this device has already: it
                // stays down, for the user to remove.
                self.update_summary(|s| {
                    s.user_id = Some(user_id);
                    s.phase = AccountPhase::Failed;
                    s.attention = Some(Attention::LoggedOut);
                });
                self.phase.send_replace(Phase::Failed(
                    "another account on this device is the same user".to_owned(),
                ));
                return;
            }
            Ok(None) => {}
            Err(error) => {
                tracing::warn!(%error, "could not read whether the account was set aside");
            }
        }
        let stored = match self.host.load(&self.session_key()).await {
            Ok(Some(json)) => {
                serde_json::from_str::<StoredSession>(&json).map_err(|e| e.to_string())
            }
            Ok(None) => {
                // A login that stopped before it stored its session may have
                // claimed its user already. No login is under way: the
                // lifecycle is this restore's.
                if let Err(error) = noted_if_slow(
                    "the restore's release",
                    self.claims.release(&self.slot, None),
                )
                .await
                {
                    tracing::warn!(%error, "could not give the account's user up");
                }
                // Whatever stores are left are an earlier login's. A slot
                // that still holds some is not offered to a login.
                if let Err(error) =
                    noted_if_slow("the restore's deletion", self.clear_leftovers(None)).await
                {
                    self.teardown_failed(&error);
                    return;
                }
                self.update_summary(|s| s.phase = AccountPhase::Pending);
                self.phase.send_replace(Phase::NoSession);
                return;
            }
            Err(error) => Err(error),
        };
        let result = match stored {
            Ok(stored) => self.restore_stored(stored).await,
            Err(error) => Err(BackendError::internal(format!(
                "reading the stored session: {error}"
            ))),
        };
        if result.is_err() && self.closing() {
            // Shut down while it was being restored: it stays down, and the
            // stored session stays for the next run.
            self.phase.send_replace(Phase::NoSession);
            return;
        }
        if let Err(error) = result {
            tracing::error!(slot = %self.slot, %error, "could not restore the session");
            // A clear of the cache that is to finish keeps its session: it is
            // shown as such, for the user to try again.
            let clearing = self.clear_unfinished().await;
            self.start_failed(&error, clearing);
        }
    }

    /// The cleanup the slot is under, if any: the one the registry records,
    /// or one recorded now for what a start must not use, a session a login
    /// left part way (`StoredSession::staged`) or a sign-out an earlier
    /// build left unfinished. Fails when the registry cannot say.
    async fn pending_cleanup(&self) -> Result<Option<Cleanup>> {
        if let Some(cleanup) = super::stored_cleanup(self.host.as_ref(), &self.slot).await? {
            // Asked for again, which leaves it as it is and says that this
            // account is going on with it.
            return self.record_cleanup(cleanup).await.map(Some);
        }
        let stored = self
            .host
            .load(&self.session_key())
            .await
            .context("reading the stored session")?
            .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
        let op = if stored.as_ref().is_some_and(|s| s.staged) {
            CleanupOp::FailedLogin
        } else if self
            .host
            .load(&teardown_key(&self.slot))
            .await
            .context("reading whether a sign-out is to finish")?
            .is_some()
        {
            CleanupOp::SignOut
        } else {
            return Ok(None);
        };
        let cleanup = Cleanup {
            op,
            sign_in: stored.as_ref().and_then(|s| s.sign_in.clone()),
            stores: stored.and_then(|s| s.stores),
            ends: Ends::Freed,
        };
        self.record_cleanup(cleanup).await.map(Some)
    }

    /// Records a cleanup in the registry (`Claims::begin_cleanup`). When the
    /// registry's answer does not come, what it stored decides: a cleanup
    /// of this sign-in found there is the one in force, and goes on.
    pub(super) async fn record_cleanup(&self, cleanup: Cleanup) -> Result<Cleanup> {
        match self.claims.begin_cleanup(&self.slot, cleanup.clone()).await {
            Ok(recorded) => Ok(recorded),
            Err(error) => match super::stored_cleanup(self.host.as_ref(), &self.slot).await {
                Ok(Some(stored)) if stored.sign_in == cleanup.sign_in => Ok(stored),
                _ => Err(error),
            },
        }
    }

    async fn restore_stored(self: &Arc<Self>, mut stored: StoredSession) -> Result<()> {
        // Those of other logins are never opened, and go now. Should they
        // not, they are no use to anything and go at the next start.
        if let Err(error) = self.clear_leftovers(Some(&stored)).await {
            tracing::warn!(%error, "could not delete what earlier logins left");
        }
        // A session from before sign-ins had IDs gets one, once: stored
        // before the session is used, it is the one every later start
        // reads.
        let sign_in = match stored.sign_in.clone() {
            Some(sign_in) => sign_in,
            None => {
                let sign_in = random_id();
                stored.sign_in = Some(sign_in.clone());
                let json = serde_json::to_string(&stored).context("storing the session")?;
                self.host
                    .save(&self.session_key(), &json)
                    .await
                    .context("storing the session")?;
                sign_in
            }
        };
        let lineage = recovery_lineage(self.host.as_ref(), &self.slot).await?;
        // Shown while the stores open, which can take a moment.
        let session = stored.auth.meta();
        self.update_summary(|s| {
            s.account = session.user_id.to_string();
            s.user_id = Some(session.user_id.to_string());
            s.device_id = Some(session.device_id.to_string());
            s.homeserver = Some(stored.homeserver.clone());
            s.sign_in = Some(sign_in.clone());
            if lineage.sign_in == sign_in {
                s.replaced_sign_ins = Some(lineage.replaced.clone());
            }
        });
        if self.clear_unfinished().await {
            // A clear of the cache stopped past its point of no return: it is
            // finished before the account starts. What replaced logins left
            // waits for the next start.
            let location = self.host.store_location(&self.slot, stored.stores());
            let exclusive = self.host.opens_stores_alone() && first_client_on(&location);
            return self.start_cleared(stored, exclusive).await;
        }
        let client = self
            .build_client(&stored.homeserver, Stores::named(stored.stores.as_deref()))
            .await?;
        let unsent = self.take_over_unsent(&client, &stored).await?;
        let changes = self.prepare_client(&client, &sign_in);
        let over = Over::load(self.host.as_ref(), &self.slot, &sign_in).await;
        // Restoring it asks the homeserver already.
        client.http_client().set_session_over(over.is_some());
        client
            .restore_session(AuthSession::from(stored.auth.clone()))
            .await
            .context("restoring the session")?;
        let left = unsent.settle(&client).await?;
        if let Err(error) =
            settle_retired(self.host.as_ref(), &self.slot, &stored, Some(&left)).await
        {
            tracing::warn!(%error, "could not delete what replaced logins left");
        }
        // Taking them in waits for the homeserver: while the session is over
        // they stay for the next start.
        if over.is_none() {
            self.take_kept_keys(&client, &sign_in, stored.secrets).await;
        }
        self.activate(client, changes, sign_in, stored.stores, false)
            .await?;
        Ok(())
    }

    /// Takes over what the replaced logins of the slot, whose session is
    /// `stored` now, had not sent, into the stores of `client`.
    async fn take_over_unsent<'a>(
        &'a self,
        client: &Client,
        stored: &'a StoredSession,
    ) -> Result<super::unsent::Taken<'a>> {
        let user_id = stored.auth.meta().user_id.as_str();
        let mut logins = retired_logins(self.host.as_ref(), &self.slot, Some(user_id))
            .await?
            .unwrap_or_default()
            .logins;
        logins.retain(|login| {
            login.keeps == RetiredKeeps::All
                && login.user_id == user_id
                && login.stores != stored.stores
                && login.stores.as_deref().is_none_or(Stores::is_name)
        });
        logins.sort_by_key(|login| login.retired_at);
        let logins = logins
            .into_iter()
            .map(|login| (login.stores, login.takings))
            .collect();
        let slot = (&*self.slot, user_id);
        super::unsent::take_in(self.host.as_ref(), slot, logins, client).await
    }

    /// Has the stores of `client` take in the account's keys a "Log in
    /// again" with a QR code left with the session, and drops them there. Not
    /// in their place yet, they stay for the next start: the account runs
    /// meanwhile, as one that was not verified.
    async fn take_kept_keys(&self, client: &Client, sign_in: &str, secrets: Option<SecretsBundle>) {
        let Some(secrets) = secrets else { return };
        if let Err(error) = take_keys_in(client, &secrets).await {
            tracing::warn!(%error, "could not take in the account's keys yet");
            return;
        }
        let _writer = session_writer(self.host.as_ref(), &self.slot)
            .lock_owned()
            .await;
        let key = self.session_key();
        let dropped = async {
            let stored = self
                .host
                .load(&key)
                .await
                .context("reading the stored session")?
                .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
                .filter(|stored| stored.sign_in.as_deref() == Some(sign_in));
            let Some(mut stored) = stored else {
                return Ok(());
            };
            stored.secrets = None;
            let json = serde_json::to_string(&stored).context("storing the session")?;
            self.host
                .save(&key, &json)
                .await
                .context("storing the session")
        };
        if let Err(error) = dropped.await {
            tracing::warn!(%error, "could not drop the keys kept with the session");
        }
    }

    pub(super) async fn apply_takeover(
        self: &Arc<Self>,
        takeover: &crate::app::Takeover,
    ) -> Result<()> {
        let _turn = self.lifecycle.lock().await;
        if let Some(error) = self.closing.borrow().error() {
            return Err(error);
        }
        let authorized = crate::app::stored_takeover(self.host.as_ref(), &self.slot).await?;
        if authorized.as_ref() != Some(takeover) {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "the replacement session is no longer authorized",
            ));
        }
        let phase = self.phase.borrow().clone();
        if let Phase::Active(active) = &phase {
            if active.sign_in == takeover.sign_in {
                return Ok(());
            }
            if !super::stop_sync(&active.sync).await {
                self.sync_goes_on(active);
                return Err(BackendError::new(
                    ErrorCode::Timeout,
                    "the previous session did not stop",
                ));
            }
            active.client.send_queue().set_enabled(false).await;
        }
        self.phase.send_replace(Phase::Starting);
        self.update_summary(|summary| summary.phase = AccountPhase::Restoring);
        if let Phase::Active(active) = phase {
            self.finish_commands(super::cache::COMMANDS_PATIENCE).await;
            active.stop_tasks_and_writes().await;
            active.search.close().await;
        }
        let result = async {
            install_takeover(self.host.as_ref(), &self.slot, takeover).await?;
            let json = self
                .host
                .load(&self.session_key())
                .await
                .context("reading the replacement session")?
                .ok_or_else(|| BackendError::not_found("the replacement session is missing"))?;
            let stored = serde_json::from_str(&json).context("reading the replacement session")?;
            self.restore_stored(stored).await
        }
        .await;
        if let Err(error) = &result {
            self.start_failed(error, false);
        }
        result
    }

    /// Deletes the stores of the slot that `stored`, its stored session,
    /// does not name: all of them for a slot without one. They are what
    /// earlier logins left: a login that failed, or a logout whose
    /// deletion did not finish. No store is opened where they were.
    ///
    /// Only a backend that provably runs the slot alone does: any other may
    /// find there the stores of a login that another backend is making and
    /// has not stored the session of yet. What it leaves is never opened.
    async fn clear_leftovers(&self, stored: Option<&StoredSession>) -> Result<()> {
        if !self.host.runs_slots_alone()
            || self
                .host
                .load(&retained_stores_key(&self.slot))
                .await
                .context("checking for retained account stores")?
                .is_some()
        {
            return Ok(());
        }
        within_limit(
            self.host
                .delete_stores(&self.slot, stored.map(StoredSession::stores)),
        )
        .await
        .context("deleting what earlier logins left")
    }

    pub(super) async fn discover(&self, params: DiscoverParams) -> Result<ServerInfo> {
        let server = server_of(&params.server);
        if server.is_empty() {
            return Err(BackendError::bad_request("no homeserver given"));
        }
        // Someone waits on the login screen for this. A homeserver that
        // limits it (Continuwuity limits asking how to log in, with no time
        // given) is answered at once, as a login is.
        // Refused before anything is sent where the SDK would reach the
        // address in cleartext.
        #[cfg(not(target_family = "wasm"))]
        let probe = crate::transport::discovery(server, self.host.proxy())?;
        #[cfg(target_family = "wasm")]
        let probe = Client::builder().server_name_or_homeserver_url(server);
        let probe = match probe.request_config(at_once()).build().await {
            Ok(probe) => probe,
            Err(e) => {
                #[cfg(not(target_family = "wasm"))]
                {
                    if let Some(why) = crate::error::certificate_problem(&e) {
                        return Err(BackendError::new(ErrorCode::Certificate, why));
                    }
                    if crate::transport::refused_redirect(&e) {
                        return Err(BackendError::new(
                            ErrorCode::Insecure,
                            crate::transport::NOT_SECURE,
                        ));
                    }
                    // The SDK keeps the error of the `.well-known` lookup, not
                    // that of asking the address itself for its versions: a
                    // certificate refused there would read as no homeserver.
                    let base = if server.contains("://") {
                        server.to_owned()
                    } else {
                        format!("https://{server}")
                    };
                    if let Ok(client) = crate::transport::client(self.host.proxy())
                        && let Some(why) = crate::transport::why_unreachable(&client, &base).await
                    {
                        return Err(why);
                    }
                }
                return Err(BackendError::new(
                    ErrorCode::NotFound,
                    format!("no homeserver at {server}: {e}"),
                ));
            }
        };
        // Where discovery led, `.well-known` included.
        #[cfg(not(target_family = "wasm"))]
        crate::transport::check_found(server, &probe.homeserver())?;

        let versions = probe
            .supported_versions()
            .await
            .context("asking the homeserver for its versions")?;
        let sliding_sync = can_sync_with(&probe.available_sliding_sync_versions().await);
        let flows = probe
            .matrix_auth()
            .get_login_types()
            .await
            .context("asking the homeserver how to log in")?;

        let mut password_login = false;
        let mut sso = None;
        for flow in flows.flows {
            match flow {
                LoginType::Password(_) => password_login = true,
                LoginType::Sso(flow) => {
                    sso = Some(SsoInfo {
                        providers: flow
                            .identity_providers
                            .into_iter()
                            .map(|p| SsoProvider {
                                id: p.id,
                                name: p.name,
                                icon: p.icon.map(|i| i.to_string()),
                                brand: p.brand.map(|b| b.to_string()),
                            })
                            .collect(),
                    });
                }
                _ => {}
            }
        }
        let oauth = probe.oauth().server_metadata().await.is_ok();
        let qr_login = if oauth && sliding_sync && params.without_qr != Some(true) {
            // One that cannot say right now offers what it did before.
            super::qr::support(&probe).await.unwrap_or_else(|_| {
                let before = self.discovered(&params.server).ok()?;
                before.info.qr_login
            })
        } else {
            None
        };

        let info = ServerInfo {
            base_url: probe.homeserver().to_string(),
            versions: versions
                .versions
                .iter()
                .filter_map(|v| v.as_str().map(str::to_owned))
                .collect(),
            sliding_sync,
            password_login,
            sso,
            oauth,
            qr_login,
        };
        let mut discovered = self.discovered.lock().unwrap();
        discovered.retain(|(known, _)| known != server);
        if discovered.len() >= REMEMBERED_SERVERS {
            discovered.remove(0);
        }
        discovered.push((
            server.to_owned(),
            Arc::new(Discovered {
                probe,
                info: info.clone(),
            }),
        ));
        Ok(info)
    }

    /// What `auth.discover` found for a server.
    pub(super) fn discovered(&self, server: &str) -> Result<Arc<Discovered>> {
        let server = server_of(server);
        self.discovered
            .lock()
            .unwrap()
            .iter()
            .find(|(known, _)| known == server)
            .map(|(_, discovered)| discovered.clone())
            .ok_or_else(|| BackendError::bad_request(format!("auth.discover {server} first")))
    }

    pub(super) async fn sso_url(&self, params: SsoUrlParams) -> Result<SsoUrl> {
        let discovered = self.discovered(&params.server)?;
        let url = discovered
            .probe
            .matrix_auth()
            .get_sso_login_url(&params.redirect_url, params.idp_id.as_deref())
            .await
            .context("building the single sign-on address")?;
        Ok(SsoUrl {
            url: for_action(url, params.action)?,
        })
    }

    pub(super) async fn register_flows(
        &self,
        params: RegisterFlowsParams,
    ) -> Result<RegisterFlows> {
        let discovered = self.discovered(&params.server)?;
        let status = |status| RegisterFlows {
            status,
            flows: Vec::new(),
            params: Default::default(),
            retry_after_ms: None,
        };
        // Asked with nothing, a homeserver that takes new accounts answers
        // with what it wants first.
        let refused = match discovered
            .probe
            .send(register::v3::Request::new())
            .with_request_config(at_once())
            .await
        {
            Err(refused) => refused,
            Ok(_) => {
                return Err(BackendError::internal(
                    "the homeserver made an account without a name or password",
                ));
            }
        };
        if let Some(info) = refused.as_uiaa_response() {
            return Ok(RegisterFlows {
                flows: info
                    .flows
                    .iter()
                    .map(|flow| flow.stages.iter().map(|s| s.as_str().to_owned()).collect())
                    .collect(),
                params: info
                    .params
                    .as_ref()
                    .and_then(|params| serde_json::from_str(params.get()).ok())
                    .unwrap_or_default(),
                ..status(RegistrationStatus::Open)
            });
        }
        let error = refused.into_backend_error();
        Ok(match error.matrix.as_ref() {
            Some(matrix) if matrix.status == 403 => status(RegistrationStatus::Disabled),
            Some(matrix) if matrix.status == 429 => RegisterFlows {
                retry_after_ms: matrix.retry_after_ms,
                ..status(RegistrationStatus::Limited)
            },
            Some(matrix) if matrix.status == 400 => status(RegistrationStatus::Invalid),
            _ => return Err(error),
        })
    }

    /// Creates the account, answering what the homeserver asks through the
    /// user, and starts on the session the homeserver hands out with it. A
    /// homeserver may make the account without a session; the slot stays a
    /// blank login then, for the user to log in.
    pub(super) async fn register(
        self: &Arc<Self>,
        params: RegisterParams,
        asker: &Asker,
    ) -> Result<Registered> {
        let turn = self.lifecycle.lock().await;
        self.ready_for_login().await?;
        let discovered = self.discovered(&params.server)?;
        discovered.check_can_sync()?;
        let probe = discovered.probe.clone();
        let device_name = params
            .device_name
            .clone()
            .unwrap_or_else(|| self.host.device_name());
        let username = params.username.trim().to_owned();
        let password = params.password.clone();
        let uia = Uia::new(asker, probe.homeserver()).email(probe.clone(), EmailPurpose::Register);
        // The user may take their time over the homeserver's questions; a
        // shutdown or a removal does not wait for them.
        let asking = Asking::new(&probe);
        let response = self
            .unless_closing(
                &asking,
                uia.run(|auth| {
                    let mut request = register::v3::Request::new();
                    request.username = Some(username.clone());
                    request.password = Some(password.clone());
                    request.initial_device_display_name = Some(device_name.clone());
                    // No refresh token: see `login`.
                    request.auth = auth;
                    let probe = probe.clone();
                    let asking = &asking;
                    async move {
                        let sent = probe.send(request).with_request_config(with_secret());
                        asking
                            .answered(sent.into_future())
                            .await
                            .map_err(Refusal::from_http)
                    }
                }),
            )
            .await?;
        let (Some(access_token), Some(device_id)) = (response.access_token, response.device_id)
        else {
            return Ok(Registered {
                account: response.user_id.to_string(),
                signed_in: false,
                device_id: None,
                switched: false,
            });
        };
        let session = MatrixSession {
            meta: SessionMeta {
                user_id: response.user_id,
                device_id,
            },
            tokens: SessionTokens {
                access_token,
                refresh_token: response.refresh_token,
            },
        };
        let homeserver = discovered.info.base_url.clone();
        let (logged_in, active) = self
            .start_session(&homeserver, StoredAuth::Matrix(session), None)
            .await?;
        drop(turn);
        let Some(active) = active else {
            // An account this device has already: its identity is set up.
            return Ok(Registered {
                account: logged_in.account,
                signed_in: true,
                device_id: Some(logged_in.device_id),
                switched: true,
            });
        };
        // The homeserver may ask for the password again for the identity.
        let identifier =
            UserIdentifier::Matrix(MatrixUserIdentifier::new(logged_in.account.clone()));
        set_up_identity(&active, Some((identifier, params.password)));
        Ok(Registered {
            account: logged_in.account,
            signed_in: true,
            device_id: Some(logged_in.device_id),
            switched: false,
        })
    }

    /// Sets a new password for the account behind an email address: the
    /// homeserver mails a link, and takes the password once the user has
    /// followed it. A homeserver that also wants the password stage has it
    /// name the address. Other devices stay signed in.
    pub(super) async fn reset_password(
        &self,
        params: ResetPasswordParams,
        asker: &Asker,
    ) -> Result<()> {
        let discovered = self.discovered(&params.server)?;
        let probe = discovered.probe.clone();
        let mut uia = Uia::new(asker, probe.homeserver())
            .identity(UserIdentifier::Email(EmailUserIdentifier::new(
                params.email.trim().to_owned(),
            )))
            .email(probe.clone(), EmailPurpose::ResetPassword);
        uia.send_email_first(&params.email).await?;
        let new_password = params.new_password;
        uia.run(|auth| {
            let mut request = change_password::v3::Request::new(new_password.clone());
            request.logout_devices = false;
            request.auth = auth;
            let probe = probe.clone();
            async move {
                probe
                    .send(request)
                    .with_request_config(with_secret())
                    .await
                    .map(|_| ())
                    .map_err(Refusal::from_http)
            }
        })
        .await
    }

    pub(super) async fn login_password(
        self: &Arc<Self>,
        params: LoginPasswordParams,
    ) -> Result<LoggedIn> {
        let user = params.user.trim();
        // An address with an @ that is not an MXID is an email address.
        let identifier = if !user.starts_with('@') && user.contains('@') {
            UserIdentifier::Email(EmailUserIdentifier::new(user.to_owned()))
        } else {
            UserIdentifier::Matrix(MatrixUserIdentifier::new(user.to_owned()))
        };
        let info = LoginInfo::Password(Password::new(identifier.clone(), params.password.clone()));
        let (logged_in, active) = self.login(&params.server, info, params.device_name).await?;
        // The homeserver may want the password again for this; it is at hand,
        // and goes only to the session this login started.
        if let Some(active) = active {
            set_up_identity(&active, Some((identifier, params.password)));
        }
        Ok(logged_in)
    }

    pub(super) async fn login_token(
        self: &Arc<Self>,
        params: LoginTokenParams,
    ) -> Result<LoggedIn> {
        let info = LoginInfo::Token(Token::new(params.token));
        let (logged_in, active) = self.login(&params.server, info, params.device_name).await?;
        // Homeservers take a first identity without asking who is there.
        if let Some(active) = active {
            set_up_identity(&active, None);
        }
        Ok(logged_in)
    }

    /// Single sign-on in the system's browser: the homeserver sends the
    /// browser back to a loopback address of this backend with a login
    /// token, which logs in.
    #[cfg(not(target_family = "wasm"))]
    pub(super) async fn login_sso(self: &Arc<Self>, params: LoginSsoParams) -> Result<LoggedIn> {
        /// How long the browser has to come back.
        const PATIENCE: std::time::Duration = std::time::Duration::from_secs(300);

        let discovered = self.discovered(&params.server)?;
        let loopback = super::loopback::Loopback::bind().await?;
        let url = discovered
            .probe
            .matrix_auth()
            .get_sso_login_url(&loopback.redirect_url, params.idp_id.as_deref())
            .await
            .context("building the single sign-on address")?;
        let url = for_action(url, params.action)?;

        // A sign-on started again gives up the one before.
        let (give_up, given_up) = tokio::sync::oneshot::channel();
        if let Some(previous) = self.sso_waiting.lock().unwrap().replace(give_up) {
            let _ = previous.send(());
        }
        self.host
            .open_url(&url)
            .map_err(|error| BackendError::unsupported(format!("opening the browser: {error}")))?;

        // Also when this ends without an answer: a sign-in given up.
        struct Browser(Arc<dyn crate::host::Host>);
        impl Drop for Browser {
            fn drop(&mut self) {
                self.0.close_browser();
            }
        }
        let _browser = Browser(self.host.clone());
        let mut closing = self.closing.subscribe();
        let (token, arrival) = tokio::select! {
            arrived = tokio::time::timeout(PATIENCE, loopback.token()) => match arrived {
                Ok(arrived) => arrived?,
                Err(_) => {
                    return Err(BackendError::new(
                        ErrorCode::Cancelled,
                        "the browser did not come back in time",
                    ));
                }
            },
            _ = given_up => {
                return Err(BackendError::new(ErrorCode::Cancelled, "another sign-on started"));
            }
            // Given up: whoever comes back from the browser signs in nowhere.
            how = async { closing.wait_for(|how| *how != Closing::Open).await.map(|how| *how) } => {
                return Err(how.ok().and_then(Closing::error).unwrap_or_else(shut_down));
            }
        };
        let logged_in = self
            .login_token(LoginTokenParams {
                server: params.server,
                token,
                device_name: params.device_name,
            })
            .await;
        // The browser hears how it went only now, so it never says "signed
        // in" for a token the homeserver refused.
        arrival.finish(logged_in.is_ok()).await;
        logged_in
    }

    #[cfg(target_family = "wasm")]
    pub(super) async fn login_sso(self: &Arc<Self>, _params: LoginSsoParams) -> Result<LoggedIn> {
        Err(BackendError::unsupported(
            "in a browser, single sign-on goes through auth.ssoUrl",
        ))
    }

    async fn login(
        self: &Arc<Self>,
        server: &str,
        info: LoginInfo,
        device_name: Option<String>,
    ) -> Result<(LoggedIn, Option<Arc<Active>>)> {
        // Whatever else is under way on the slot ends first: its restore,
        // which may leave it logged in, another login, a logout.
        let _turn = noted_if_slow("the account's lifecycle", self.lifecycle.lock()).await;
        self.ready_for_login().await?;
        let discovered = self.discovered(server)?;
        discovered.check_can_sync()?;

        let mut request = LoginRequest::new(info);
        request.initial_device_display_name =
            Some(device_name.unwrap_or_else(|| self.host.device_name()));
        // No refresh token is asked for, so the homeserver hands out an
        // access token that does not run out and the session never needs
        // renewing. A renewal can end a session for good: Matrix
        // Authentication Service spends a refresh token on its first use and
        // refuses it ever after, so one renewal whose answer is lost (a
        // gateway that gives up during an outage, a connection cut, the app
        // stopped while waiting) leaves the device with nothing the
        // homeserver takes. Sessions signed in before still renew.
        let asking = Asking::new(&discovered.probe);
        let response = self
            .unless_closing(&asking, async {
                let sent = discovered
                    .probe
                    .send(request)
                    .with_request_config(with_secret());
                asking
                    .answered(sent.into_future())
                    .await
                    .context("logging in")
            })
            .await?;

        let session = MatrixSession {
            meta: SessionMeta {
                user_id: response.user_id,
                device_id: response.device_id,
            },
            tokens: SessionTokens {
                access_token: response.access_token,
                refresh_token: response.refresh_token,
            },
        };
        let homeserver = discovered.info.base_url.clone();
        self.start_session(&homeserver, StoredAuth::Matrix(session), None)
            .await
    }

    /// Whether a login can start on the slot, which it holds the lifecycle
    /// of: not while the account is going, nor over a session it has. A
    /// teardown that stopped part way is finished first.
    pub(super) async fn ready_for_login(&self) -> Result<()> {
        if let Some(error) = self.closing.borrow().error() {
            return Err(error);
        }
        if matches!(*self.phase.borrow(), Phase::Active(_)) {
            return Err(signed_in_already());
        }
        match noted_if_slow("ending an earlier session", self.sign_out()).await {
            Ok(None) => {}
            Ok(Some(_)) => {
                self.blank_summary();
                self.phase.send_replace(Phase::NoSession);
            }
            Err(error) => {
                self.teardown_failed(&error);
                return Err(error);
            }
        }
        match &*self.phase.borrow() {
            Phase::Active(_) => return Err(signed_in_already()),
            Phase::Failed(_) => {
                return Err(BackendError::bad_request(
                    "this account's stored session could not be used; remove the account first",
                ));
            }
            Phase::Starting | Phase::NoSession => {}
        }
        // What earlier logins left goes before this one claims the slot,
        // and a slot that keeps some is not logged in on.
        let stored = self
            .host
            .load(&self.session_key())
            .await
            .context("reading the stored session")?
            .map(|json| serde_json::from_str::<StoredSession>(&json))
            .transpose()
            .context("reading the stored session")?;
        if stored.is_some() {
            // A login never replaces a session of the slot, which only a
            // cleanup may end.
            return Err(BackendError::bad_request(
                "this account still has a stored session; remove the account first",
            ));
        }
        if let Err(error) = noted_if_slow(
            "deleting what earlier logins left",
            self.clear_leftovers(None),
        )
        .await
        {
            self.teardown_failed(&error);
            return Err(error);
        }
        Ok(())
    }

    /// Takes a session the homeserver has just handed out (a login or a
    /// registration) and starts on it, unless this device has the account
    /// already: then the session is ended and the login switches to that
    /// account (`switched`), or is refused while it cannot be switched to.
    /// A session that cannot start is ended on the homeserver, so that it
    /// does not stay behind as a device nobody uses. The caller holds the
    /// slot's lifecycle.
    ///
    /// With `keys`, the account's keys come from the device that signed this
    /// one in, and a session that does not get them does not start: the
    /// device is verified from its first moment, or not signed in.
    async fn start_session(
        self: &Arc<Self>,
        homeserver: &str,
        session: StoredAuth,
        mut keys: Option<KeysToCome<'_>>,
    ) -> Result<(LoggedIn, Option<Arc<Active>>)> {
        let logged_in = LoggedIn {
            account: session.meta().user_id.to_string(),
            device_id: session.meta().device_id.to_string(),
            switched: false,
            session_left: false,
            recovery: None,
        };
        // Removed while the homeserver made it: the session is ended, and
        // nothing of it starts or is listed.
        let removed = Some(*self.closing.borrow()).filter(|how| *how == Closing::Removed);
        if let Some(error) = removed.and_then(Closing::error) {
            if let Some(keys) = keys {
                keys.pending.abandon().await;
            }
            return Err(self.refuse_session(homeserver, session, error).await.0);
        }
        // The sign-in: its ID names the claim, the stores and the session
        // record, so that nothing done for it below can touch what another
        // sign-in of the slot made or makes.
        let sign_in = random_id();
        let stores = Stores::name_for(&sign_in);
        // The session is stored before anything else, marked as not started:
        // whatever stops this login part way, the next start finds it and
        // ends it on the homeserver, never just forgets it.
        let mut staged = StoredSession {
            homeserver: homeserver.to_owned(),
            auth: session.clone(),
            stores: Some(stores.clone()),
            sign_in: Some(sign_in.clone()),
            staged: true,
            secrets: None,
            recovered_search: None,
        };
        let saved = match serde_json::to_string(&staged) {
            Ok(json) => self
                .host
                .save(&self.session_key(), &json)
                .await
                .context("storing the session"),
            Err(error) => Err(BackendError::internal(format!(
                "storing the session: {error}"
            ))),
        };
        if let Err(error) = saved {
            if let Some(keys) = keys {
                keys.pending.abandon().await;
            }
            return Err(self.refuse_session(homeserver, session, error).await.0);
        }
        match self
            .claims
            .claim(&self.slot, &logged_in.account, &sign_in)
            .await
        {
            Ok(Claim::Made) => {}
            Ok(Claim::RecoveryStaged(recovery)) => {
                if let Some(keys) = keys {
                    // Kept with the session until the user's word moves both
                    // to the account.
                    let kept = async {
                        staged.secrets = Some(keys.receive().await?);
                        let json = serde_json::to_string(&staged).context("storing the session")?;
                        self.host
                            .save(&self.session_key(), &json)
                            .await
                            .context("storing the session")
                    };
                    if let Err(error) = kept.await {
                        return Err(self
                            .give_up_claimed(homeserver, session, &sign_in, error)
                            .await);
                    }
                }
                return Ok((
                    LoggedIn {
                        recovery: Some(recovery),
                        ..logged_in
                    },
                    None,
                ));
            }
            Ok(Claim::Existing { device_id }) => {
                // The device has the account: this slot stays a blank
                // login, and the session made for it is not kept.
                if let Some(keys) = keys {
                    keys.pending.abandon().await;
                }
                let abandoned = self.abandon_session(homeserver, session).await;
                self.unstage(abandoned).await;
                return Ok((
                    LoggedIn {
                        device_id: device_id.unwrap_or_default(),
                        switched: true,
                        session_left: abandoned != Abandoned::Ended,
                        ..logged_in
                    },
                    None,
                ));
            }
            Err(error) => {
                // A claim the registry made but did not answer in time is
                // given up as well.
                if let Some(keys) = keys {
                    keys.pending.abandon().await;
                }
                return Err(self
                    .give_up_claimed(homeserver, session, &sign_in, error)
                    .await);
            }
        }
        let secrets = match keys.take() {
            None => None,
            Some(keys) => match keys.receive().await {
                Ok(secrets) => Some(secrets),
                Err(error) => {
                    return Err(self
                        .give_up_claimed(homeserver, session, &sign_in, error)
                        .await);
                }
            },
        };
        let started = async {
            let client = self
                .build_client(homeserver, Stores::Login(&stores))
                .await?;
            let changes = self.prepare_client(&client, &sign_in);
            client
                .restore_session(AuthSession::from(session))
                .await
                .context("starting the session")?;
            if let Some(secrets) = &secrets {
                take_keys_in(&client, secrets).await?;
            }
            self.save_session(&client, &sign_in, Some(&stores), true)
                .await?;
            self.activate(client, changes, sign_in.clone(), Some(stores.clone()), true)
                .await
        }
        .await;
        let mut error = match started {
            Ok(active) => return Ok((logged_in, Some(active))),
            Err(error) => error,
        };
        {
            if *self.closing.borrow() == Closing::ShutDown {
                // Shut down as the login ended: the next run ends the
                // session if it was not stored as started, and restores it
                // if it was.
                return Err(error);
            }
            // The session is ended and what the login stored goes, as a
            // cleanup of its own: one that stops part way is finished before
            // the slot is used again, and keeps it from being offered to a
            // login until then.
            let cleanup = Cleanup {
                op: CleanupOp::FailedLogin,
                sign_in: Some(sign_in.clone()),
                stores: Some(stores.clone()),
                ends: Ends::Freed,
            };
            let ended = match self.record_cleanup(cleanup).await {
                Ok(cleanup) => self.finish(&cleanup, None).await,
                Err(record_error) => {
                    // Not recorded: nothing is erased. The session goes back
                    // to its record as a login not started, which the next
                    // start ends and cleans up (`pending_cleanup`); until
                    // then the slot shows the cleanup unfinished, and
                    // removing it finishes it.
                    tracing::warn!(%record_error, "could not record the failed login's cleanup");
                    self.restage(&sign_in, &stores).await;
                    Err(record_error)
                }
            };
            match ended {
                Ok(true) => {}
                Ok(false) => error.message.push_str(&format!(" {SESSION_LEFT}")),
                Err(cleanup_error) => {
                    tracing::warn!(%cleanup_error, "could not clear what a failed login stored");
                    self.teardown_failed(&cleanup_error);
                    error.message.push_str(&format!(" {LOCAL_LEFT}"));
                }
            }
            Err(error)
        }
    }

    /// Ends a session that claimed the slot, and gives the claim up, before
    /// anything was made on the login's stores.
    async fn give_up_claimed(
        &self,
        homeserver: &str,
        session: StoredAuth,
        sign_in: &str,
        error: BackendError,
    ) -> BackendError {
        if let Err(error) = self.claims.release(&self.slot, Some(sign_in)).await {
            tracing::warn!(%error, "could not give the account's user up");
        }
        let (error, abandoned) = self.refuse_session(homeserver, session, error).await;
        self.unstage(abandoned).await;
        error
    }

    /// Starts on the session a QR code brought (`auth.loginQr`), as a login
    /// does on its own. `why` says what went wrong with the other device, if
    /// it was that.
    pub(super) async fn start_qr_session(
        self: &Arc<Self>,
        session: QrCodeSession,
        device_name: Option<String>,
        why: &mut Option<QRCodeLoginError>,
    ) -> Result<LoggedIn> {
        let QrCodeSession {
            session,
            homeserver,
            secrets,
        } = session;
        let _turn = self.lifecycle.lock().await;
        let session = StoredAuth::OAuth(session);
        if let Err(error) = self.ready_for_login().await {
            // Another login signed in here meanwhile.
            secrets.abandon().await;
            return Err(self
                .refuse_session(homeserver.as_str(), session, error)
                .await
                .0);
        }
        let keys = KeysToCome {
            pending: secrets,
            why,
        };
        let (logged_in, active) = self
            .start_session(homeserver.as_str(), session, Some(keys))
            .await?;
        // The OAuth 2.0 server names the device after the app; the user knows
        // it by the name every other sign-in gives it.
        if let Some(active) = active
            && let Some(device_id) = active.client.device_id().map(ToOwned::to_owned)
        {
            let name = device_name.unwrap_or_else(|| self.host.device_name());
            let client = active.client.clone();
            let changed = active.devices_changed.clone();
            active.keep(spawn(async move {
                match client.rename_device(&device_id, &name).await {
                    Ok(_) => {
                        let _ = changed.send(());
                    }
                    Err(error) => tracing::warn!(%error, "could not name the new device"),
                }
            }));
        }
        Ok(logged_in)
    }

    /// Writes the session record of the failed login `sign_in` back as not
    /// started, so that the next start ends it: what is left when its
    /// cleanup could not be recorded. Only over its own record.
    async fn restage(&self, sign_in: &str, stores: &str) {
        let writer = session_writer(self.host.as_ref(), &self.slot)
            .lock_owned()
            .await;
        let key = self.session_key();
        let restaged = async {
            let mut stored = self
                .host
                .load(&key)
                .await
                .context("reading the stored session")?
                .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
                .filter(|s| s.sign_in.as_deref() == Some(sign_in))
                .ok_or_else(|| BackendError::internal("the session is not this login's"))?;
            stored.staged = true;
            stored.secrets = None;
            stored.stores = Some(stores.to_owned());
            let json = serde_json::to_string(&stored).context("storing the session")?;
            self.host
                .save(&key, &json)
                .await
                .context("storing the session")
        }
        .await;
        drop(writer);
        if let Err(error) = restaged {
            tracing::error!(%error, "could not mark a failed login's session as not started");
        }
    }

    /// Deletes the session record of a login that did not claim the slot,
    /// once its session is ended or recorded to end; a session neither
    /// ended nor recorded keeps it, for the next start to end.
    async fn unstage(&self, abandoned: Abandoned) {
        if abandoned == Abandoned::Lost {
            tracing::error!("a session to end could not be recorded; its record stays");
            return;
        }
        if let Err(error) = self.host.remove(&self.session_key()).await {
            // A start finds it marked as not started, and ends it again.
            tracing::warn!(%error, "could not delete an unused session");
        }
    }

    /// Ends a session on the homeserver that this device will not use, and
    /// says how that went. One it did not end is recorded and tried again
    /// each time the backend starts (see `AppBackend::load`).
    async fn abandon_session(&self, homeserver: &str, session: StoredAuth) -> Abandoned {
        // Recorded before the homeserver is asked, and forgotten once it
        // took the end: whatever stops this part way (the app closing, a
        // newer version taking over), the device is signed out later.
        let stored = StoredSession {
            homeserver: homeserver.to_owned(),
            auth: session.clone(),
            stores: None,
            sign_in: None,
            staged: false,
            secrets: None,
            recovered_search: None,
        };
        let recorded = keep_unended(self.host.as_ref(), &self.slot, stored.clone())
            .await
            .inspect_err(|error| tracing::error!(%error, "could not record a session to end"))
            .is_ok();
        let (ended, latest) = end_session(self.host.as_ref(), &self.slot, &stored).await;
        if let Err(error) = ended {
            tracing::warn!(%error, "could not end a session this device does not use");
            // The tokens the attempt refreshed, the only ones that still
            // work, were recorded before they were used.
            return if recorded {
                Abandoned::Recorded
            } else {
                Abandoned::Lost
            };
        }
        let stored = latest.unwrap_or(stored);
        if let Err(error) = forget_unended(self.host.as_ref(), &self.slot, &stored).await {
            // Tried again later, and taken as ended then.
            tracing::warn!(%error, "could not record that the session ended");
        }
        Abandoned::Ended
    }

    /// Ends a session a login made but cannot use, and says so in the
    /// login's error when the homeserver did not take that.
    async fn refuse_session(
        &self,
        homeserver: &str,
        session: StoredAuth,
        mut error: BackendError,
    ) -> (BackendError, Abandoned) {
        let abandoned = self.abandon_session(homeserver, session).await;
        if abandoned != Abandoned::Ended {
            error.message.push_str(&format!(" {SESSION_LEFT}"));
        }
        (error, abandoned)
    }

    /// Hands the host's media route the current access token.
    pub(super) async fn publish_media_session(&self, sign_in: &str, client: &Client) {
        publish_media_session(self.host.as_ref(), &self.slot, sign_in, client).await;
    }

    /// Stores the session of `client`, the sign-in `sign_in` running on its
    /// `stores`: over its own record only (`first` for the one a login
    /// stored before it started), so that a token refreshed late never
    /// brings back a session that was signed out, nor replaces another
    /// sign-in's.
    async fn save_session(
        &self,
        client: &Client,
        sign_in: &str,
        stores: Option<&str>,
        first: bool,
    ) -> Result<()> {
        self.store_session(client, sign_in, stores, first, false)
            .await
    }

    /// `save_session`, and with `publish` the media route handed the token
    /// once the session is stored: as the slot's one session writer
    /// (`session_writer`), to the end even when the caller stops waiting.
    async fn store_session(
        &self,
        client: &Client,
        sign_in: &str,
        stores: Option<&str>,
        first: bool,
        publish: bool,
    ) -> Result<()> {
        let (host, slot, key) = (self.host.clone(), self.slot.clone(), self.session_key());
        let (client, sign_in) = (client.clone(), sign_in.to_owned());
        let stores = stores.map(str::to_owned);
        let writer = session_writer(host.as_ref(), &slot).lock_owned().await;
        spawn(async move {
            let _writer = writer;
            let current = host
                .load(&key)
                .await
                .context("storing the session")?
                .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok());
            let own = current.as_ref().is_some_and(|c| {
                c.sign_in.as_deref() == Some(sign_in.as_str()) && c.staged == first
            });
            if !own {
                return Err(BackendError::new(
                    ErrorCode::Cancelled,
                    "the session was signed out",
                ));
            }
            let auth = StoredAuth::of(&client)
                .ok_or_else(|| BackendError::internal("no session to store"))?;
            let stored = StoredSession {
                homeserver: client.homeserver().to_string(),
                auth,
                stores,
                sign_in: Some(sign_in.clone()),
                staged: false,
                secrets: current
                    .as_ref()
                    .filter(|_| !first)
                    .and_then(|stored| stored.secrets.clone()),
                recovered_search: current.and_then(|stored| stored.recovered_search),
            };
            let json = serde_json::to_string(&stored).context("storing the session")?;
            host.save(&key, &json)
                .await
                .context("storing the session")?;
            if publish {
                publish_media_session(host.as_ref(), &slot, &sign_in, &client).await;
            }
            Ok(())
        })
        .await
        .unwrap_or_else(|_| Err(BackendError::internal("storing the session stopped")))
    }

    /// Readies a client that is to run the account's session `sign_in`,
    /// before the session is restored on it: from then on a refreshed pair
    /// of tokens is stored before anything uses it (`store_refreshed`), the
    /// refreshes of the restore itself included, and no change of the
    /// session is missed. Returns the changes, for `activate`.
    fn prepare_client(
        &self,
        client: &Client,
        sign_in: &str,
    ) -> tokio::sync::broadcast::Receiver<SessionChange> {
        let changes = client.subscribe_to_session_changes();
        if client.set_refresh_gate(self.refresh_gate.clone()).is_err() {
            tracing::warn!("the client's renewals already have a shutdown gate");
        }
        let (host, slot, sign_in) = (self.host.clone(), self.slot.clone(), sign_in.to_owned());
        let store = move |tokens: matrix_sdk::SessionTokens| {
            let (host, slot, sign_in) = (host.clone(), slot.clone(), sign_in.clone());
            let stored: matrix_sdk::BoxFuture<
                'static,
                std::result::Result<(), matrix_sdk::authentication::SessionCallbackError>,
            > = Box::pin(async move {
                store_refreshed(host, slot, sign_in, tokens)
                    .await
                    .map_err(|error| error.message.into())
            });
            stored
        };
        if client.set_refreshed_tokens_store(Box::new(store)).is_err() {
            tracing::warn!("the client stores its refreshed tokens elsewhere already");
        }
        changes
    }

    /// Starts syncing and everything else a logged-in account does, with
    /// `client`, readied by `prepare_client` before its session was
    /// restored (`changes` are its session's changes), on the login's
    /// `stores`; `fresh` for a login.
    async fn activate(
        self: &Arc<Self>,
        client: Client,
        mut changes: tokio::sync::broadcast::Receiver<SessionChange>,
        sign_in: String,
        stores: Option<String>,
        fresh: bool,
    ) -> Result<Arc<Active>> {
        // Before anything opens a room's queue, which would start sending
        // what is stale.
        let queued = super::send_queue::prepare(&client).await;
        // The session was over when the app last ran: it is asked about
        // first, in the background once a push comes.
        let over = Over::load(self.host.as_ref(), &self.slot, &sign_in).await;
        client.http_client().set_session_over(over.is_some());
        let user_id = client
            .user_id()
            .ok_or_else(|| BackendError::internal("client has no session"))?
            .to_owned();
        // The sync carries presence, which Tuwunel applies: it says nothing
        // until the account's own presence is read (`presence::own_task`).
        let _ = client
            .set_presence(
                matrix_sdk::ruma::presence::PresenceState::Offline,
                None,
                false,
            )
            .await;
        // A device that never searched the account's data for emoji usage
        // starts the room list's sync afresh, whose first answer holds all
        // of it, instead of asking for it with a sync of its own (`emoji`).
        let snapshot = super::emoji::needs_snapshot(&client).await;
        let sync = SyncService::builder(client.clone())
            .with_offline_mode()
            .with_share_pos(!snapshot)
            .build()
            .await
            .context("setting up sync")?;
        let sync = Arc::new(sync);
        let room_list = sync
            .room_list_service()
            .all_rooms()
            .await
            .context("setting up the room list")?;

        // The events of each sync that notify by the rules are handed to
        // the UIs that listen (`notifications::announce_task`).
        let notifications = notifications::feed();

        let devices_changed = tokio::sync::broadcast::channel(8).0;
        let verifications = verification::Verifications::new(devices_changed.clone());
        verifications.listen(&client);

        let recovery = self
            .host
            .load(&self.session_key())
            .await
            .context("reading the search index binding")?
            .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
            .filter(|stored| stored.sign_in.as_deref() == Some(&sign_in))
            .and_then(|stored| stored.recovered_search);
        let search_stores = recovery
            .as_ref()
            .map_or(stores.as_deref(), |binding| binding.stores.as_deref());
        let stored_blocked = super::blocked_mentions::load_stored(&client).await;
        let blocked_mentions = Arc::new(super::blocked_mentions::BlockedMentionsStore::new(
            stored_blocked.users.clone(),
        ));
        let book = Arc::new(super::ledger::Book::default());
        let settings =
            super::settings::Settings::load(self.host.clone(), &self.slot, user_id.as_str(), fresh)
                .await;
        let (ended_asks, mut pushes_ask) = tokio::sync::mpsc::unbounded_channel();
        let network_news = Arc::new(tokio::sync::Notify::new());
        let active = Arc::new(Active {
            client: client.clone(),
            sync: sync.clone(),
            room_list,
            user_id: user_id.clone(),
            sign_in: sign_in.clone(),
            stores: stores.clone(),
            restored: !fresh,
            timelines: Timelines::default(),
            notifications,
            devices_changed,
            device_descriptions: Default::default(),
            devices_with_keys: Default::default(),
            session_trust: Default::default(),
            state_sent: tokio::sync::broadcast::channel(16).0,
            account_data_written: tokio::sync::broadcast::channel(16).0,
            state_cache: Default::default(),
            states_moved: Default::default(),
            verifications,
            qr: Default::default(),
            unread_rules: watch::channel(Arc::new(
                unread::Rules::with_settings(
                    self.load_unread_rules().await,
                    &settings.current(),
                    Arc::new(stored_blocked.users),
                    Arc::new(
                        notifications::account_mutes(&client)
                            .await
                            .unwrap_or_default(),
                    ),
                )
                // A fresh sign-in knows the list once its first sync is in.
                .with_blocked_known(stored_blocked.any),
            ))
            .0,
            rules_lock: std::sync::Mutex::new(0),
            blocked_mentions,
            members_told: book.matcher.members_told.clone(),
            book,
            resetting: Default::default(),
            reset_unfinished: eyeball::SharedObservable::new(false),
            reset: eyeball::SharedObservable::new(None),
            identity_replaced: eyeball::SharedObservable::new(false),
            identity_damaged: eyeball::SharedObservable::new(false),
            identity_missing: eyeball::SharedObservable::new(false),
            dropped: eyeball::SharedObservable::new(Vec::new()),
            kept: Default::default(),
            pins: Default::default(),
            arranged: Default::default(),
            served_own_keys: Default::default(),
            served_own_keys_answers: eyeball::SharedObservable::new(0),
            key_looks: eyeball::SharedObservable::new(0),
            own_keys_tickets: Default::default(),
            known_provider: Default::default(),
            staged_reset_key: Default::default(),
            reset_changed: Default::default(),
            resets_done: Default::default(),
            membership_actions: Default::default(),
            membership_checks: Default::default(),
            witnessed: Default::default(),
            membership_writes: Default::default(),
            ended: eyeball::SharedObservable::new(over.is_some()),
            ended_asks: EndedAsks {
                pushes: ended_asks,
                network: network_news.clone(),
            },
            unreachable: eyeball::SharedObservable::new(None),
            reach: eyeball::SharedObservable::new(super::stall::Reach::Well),
            queue_gate: Default::default(),
            held_history: Default::default(),
            encryption_writes: Default::default(),
            restoring: Default::default(),
            presence: Default::default(),
            calls: Default::default(),
            kept_threads: Default::default(),
            thread_listings: Default::default(),
            typing_now: super::typers::TypingNow::listen(&client, user_id.clone(), &sync),
            memberships: Arc::new(super::membership::Memberships::new(
                super::membership::Record::new(
                    self.host.clone(),
                    user_id.as_str(),
                    client.device_id().map(|d| d.as_str()).unwrap_or_default(),
                ),
            )),
            rings: Default::default(),
            search: super::search::SearchIndex::open_with_previous(
                &self.host,
                &self
                    .host
                    .store_location(&self.slot, Stores::named(search_stores)),
                super::search::owner_of(&client),
                fresh && recovery.is_none(),
                Some(client.clone()),
                recovery.map(|binding| binding.previous_owner),
            ),
            emoji: Default::default(),
            settings,
            recency: Default::default(),
            people: Default::default(),
            own_typing: Default::default(),
            elsewhere: Arc::new(super::elsewhere::Elsewhere::new(
                self.host.clone(),
                &self.slot,
            )),
            #[cfg(not(target_family = "wasm"))]
            pusher: Default::default(),
            told: Default::default(),
            pushes: super::pushed::Pushes::new(self.host.clone(), self.slot.clone()),
            joins: Default::default(),
            profile_asks: Default::default(),
            preparing: Default::default(),
            keeping_ready: Default::default(),
            preparations: Arc::new(tokio::sync::RwLock::new(true)),
            background_now: self.background.subscribe(),
            briefly: Arc::new(super::brief::Briefly::new(*self.background.borrow())),
            in_view: Default::default(),
            first_screen: super::first_screen::FirstScreen::new(self.host.as_ref()),
            foreground: Default::default(),
            media_waiting: tokio::sync::watch::channel(Default::default()).0,
            #[cfg(not(target_family = "wasm"))]
            prefetch: self.host.prefetch(),
            #[cfg(not(target_family = "wasm"))]
            left_out: tokio::sync::broadcast::channel(64).0,
            #[cfg(test)]
            deletion_look_done: watch::channel(false).0,
            opening: Default::default(),
            member_fetches: Default::default(),
            early_callers: Default::default(),
            tasks: Default::default(),
        });

        // An account shut down while it got here is not started. Nothing
        // has run yet, and the client goes with `active`.
        if self.closing() {
            return Err(shut_down());
        }

        for (txn_id, content) in queued.events {
            active.emoji.queued(&txn_id, content.clone());
            active.timelines.remember(&txn_id, content);
        }
        for (txn_id, redacts) in queued.redactions {
            active.emoji.queued_redaction(&txn_id, &redacts);
        }
        for lost in queued.dropped {
            super::send_queue::tell_dropped(&active, lost);
        }
        for (room_id, target, request, content) in queued.edits {
            let known = match (&target, client.get_room(&room_id)) {
                (super::timeline::EditTarget::Event(event_id), Some(room)) => {
                    super::timeline::edits_known_here(&room, event_id).await
                }
                _ => std::collections::HashSet::new(),
            };
            active.timelines.queue_edit(target, request, content, known);
        }
        for (txn_id, ..) in queued.held_by.values().flatten() {
            active.timelines.queued_edit_failed(txn_id.as_str(), true);
        }
        active.queue_gate.waits.hold_only(queued.held_by);
        for (room_id, order) in queued.order {
            active.queue_gate.waits.arrange(&room_id, order);
        }
        // Before sync starts, so that no journal it brings is missed.
        let emoji = super::emoji::listen(&active, snapshot).await;
        let settings = super::settings::listen(&client, &active.settings);

        self.update_summary(|s| {
            s.user_id = Some(user_id.to_string());
            s.device_id = client.device_id().map(|d| d.to_string());
            s.homeserver = Some(client.homeserver().to_string());
            s.attention = over.as_ref().map(Over::attention);
            s.why_ended = over.as_ref().map(|over| over.why.told());
        });

        active.show_stored_profile(self).await;
        self.publish_media_session(&sign_in, &client).await;
        // The rooms show what they showed when the account last ran, as
        // their records come in, with what the user did then that the
        // homeserver has not taken: nothing waits for them, and a room counted
        // first keeps its count. Records are kept only where no other
        // backend can write them meanwhile.
        active.follow_arranged();
        if self.host.fences_store_writers() {
            active.take_up_kept().await;
            active.book.keep_records(&client);
            let book = active.book.clone();
            let (restoring, rules) = (client.clone(), active.rules());
            active.keep(spawn(async move {
                book.restore(&restoring, &rules).await;
            }));
        }
        // Rooms are counted from the first sync on, and what comes after it
        // is announced.
        active.keep(spawn(super::ledger::book_task(
            active.clone(),
            client.subscribe_to_all_room_updates_shared(),
        )));
        active.keep(spawn(super::members_told::members_told_task(
            active.clone(),
            client.subscribe_to_all_room_updates_shared(),
        )));
        active.elsewhere.follow(&client).await;
        active.follow_blocked_mentions();
        active.follow_mutes();
        let (live, handle) = notifications::live_updates(
            &client,
            active.sync.room_list_service().state(),
            active.joins.newest.clone(),
            active.told.clone(),
            active.elsewhere.clone(),
            active.background_now.clone(),
        );
        active.keep(spawn(notifications::announce_task(
            active.clone(),
            live,
            handle,
        )));
        active.keep(spawn(super::rings::rings_task(
            Arc::downgrade(&active),
            active.rings.clone(),
        )));
        super::search::start(&active, client.subscribe_to_all_room_updates_shared());
        active.keep(spawn(super::recency::recency_task(
            active.clone(),
            client.subscribe_to_all_room_updates_shared(),
        )));
        // Before the sync, which may bring the keys it waits for.
        active.keep(spawn(super::pushed::unread_task(active.clone())));
        active.keep(spawn(super::pushed::posted_task(active.clone())));
        active.keep(spawn(super::pushed::withdrawn_task(active.clone())));
        active.keep(spawn(super::pushed::read_by_sync_task(
            active.clone(),
            client.subscribe_to_all_room_updates(),
        )));
        active.keep(spawn(super::pushed::posted_deletions_task(active.clone())));
        #[cfg(not(target_family = "wasm"))]
        if let Some(service) = active.prefetch.clone() {
            active.keep(spawn(super::prefetch_gaps::gaps_task(
                active.clone(),
                service,
                client.subscribe_to_all_room_updates_shared(),
            )));
        }
        let mut background = self.background.subscribe();
        if !*background.borrow_and_update() && over.is_none() {
            active.sync.start().await;
        }
        active.keep(spawn(super::brief::follow(active.clone(), background)));
        #[cfg(not(target_family = "wasm"))]
        active.keep(spawn(super::pushers::pusher_task(
            active.clone(),
            self.host.clone(),
            self.slot.clone(),
            self.push.subscribe(),
        )));
        // Calls an earlier run left behind (the app was quit, the last tab
        // closed, the network was down) are left now.
        active.keep(spawn(active.clone().leave_recorded()));

        // Refreshed tokens must outlive this run (they are stored before the
        // client takes them up, `prepare_client`). A session the homeserver
        // refuses is shown as ended, and keeps everything on the device: it
        // comes back by itself once the homeserver takes it again, or the
        // user logs in again.
        let this = self.clone();
        let session_client = client.clone();
        let sync = active.sync.clone();
        let ended = active.ended.clone();
        let search = active.search.clone();
        let background = self.background.subscribe();
        let mut in_view = active.in_view.subscribe();
        active.keep(spawn(async move {
            // A pair the homeserver refused already when the app started is
            // asked about again later than a newly refused one.
            let mut may_recheck = this
                .host
                .load(&refused_refresh_key(&this.slot))
                .await
                .ok()
                .flatten()
                .as_deref()
                != Some(sign_in.as_str());
            // The media route gets the token the client holds, which was
            // stored before the client took it up (`prepare_client`). The
            // session is not written here: a write that went by a snapshot
            // of the client taken before a later refresh would put a pair
            // the homeserver no longer takes over the stored one.
            let store = async || {
                // Never the token of a session signed out meanwhile.
                let current = this
                    .host
                    .load(&this.session_key())
                    .await
                    .ok()
                    .flatten()
                    .and_then(|json| serde_json::from_str::<StoredSession>(&json).ok())
                    .is_some_and(|stored| stored.sign_in.as_deref() == Some(sign_in.as_str()));
                if current {
                    this.publish_media_session(&sign_in, &session_client).await;
                }
            };
            // The session comes back as soon as the homeserver takes its
            // tokens again.
            let recover = async || {
                let recovered = matches!(
                    this.summary.get().attention,
                    Some(Attention::SoftLogout | Attention::LoggedOut)
                );
                if recovered {
                    session_client.http_client().set_session_over(false);
                    if let Err(error) = this.host.remove(&over_key(&this.slot)).await {
                        tracing::warn!(%error, "could not clear that the session is over");
                    }
                    ended.set(false);
                    this.update_summary(|summary| {
                        summary.attention = None;
                        summary.why_ended = None;
                    });
                    if !*background.borrow() {
                        sync.start().await;
                    }
                }
            };
            // While the session is shown as ended: when it is asked about
            // again.
            let mut over = over;
            let mut recheck = over
                .is_some()
                .then(|| EndedRecheck::after(std::time::Duration::ZERO));
            // Only an earlier run was told so.
            let mut told_before = over.is_some();
            let mut front = this.background.subscribe();
            loop {
                let due = async {
                    match recheck.as_mut().filter(|_| ended.get()) {
                        Some(recheck) => recheck.due(&mut front, &mut in_view, &network_news).await,
                        None => std::future::pending().await,
                    }
                };
                let woken = tokio::select! {
                    change = changes.recv() => Woken::Change(change),
                    Some(push) = pushes_ask.recv() => Woken::Ask(Some(push)),
                    () = due => Woken::Ask(None),
                };
                let change = match woken {
                    Woken::Change(change) => change,
                    Woken::Ask(push) => {
                        if this.closing() {
                            break;
                        }
                        let recently = over.as_ref().is_some_and(Over::asked_recently);
                        if push.is_none() || ended.get() && !recently {
                            if let Some(over) = &mut over {
                                over.asked = Some(now_ms());
                                over.keep(this.host.as_ref(), &this.slot).await;
                            }
                            let look = if told_before {
                                token_known(&session_client).await
                            } else {
                                session_taken_again(&session_client).await
                            };
                            if matches!(look, Look::Valid) {
                                told_before = false;
                                recover().await;
                            }
                            recheck = recheck.map(|recheck| recheck.next(&look));
                        }
                        // The push is told by this: the session is back, or
                        // is over as before.
                        drop(push);
                        continue;
                    }
                };
                match change {
                    Ok(SessionChange::TokensRefreshed) => {
                        may_recheck = true;
                        recheck = None;
                        store().await;
                        recover().await;
                    }
                    // Told again while it is shown as ended (each request
                    // the SDK still had under way, and each recheck that
                    // the homeserver refuses, says so): noted once.
                    Ok(SessionChange::UnknownToken(_)) if ended.get() && !told_before => {}
                    Ok(SessionChange::UnknownToken(data)) => {
                        // Nothing of the account asks by itself from now on.
                        session_client.http_client().set_session_over(true);
                        let refresh = session_client.published_refresh_rejection();
                        let why = Why {
                            at: now_ms(),
                            what: WhyWhat::TokenRefused,
                            soft_logout: Some(data.soft_logout),
                            refresh_status: refresh.and_then(|r| r.status),
                            refresh_unknown_token: refresh.map(|r| r.unknown_token),
                            error: None,
                        };
                        let asked = over.take().and_then(|over| over.asked);
                        let now = over.insert(Over {
                            sign_in: sign_in.clone(),
                            why,
                            asked: asked.filter(|_| told_before),
                        });
                        told_before = false;
                        this.update_summary(|s| {
                            s.attention = Some(now.attention());
                            s.why_ended = Some(why.told());
                        });
                        let definitive = refresh.is_some_and(|one| one.unknown_token);
                        let answer = refresh.and_then(|one| one.answer);
                        let first = FirstRefusal {
                            why,
                            errcode: "M_UNKNOWN_TOKEN",
                            refresh_reply_status: answer.and_then(|one| one.status),
                            refresh_reply_errcode: answer.and_then(|one| one.errcode).map(|code| {
                                match code {
                                    matrix_sdk::RefreshErrcode::UnknownToken => "M_UNKNOWN_TOKEN",
                                    matrix_sdk::RefreshErrcode::Forbidden => "M_FORBIDDEN",
                                    matrix_sdk::RefreshErrcode::InvalidGrant => "invalid_grant",
                                }
                            }),
                            renewal_in_flight: this.refresh_gate.in_flight(),
                            worker_handoff: this.host.kind() == dirac_protocol::HostKind::Web
                                && *this.closing.borrow() == Closing::ShutDown,
                        };
                        // Off the way of stopping the session: storage may
                        // be slow.
                        let (host, slot, sign_in) =
                            (this.host.clone(), this.slot.clone(), sign_in.clone());
                        let tokens = definitive
                            .then(|| session_client.session_tokens())
                            .flatten();
                        spawn(async move {
                            note_first_refusal(host.as_ref(), &slot, first).await;
                            if let Some(tokens) = tokens {
                                remember_refused_refresh(host.as_ref(), &slot, &sign_in, tokens)
                                    .await;
                            }
                            note_why(host.as_ref(), &slot, why).await;
                        });
                        // Also one that ran out (a soft logout): the SDK tells
                        // of it only where there is nothing to renew it with,
                        // or the renewal was refused.
                        super::stop_sync(&sync).await;
                        // What was queued stays: nothing of the account goes
                        // before the user asks for it, and it goes with the
                        // account's stores when they do.
                        this.stop_uploads();
                        // The SDK may leave its sync in an error state for
                        // this: the session shows it as stopped.
                        ended.set(true);
                        // Nothing read before is shown on: the search index's
                        // stamp moves on with it.
                        search.narrowed();
                        // A homeserver or its auth service that is failing
                        // can refuse a session it takes again afterward: the
                        // session is asked about again and again, soon at
                        // first, then less often, and when somebody or the
                        // network comes back. A pair refused already when the
                        // app started is asked about later.
                        recheck = Some(EndedRecheck::after(if !definitive || may_recheck {
                            ENDED_RECHECK_FIRST
                        } else {
                            ENDED_RECHECK_LATER
                        }));
                        may_recheck = false;
                        // Last, as storage may be slow.
                        if let Some(over) = &over {
                            over.keep(this.host.as_ref(), &this.slot).await;
                        }
                    }
                    // The channel holds a single change, and several requests
                    // that fail together each announce theirs. The latest is
                    // still to come; one that was skipped may have been new
                    // tokens.
                    Err(RecvError::Lagged(_)) => store().await,
                    Err(RecvError::Closed) => break,
                }
            }
        }));
        active.keep(spawn(keep_syncing(
            self.clone(),
            active.sync.clone(),
            active.ended.clone(),
        )));
        active.keep(spawn(super::stall::watch(
            active.clone(),
            self.host.clone(),
            self.slot.clone(),
        )));
        active.keep(spawn(super::refused::watch(active.clone())));
        #[cfg(not(target_family = "wasm"))]
        active.keep(spawn(super::back::watch(
            active.clone(),
            self.host.clone(),
            self.connected.clone(),
        )));
        active.keep(spawn(super::session::summary_task(
            self.clone(),
            active.clone(),
        )));
        active.keep(spawn(super::reconcile::reconcile_task(active.clone())));
        active.keep(spawn(super::first_screen::keep_task(
            self.clone(),
            active.clone(),
            self.host
                .store_location(&self.slot, Stores::named(active.stores.as_deref())),
        )));
        active.keep(spawn(super::reconcile::doubt_task(active.clone())));
        active.keep(spawn(retired_expiry_task(
            self.host.clone(),
            self.slot.clone(),
            active.sign_in.clone(),
        )));
        active.keep(spawn(super::reconcile::own_membership_task(active.clone())));
        active.keep(spawn(super::warm::warm_task(active.clone())));
        #[cfg(target_family = "wasm")]
        active.keep(spawn({
            let client = active.client.clone();
            async move {
                // Tried again at the next start.
                if let Err(error) = super::cache::sweep_sent_files(&client).await {
                    tracing::warn!(%error, "could not remove the copies of sent files");
                }
            }
        }));
        #[cfg(not(target_family = "wasm"))]
        if let Some(service) = active.prefetch.clone() {
            service.note_slot(&self.slot, active.user_id.as_str());
            active.keep(spawn(super::prefetch::prefetch_task(
                active.clone(),
                service,
            )));
        }
        // Subscribed to here, before the queue can send anything.
        let sends = client.send_queue().subscribe();
        active.keep(spawn(super::emoji::run(active.clone(), sends, emoji)));
        active.keep(spawn(super::settings::run(active.clone(), settings)));
        active.keep(spawn(super::send_queue::keep_going(active.clone())));
        active.keep(spawn(super::send_queue::follow_sync(active.clone())));
        active.keep(spawn(super::send_queue::release(active.clone())));
        active.keep(spawn(super::unsent::look_for_reactions(active.clone())));
        active.keep(spawn(super::replaced::release_held(active.clone())));
        active.keep(spawn(super::held_history::share_held_history(
            active.clone(),
        )));
        active.keep(spawn(super::send_queue::finish_encryption_writes(
            active.clone(),
        )));
        active.keep(spawn(super::send_queue::propagate_requirements(
            active.clone(),
        )));
        active.keep(spawn(super::room::states_task(active.clone())));
        active.keep(spawn(super::presence::check_task(active.clone())));
        active.keep(spawn(super::presence::activity_task(active.clone())));
        active.keep(spawn(super::presence::own_task(
            active.clone(),
            self.host.idle_after(),
        )));
        // A change of recovery key that the last run left half done.
        let settling = active.clone();
        active.keep(spawn(async move {
            settling.client.http_client().until_session_valid().await;
            settling.settle_recovery_key_change().await
        }));
        // An identity reset that the last run stopped before its recovery.
        let settling = active.clone();
        active.keep(spawn(async move { settling.settle_identity_reset().await }));
        active.keep(spawn(super::crypto::reset_progress_task(active.clone())));
        active.keep(spawn(super::crypto::identity_damage_task(active.clone())));
        active.keep(spawn(super::devices::own_keys_task(active.clone())));
        active.keep(spawn(super::backup::auto_restore_task(active.clone())));
        active.keep(spawn(super::backup::upload_watch_task(active.clone())));
        active.keep(spawn(super::backup::backup_status_task(active.clone())));
        active.keep(spawn(super::carry::carry_task(
            active.clone(),
            self.host.clone(),
            self.slot.clone(),
        )));
        active.verifications.attach(&active);
        // A deletion recorded before this start: its record
        // goes once the session is seen working long enough after.
        let host = self.host.clone();
        let slot = self.slot.clone();
        let claims = self.claims.clone();
        let settled = active.clone();
        active.keep(spawn(async move {
            super::deactivate::settle_deletion(host, slot, claims, settled.clone()).await;
            #[cfg(test)]
            settled.deletion_look_done.send_replace(true);
        }));

        // Published under the lock shutdown takes to say it is closing, so
        // that either it sees this account active and stops it, or this
        // sees it closing and stops itself.
        let mut closed = false;
        self.closing.send_if_modified(|closing| {
            if *closing == Closing::Open {
                self.phase.send_replace(Phase::Active(active.clone()));
                // Observers of the registry can subscribe as soon as the
                // account is Ready, including the native notification host,
                // and a view that opens on it is never told it is not
                // logged in.
                self.update_summary(|summary| {
                    summary.account = user_id.to_string();
                    summary.sign_in = Some(active.sign_in.clone());
                    summary.phase = AccountPhase::Ready;
                });
            } else {
                closed = true;
            }
            false
        });
        if closed {
            super::stop_sync(&active.sync).await;
            active.stop_tasks_and_writes().await;
            active.search.close().await;
            return Err(shut_down());
        }
        Ok(active)
    }

    /// Stops the account, ends its session on the homeserver and deletes
    /// what this device stored for it. The slot is a blank login again: its
    /// MXID is free for another login, and a login on it starts on new
    /// stores, not on the ones of a device that no longer exists. A cleanup
    /// that stopped part way is finished by this.
    pub(super) async fn logout(&self, bound: &super::Bound) -> Result<Removed> {
        let _turn = self.lifecycle.lock().await;
        if let Some(error) = self.closing.borrow().error() {
            return Err(error);
        }
        // Asked for one session: never the end of one that started since.
        if !self.still_bound(bound) {
            return Err(BackendError::new(
                ErrorCode::Cancelled,
                "the session this sign-out was for is over",
            ));
        }
        // Never while a deletion of the account is under way, or not known:
        // that sign-out is the user's, after being told
        // (`accounts.remove` with `deletionAcknowledged`). Held until the
        // sign-out is recorded, so that no deletion begins meanwhile.
        let Ok(_deleting) = self.deleting.try_lock() else {
            return Err(BackendError::new(
                ErrorCode::DeletionUnresolved,
                "a deletion of this account is under way",
            ));
        };
        if !matches!(
            super::stored_deletion(self.host.as_ref(), &self.slot).await,
            Ok(None)
        ) {
            return Err(BackendError::new(
                ErrorCode::DeletionUnresolved,
                "whether its homeserver deleted the account is not known",
            ));
        }
        match self.sign_out().await {
            Ok(None) => Ok(Removed {
                session_ended: true,
                never_reached: false,
            }),
            Ok(Some(session_ended)) => {
                self.blank_summary();
                Ok(Removed {
                    session_ended,
                    never_reached: false,
                })
            }
            Err(error) => {
                self.teardown_failed(&error);
                Err(error)
            }
        }
    }

    fn blank_summary(&self) {
        let slot = self.slot.clone();
        self.update_summary(|s| {
            *s = AccountSummary {
                account: crate::app::pending_key(&slot),
                slot,
                sign_in: None,
                phase: AccountPhase::Pending,
                user_id: None,
                device_id: None,
                homeserver: None,
                display_name: None,
                avatar_url: None,
                label: None,
                order: 0,
                sync: Default::default(),
                unread: Default::default(),
                attention: None,
                why_ended: None,
                replaced_sign_ins: None,
                cleaning: None,
                deletion: None,
            };
        });
    }

    /// Shows a cleanup that stopped part way. The account is signed out
    /// by then, or was never signed in; the next logout or removal, or the
    /// next start, finishes the job.
    fn teardown_failed(&self, error: &BackendError) {
        if matches!(*self.phase.borrow(), Phase::Active(_)) {
            // Not begun: the cleanup could not be recorded, nothing changed,
            // and the account runs on as it was.
            tracing::error!(slot = %self.slot, %error, "could not begin signing the account out");
            return;
        }
        tracing::error!(slot = %self.slot, %error, "could not finish signing the account out");
        self.update_summary(|s| {
            s.phase = AccountPhase::Failed;
            s.attention = Some(Attention::TeardownUnfinished);
            // Stopped: the registry, which knows what the cleanup is, shows
            // it as unfinished.
            s.cleaning = Some(Cleaning {
                removing: false,
                running: false,
                deleted: false,
            });
        });
        self.phase.send_replace(Phase::NoSession);
    }

    /// Signs the session the account runs out, if it runs one, and erases
    /// what is stored for it; or finishes a cleanup recorded for the slot.
    /// The slot is a blank login after it. Says whether the homeserver took
    /// the end of the session; None when there was nothing to clean up.
    /// The caller holds the slot's lifecycle.
    async fn sign_out(&self) -> Result<Option<bool>> {
        let phase = self.phase.borrow().clone();
        if let Phase::Active(active) = phase {
            // Recorded before anything is undone: from here on the session
            // is never used again, whatever stops this part way. Should it
            // not be recorded, nothing changed and the account runs on.
            let cleanup = self
                .record_cleanup(Cleanup {
                    op: CleanupOp::SignOut,
                    sign_in: Some(active.sign_in.clone()),
                    stores: active.stores.clone(),
                    ends: Ends::Freed,
                })
                .await?;
            let live = self.stop_session(active, true).await;
            return self.finish(&cleanup, live).await.map(Some);
        }
        match self.pending_cleanup().await? {
            Some(cleanup) => self.finish(&cleanup, None).await.map(Some),
            None => Ok(None),
        }
    }

    /// Ends the session the account runs on the homeserver and stops
    /// everything of it, once its cleanup is recorded. Says whether the
    /// homeserver took the end of the session; None when it did not and
    /// the session could not be recorded to end later either, so that the
    /// cleanup ends it from its stored record. Without `end` (an account
    /// the homeserver deleted, whose sessions it ended), nothing is asked of
    /// the homeserver and nothing of the session is kept to end later.
    async fn stop_session(&self, active: Arc<Active>, end: bool) -> Option<bool> {
        // Admission closes first, before anything waits on the homeserver:
        // streams end once they see the phase change, commands still under
        // way stop (an identity reset waiting on the user, say) and their
        // questions are withdrawn, and those that come after find no
        // session. What is done below goes through `active` itself.
        self.phase.send_replace(Phase::NoSession);
        self.stop_commands();
        let lookups_drained = active
            .client
            .encryption()
            .backups()
            .stop_automatic_downloads();
        // The session is recorded to end before anything is undone, and
        // forgotten once the homeserver took its end: whatever stops this
        // part way, the device is signed out on the homeserver later, never
        // just forgotten here.
        let stored = StoredAuth::of(&active.client).map(|auth| StoredSession {
            homeserver: active.client.homeserver().to_string(),
            auth,
            stores: None,
            sign_in: Some(active.sign_in.clone()),
            staged: false,
            secrets: None,
            recovered_search: None,
        });
        let recorded = match &stored {
            Some(stored) if end => keep_unended(self.host.as_ref(), &self.slot, stored.clone())
                .await
                .inspect_err(|error| tracing::error!(%error, "could not record a session to end"))
                .is_ok(),
            _ => false,
        };
        lookups_drained.await;
        // The call is left while the session still works: after the
        // logout, the others would see this device in it for hours on a
        // homeserver without delayed leaves. A deleted account left its
        // calls with its rooms.
        if end {
            // The settings changed last are written while it works, too.
            futures_util::join!(
                active.end_calls(super::LEAVE_PATIENCE),
                active.settings.flush()
            );
        }
        super::stop_sync(&active.sync).await;
        // Pushes for a device that is gone would only wake this one.
        #[cfg(not(target_family = "wasm"))]
        super::pushers::sign_out(&active, self.host.as_ref(), &self.slot).await;
        // No preparation runs on into the sign-out: those running are
        // waited for, and none starts after.
        active.close_preparations().await;
        // Before the stores go: nothing queued goes out after this.
        super::send_queue::purge(&active.client, &active.queue_gate).await;
        // Files going up straight away, past the queue, are stopped too.
        self.stop_uploads();
        // Within the same patience as any other end of a session: past it,
        // the sign-out goes on here, and the homeserver is told later.
        let ended = if !end {
            // Ended by the homeserver with the account.
            true
        } else {
            let logout = matrix_sdk::timeout::timeout(
                active.client.logout(),
                revoke_patience(active.client.homeserver().as_str()),
            );
            match logout.await.map(|done| done.context("logging out")) {
                Ok(Ok(())) => true,
                // Signed out elsewhere, or by the homeserver.
                Ok(Err(error)) if already_ended(&error) => true,
                Ok(Err(error)) => {
                    // The session is gone on this device whatever the
                    // homeserver says. Its record stays, to tell the homeserver
                    // later; until then it lists a device nobody uses.
                    tracing::warn!(%error, "the homeserver did not confirm the logout");
                    false
                }
                Err(_) => {
                    tracing::warn!("the homeserver did not answer the logout in time");
                    false
                }
            }
        };
        let mut recorded = recorded;
        if !ended
            && let Some(stored) = &stored
            && let Some(latest) = StoredAuth::of(&active.client)
            && *latest.tokens() != stored_tokens(stored)
        {
            // Refreshed since they were recorded: only the latest tokens
            // still work, and they must be recorded before the session that
            // holds them goes.
            recorded = keep_refreshed(self.host.as_ref(), &self.slot, stored, latest)
                .await
                .is_ok();
        }
        // A membership this device could not leave in time is now a later
        // sign-in's to clear, if the homeserver still holds it: recorded
        // before the session is forgotten, which is otherwise tried again
        // later and records it then.
        let marked = ended
            && match active.memberships.record.mark_ended().await {
                Ok(()) => true,
                Err(error) => {
                    tracing::warn!(%error, "could not record that this device's calls ended");
                    false
                }
            };
        if marked
            && recorded
            && let Some(stored) = &stored
            && let Err(error) = forget_unended(self.host.as_ref(), &self.slot, stored).await
        {
            // Tried again later, and taken as ended then.
            tracing::warn!(%error, "could not record that the session ended");
        }
        active.stop_tasks_and_writes().await;
        // Closed before its file goes with the stores.
        active.search.close().await;
        let client = active.client.clone();
        drop(active);
        // The stores are deleted next. Stopped tasks, streams and commands
        // let go of the client a moment later, and requests under way hold
        // it until they are answered: whatever still holds it may write to
        // the stores, so the deletion waits until nothing does, for a
        // while. A deletion that still fails is finished by the next try
        // or start, from the recorded cleanup.
        if !super::cache::alone(&client).await {
            tracing::warn!("deleting the stores of a client still in use");
        }
        drop(client);
        (ended || recorded).then_some(ended)
    }

    /// Erases what a recorded `cleanup` names and, for one that frees the
    /// slot, finishes it in the registry: a removal is finished by whoever
    /// removes the slot. `live` says how ending the running session went,
    /// when this account just did; otherwise the stored session is ended
    /// here. Says whether the homeserver took the end of the session.
    async fn finish(&self, cleanup: &Cleanup, live: Option<bool>) -> Result<bool> {
        let ended = erase(self.host.as_ref(), &self.slot, cleanup, live.is_none()).await?;
        if cleanup.ends == Ends::Freed {
            self.claims.finish_cleanup(&self.slot, cleanup).await?;
        }
        Ok(ended && live.unwrap_or(true))
    }

    /// Clears the account's cache (`account.clearCache`; see `cache`): stops
    /// the account and waits until nothing but the clear holds its client,
    /// stores the session as it then stands and marks the clear as under way,
    /// then drops what the stores keep that the homeserver gives again, checks
    /// it went, and starts the account on them to sync from nothing. Answers
    /// once the account runs again.
    ///
    /// Before the mark, a step that fails leaves everything as it was, and
    /// the account running. After it, a clear that fails leaves the account
    /// failed with `Attention::ClearUnfinished`, its session, keys and queue
    /// kept: asking again, or the next start, finishes it.
    pub(super) async fn clear_cache(self: &Arc<Self>) -> Result<()> {
        let _turn = self.lifecycle.lock().await;
        if let Some(error) = self.closing.borrow().error() {
            return Err(error);
        }
        let phase = self.phase.borrow().clone();
        match phase {
            Phase::Active(active) => self.clear_running(active).await,
            Phase::Failed(_) if self.clear_unfinished().await => {
                let stored = self.stored_session().await?;
                self.update_summary(|s| {
                    s.phase = AccountPhase::Restoring;
                    s.attention = None;
                    s.why_ended = None;
                });
                self.phase.send_replace(Phase::Starting);
                // A client of the attempt that failed may not be gone yet.
                let finished = self.start_cleared(stored, false).await;
                self.after_clear(finished)
            }
            _ => Err(BackendError::not_found("not logged in")),
        }
    }

    /// Whether a clear of the account's cache is to finish.
    async fn clear_unfinished(&self) -> bool {
        matches!(
            self.host
                .load(&super::cache::clearing_key(&self.slot))
                .await,
            Ok(Some(_))
        )
    }

    async fn stored_session(&self) -> Result<StoredSession> {
        let stored = self
            .host
            .load(&self.session_key())
            .await
            .context("reading the stored session")?
            .ok_or_else(|| BackendError::internal("no stored session"))?;
        serde_json::from_str::<StoredSession>(&stored)
            .map_err(|e| BackendError::internal(format!("reading the stored session: {e}")))
    }

    /// The sync of an account that goes on although its sync was asked to
    /// stop and did not in time: it still stops, later, and nothing else
    /// would start it again.
    fn sync_goes_on(self: &Arc<Self>, active: &Active) {
        use matrix_sdk_ui::sync_service::State;

        let (this, sync, ended) = (self.clone(), active.sync.clone(), active.ended.clone());
        active.keep(spawn(async move {
            let mut states = sync.state();
            while matches!(states.get(), State::Running | State::Offline) {
                if states.next().await.is_none() {
                    return;
                }
            }
            if !ended.get() && !*this.background.borrow() && !this.closing() {
                tracing::info!("the sync stopped late; starting it again");
                sync.start().await;
            }
        }));
    }

    async fn clear_running(self: &Arc<Self>, active: Arc<Active>) -> Result<()> {
        if active.ended.get() {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "the session has ended: sign in again",
            ));
        }
        let stored = self.stored_session().await?;
        // The same sign-in goes on, on the cleared stores.
        let sign_in = active.sign_in.clone();
        // Refused while nothing has stopped yet.
        if self.uploads.lock().unwrap().any() {
            return Err(BackendError::new(
                ErrorCode::Conflict,
                "a file is still uploading. Clear the cache when the upload finishes",
            ));
        }
        // What is dropped comes back from the homeserver only: none of it
        // goes while the homeserver cannot be reached.
        if let Err(error) = active
            .client
            .send(matrix_sdk::ruma::api::client::account::whoami::v3::Request::new())
            .with_request_config(
                RequestConfig::default()
                    .disable_retry()
                    .although_over()
                    .timeout(super::cache::reach_patience()),
            )
            .await
            && !matches!(error, matrix_sdk::HttpError::Api(_))
        {
            tracing::warn!(%error, "not clearing the cache: the homeserver cannot be reached");
            return Err(BackendError::new(
                ErrorCode::Network,
                "the homeserver cannot be reached: nothing was cleared",
            ));
        }

        // Stopping. Shown as starting again from here on: streams end, and
        // commands that come wait for the account to run again.
        self.update_summary(|s| s.phase = AccountPhase::Restoring);
        active.end_calls(super::LEAVE_PATIENCE).await;
        let stopped = super::stop_sync(&active.sync).await;
        #[cfg(test)]
        let stopped = stopped
            && super::cache::hooks::failing(&active.client, b"stop")
                .await
                .is_ok();
        if !stopped {
            // It may still be writing where it stands: nothing is cleared
            // under it.
            self.sync_goes_on(&active);
            self.update_summary(|s| s.phase = AccountPhase::Ready);
            return Err(BackendError::new(
                ErrorCode::Timeout,
                "the sync did not stop in time: nothing was cleared",
            ));
        }
        // What is queued stays for the next client; nothing more goes out
        // with this one.
        active.client.send_queue().set_enabled(false).await;
        self.phase.send_replace(Phase::Starting);
        // Commands under way on this client finish, their writes with them;
        // those that wait on someone are stopped after a while.
        self.finish_commands(super::cache::COMMANDS_PATIENCE).await;
        active.stop_tasks_and_writes().await;
        active.search.close().await;
        let client = active.client.clone();
        drop(active);

        // Once nothing but the clear holds the client, no request refreshes
        // the session's tokens, and nothing writes to the stores.
        let mut marked = false;
        let mut client = client;
        let outcome = loop {
            if !super::cache::alone(&client).await {
                break Err((client, "the account was busy: nothing was cleared"));
            }
            let Some(auth) = StoredAuth::of(&client) else {
                break Err((client, "the account has no session to keep"));
            };
            let kept = StoredSession {
                homeserver: stored.homeserver.clone(),
                auth,
                stores: stored.stores.clone(),
                sign_in: Some(sign_in.clone()),
                staged: false,
                secrets: stored.secrets.clone(),
                recovered_search: stored.recovered_search.clone(),
            };
            let Ok(json) = serde_json::to_string(&kept) else {
                break Err((client, "could not store the session: nothing was cleared"));
            };
            if self.host.save(&self.session_key(), &json).await.is_err() {
                break Err((client, "could not store the session: nothing was cleared"));
            }
            // What a page would show first is of the rooms that go. Before the
            // mark: a clear past it is finished by a start, which a page may
            // come before.
            let location = self
                .host
                .store_location(&self.slot, Stores::named(stored.stores.as_deref()));
            if self.host.drop_first_screen(&location).await.is_err() {
                break Err((client, "could not start the clear: nothing was cleared"));
            }
            // The point of no return.
            if !marked {
                if self
                    .host
                    .save(&super::cache::clearing_key(&self.slot), "1")
                    .await
                    .is_err()
                {
                    break Err((
                        client,
                        "couldn’t start clearing the cache. Nothing was cleared",
                    ));
                }
                marked = true;
            }
            let weak = client.downgrade();
            drop(client);
            match weak.get() {
                // Something took it up again meanwhile: once alone again, its
                // session is stored again.
                Some(again) => client = again,
                None => break Ok(kept),
            }
        };
        let kept = match outcome {
            Ok(kept) => kept,
            Err((client, why)) => {
                tracing::warn!(why, "not clearing the cache");
                client.http_client().resume_requests();
                let mut still_marked = false;
                if marked
                    && let Err(error) = self
                        .host
                        .remove(&super::cache::clearing_key(&self.slot))
                        .await
                {
                    // The next start clears it, from the stores as they are.
                    tracing::warn!(%error, "could not take back the start of the clear");
                    still_marked = true;
                }
                // Nothing was dropped: the account goes on, on the same client.
                // The same client, readied when it was first restored.
                let changes = client.subscribe_to_session_changes();
                return match self
                    .activate(
                        client,
                        changes,
                        sign_in.clone(),
                        stored.stores.clone(),
                        false,
                    )
                    .await
                {
                    Ok(_) => Err(BackendError::new(ErrorCode::Conflict, why)),
                    Err(error) => {
                        self.start_failed(&error, still_marked);
                        Err(error)
                    }
                };
            }
        };
        let finished = self
            .start_cleared(kept, self.host.opens_stores_alone())
            .await;
        self.after_clear(finished)
    }

    /// Shows how a clear past its point of no return went.
    fn after_clear(&self, finished: Result<()>) -> Result<()> {
        match finished {
            Ok(()) => Ok(()),
            Err(error) if self.closing() => {
                // Shut down meanwhile: the next start finishes the clear.
                tracing::info!(%error, "the clear of the cache stopped for the shutdown");
                self.phase.send_replace(Phase::NoSession);
                Err(shut_down())
            }
            Err(error) => {
                self.start_failed(&error, true);
                Err(error)
            }
        }
    }

    /// Shows an account that could not start again: with a clear of its
    /// cache to finish, as such; otherwise as a start that failed here.
    /// Never as a session that ended: only the homeserver says that, and
    /// nothing that stopped this start was its word.
    fn start_failed(&self, error: &BackendError, clearing: bool) {
        tracing::error!(slot = %self.slot, %error, "could not start the account again");
        let why = Why {
            at: now_ms(),
            what: WhyWhat::StartFailed,
            soft_logout: None,
            refresh_status: None,
            refresh_unknown_token: None,
            error: Some(error.code),
        };
        {
            let (host, slot) = (self.host.clone(), self.slot.clone());
            spawn(async move { note_why(host.as_ref(), &slot, why).await });
        }
        self.update_summary(|s| {
            s.phase = AccountPhase::Failed;
            s.why_ended = Some(why.told());
            s.attention = Some(if clearing {
                Attention::ClearUnfinished
            } else {
                Attention::StartFailed
            });
        });
        self.phase
            .send_replace(Phase::Failed(error.message.clone()));
    }

    /// The rest of a clear past its point of no return, on stores that
    /// nothing else uses: opens them with a new client, drops what goes,
    /// restores `stored` on it, drops where the sync stood, checks, starts
    /// the account on it, and takes the mark back. Run again on stores it
    /// went through already, it finds nothing more to drop.
    async fn start_cleared(self: &Arc<Self>, stored: StoredSession, exclusive: bool) -> Result<()> {
        let location = self.host.store_location(&self.slot, stored.stores());
        let client = self
            .client_on(&stored.homeserver, &location, exclusive)
            .await?;
        let dropped = super::cache::drop_rooms(&client).await?;
        let sign_in = stored
            .sign_in
            .clone()
            .ok_or_else(|| BackendError::internal("the stored session has no sign-in"))?;
        let changes = self.prepare_client(&client, &sign_in);
        let over = Over::load(self.host.as_ref(), &self.slot, &sign_in).await;
        client.http_client().set_session_over(over.is_some());
        client
            .restore_session(AuthSession::from(stored.auth))
            .await
            .context("restoring the session")?;
        // Taking them in waits for the homeserver: while the session is over
        // they stay for the next start.
        if over.is_none() {
            self.take_kept_keys(&client, &sign_in, stored.secrets).await;
        }
        super::cache::drop_positions(&client).await?;
        super::cache::check(&client, &dropped.kept).await?;
        // What the pre-fetch keeps for the account goes with the media cache.
        #[cfg(not(target_family = "wasm"))]
        if let Some(service) = self.host.prefetch()
            && let Some(me) = client.user_id().map(ToString::to_string)
        {
            tokio::task::spawn_blocking(move || service.clear_account(&me))
                .await
                .map_err(|e| BackendError::internal(e.to_string()))?
                .map_err(|e| BackendError::internal(format!("clearing the pre-fetch: {e}")))?;
        }
        if let Some(me) = client.user_id() {
            self.host.media_cleared(me.as_str());
        }
        tracing::info!(
            rooms = dropped.rooms,
            kept = dropped.kept.len(),
            "cleared the account's cache"
        );
        self.activate(client, changes, sign_in, stored.stores, false)
            .await?;
        if let Err(error) = self
            .host
            .remove(&super::cache::clearing_key(&self.slot))
            .await
        {
            // The next start clears again what came since: no loss.
            tracing::warn!(%error, "could not record that the clear is done");
        }
        Ok(())
    }

    /// Ends the session and deletes everything the account stored, for its
    /// removal, which the remover recorded in the registry and finishes.
    /// Nothing starts the account after this, and a removal that stops part
    /// way is finished by the next.
    pub(super) async fn wipe(&self) -> Result<bool> {
        // The slot goes away after this. Shown as a blank login meanwhile,
        // it would be picked up by a login page that opens as the account
        // goes (the UI leaves for one as soon as nobody is signed in), and
        // that login would run on a slot about to vanish: the slot's user is
        // not given up, and no login starts on it.
        self.close(Closing::Removed);
        // One with a QR code hears of it at once. A session it has already
        // is ended before what the slot stored goes.
        if matrix_sdk::timeout::timeout(self.qr_signing_in.write(), QR_END_PATIENCE)
            .await
            .is_err()
        {
            tracing::warn!("a sign-in with a QR code did not end in time");
        }
        let _turn = self.lifecycle.lock().await;
        let wiped = async {
            let recorded = super::stored_cleanup(self.host.as_ref(), &self.slot)
                .await?
                .unwrap_or_else(Cleanup::removal);
            let cleanup = located(self.host.as_ref(), &self.slot, recorded.clone()).await?;
            let cleanup = if cleanup == recorded {
                cleanup
            } else {
                self.record_cleanup(cleanup).await?
            };
            let phase = self.phase.borrow().clone();
            let live = match phase {
                // An account its homeserver deleted is not logged out.
                Phase::Active(active) => {
                    self.stop_session(active, cleanup.op != CleanupOp::Deleted)
                        .await
                }
                _ => None,
            };
            self.discovered.lock().unwrap().clear();
            self.finish(&cleanup, live).await
        }
        .await;
        if let Err(error) = &wiped {
            self.teardown_failed(error);
        }
        wiped
    }
}

#[cfg(test)]
pub(super) mod tests {
    use std::sync::Mutex;

    use dirac_protocol::Down;
    use serde_json::json;

    use super::*;

    /// A login step past `SLOW_LOGIN_STEP` is noted and still waited for.
    #[tokio::test(start_paused = true)]
    async fn a_slow_login_step_is_waited_for_to_its_end() {
        let step = async {
            tokio::time::sleep(SLOW_LOGIN_STEP * 3).await;
            7
        };
        assert_eq!(noted_if_slow("a test", step).await, 7);
        assert_eq!(noted_if_slow("a test", async { 8 }).await, 8);
    }

    #[tokio::test]
    async fn a_note_of_why_an_account_stopped_holds_no_words_of_anyone_else() {
        let dir = std::env::temp_dir().join(format!("dirac-why-{}", random_id()));
        let host = crate::host::native::DirHost::new(&dir, "test");
        // As the build before wrote it: the homeserver's words and an
        // error's text, with a token in them, and entries of no known shape.
        let unsafe_notes = json!([
            { "at": 1, "slot": "abc123", "what": "the account could not start",
              "detail": "syt_secret_token rejected for @someone:example.org" },
            { "at": 2, "slot": "abc123", "what": "tokenRefused", "softLogout": false,
              "extra": "syt_secret_token" },
            { "at": 3, "slot": "../etc", "what": "startFailed", "error": "storage" },
            { "at": 4, "slot": "abc123", "what": "startFailed", "error": "storage" },
        ]);
        host.save(WHY_ENDED_KEY, &unsafe_notes.to_string())
            .await
            .unwrap();
        purge_unsafe_notes(&host).await;
        let kept = host.load(WHY_ENDED_KEY).await.unwrap().unwrap();
        assert!(!kept.contains("syt_"), "{kept}");
        assert!(!kept.contains("example.org"), "{kept}");
        assert!(!kept.contains("etc"), "{kept}");
        assert_eq!(safe_notes(Some(&kept)).len(), 1, "{kept}");

        // New notes: only fixed fields, at most the last twenty.
        for at in 0..25 {
            let why = Why {
                at,
                what: WhyWhat::TokenRefused,
                soft_logout: Some(false),
                refresh_status: Some(401),
                refresh_unknown_token: Some(true),
                error: None,
            };
            note_why(&host, "abc123", why).await;
        }
        let kept = host.load(WHY_ENDED_KEY).await.unwrap().unwrap();
        let notes = safe_notes(Some(&kept));
        assert_eq!(notes.len(), WHY_ENDED_KEPT);
        assert_eq!(notes.last().unwrap().why.at, 24);
        let _ = std::fs::remove_dir_all(&dir);
    }
    use crate::{
        AccountBackend, Connection,
        account::{Claim, Claims, fake},
        host::{Host, native::DirHost},
    };

    /// An account shown as unable to start tells why in its summary, with
    /// the fixed fields of the note it stores and nothing else.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_account_that_cannot_start_tells_what_it_noted() {
        let (host, dir) = native_host();
        host.save("session/slot", "not a session").await.unwrap();
        let claims = Arc::new(Recorded::default());
        *claims.1.lock().unwrap() = Some(host.clone());
        let account = AccountBackend::new(host.clone(), "slot", claims);
        drop(account.inner.lifecycle.lock().await);

        let shown = account.current_summary();
        assert_eq!(shown.phase, AccountPhase::Failed);
        assert_eq!(shown.attention, Some(Attention::StartFailed));
        let told = shown.why_ended.expect("the summary tells why");
        assert_eq!(told.what, WhyEndedWhat::StartFailed);
        assert_eq!(told.error, Some(ErrorCode::Internal));
        assert_eq!(told.soft_logout, None);
        assert!(!told.refresh_refused);
        assert_eq!(told.refresh_status, None);
        // Nothing of the session it could not read is kept or told.
        assert_eq!(
            host.load("session/slot").await.unwrap().as_deref(),
            Some("not a session")
        );

        // The note is stored off the way; it is the one told.
        let mut noted = None;
        for _ in 0..200 {
            let stored = host.load(WHY_ENDED_KEY).await.unwrap();
            noted = safe_notes(stored.as_deref()).pop();
            if noted.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        let noted = noted.expect("the note is stored");
        assert_eq!(noted.slot, "slot");
        assert_eq!(noted.why.told(), told);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_refused_token_is_told_with_its_refused_renewal() {
        let why = Why {
            at: 7,
            what: WhyWhat::TokenRefused,
            soft_logout: Some(false),
            refresh_status: Some(401),
            refresh_unknown_token: Some(true),
            error: None,
        };
        assert_eq!(
            why.told(),
            WhyEnded {
                at: 7,
                what: WhyEndedWhat::TokenRefused,
                soft_logout: Some(false),
                refresh_refused: true,
                refresh_status: Some(401),
                error: None,
            }
        );
        let plain = Why {
            refresh_status: None,
            refresh_unknown_token: None,
            ..why
        };
        assert!(!plain.told().refresh_refused);
    }

    /// The registry's side, recording what the account claimed, and keeping
    /// its cleanups where a start reads them when it has the host.
    #[derive(Default)]
    pub(in crate::account) struct Recorded(
        Mutex<Vec<String>>,
        Mutex<Option<Arc<dyn Host>>>,
        /// Refuses to record a cleanup, as a registry that cannot be stored.
        std::sync::atomic::AtomicBool,
        /// Refuses to record a deletion asked for, likewise.
        std::sync::atomic::AtomicBool,
    );

    impl Recorded {
        fn host(&self) -> Option<Arc<dyn Host>> {
            self.1.lock().unwrap().clone()
        }

        /// What the account asked of the registry, in order.
        pub(in crate::account) fn asked(&self) -> Vec<String> {
            self.0.lock().unwrap().clone()
        }

        /// Makes recording a cleanup fail, as a registry that cannot be
        /// stored, or work again.
        pub(in crate::account) fn refuse_cleanups(&self, refuse: bool) {
            self.2.store(refuse, std::sync::atomic::Ordering::SeqCst);
        }

        /// Makes recording a deletion asked for fail.
        pub(in crate::account) fn refuse_deletions(&self, refuse: bool) {
            self.3.store(refuse, std::sync::atomic::Ordering::SeqCst);
        }
    }

    #[matrix_sdk::async_trait]
    impl Claims for Recorded {
        async fn claim(&self, slot: &str, user_id: &str, _attempt: &str) -> Result<Claim> {
            self.0
                .lock()
                .unwrap()
                .push(format!("claim {slot} {user_id}"));
            Ok(Claim::Made)
        }

        async fn release(&self, slot: &str, _attempt: Option<&str>) -> Result<()> {
            self.0.lock().unwrap().push(format!("release {slot}"));
            Ok(())
        }

        async fn begin_cleanup(&self, slot: &str, cleanup: Cleanup) -> Result<Cleanup> {
            self.0
                .lock()
                .unwrap()
                .push(format!("cleanup {slot} {:?}", cleanup.op));
            if self.2.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(BackendError::internal("the registry cannot be stored"));
            }
            let Some(host) = self.host() else {
                return Ok(cleanup);
            };
            let recorded = super::super::stored_cleanup(host.as_ref(), slot)
                .await?
                .unwrap_or(cleanup);
            crate::app::store_cleanup(host.as_ref(), slot, Some(recorded.clone())).await?;
            Ok(recorded)
        }

        async fn deletion(&self, slot: &str, change: super::super::DeletionChange) -> Result<()> {
            if matches!(change, super::super::DeletionChange::Asked { .. })
                && self.3.load(std::sync::atomic::Ordering::SeqCst)
            {
                return Err(BackendError::internal("the registry cannot be stored"));
            }
            // The record a start or a look reads, where the host is known.
            if let Some(host) = self.host() {
                let stored = crate::app::stored_deletion(host.as_ref(), slot).await?;
                let changed = match (&change, stored) {
                    (super::super::DeletionChange::Waits { sign_in, at }, Some(mut deletion))
                        if deletion.sign_in == *sign_in =>
                    {
                        deletion.ended_at.get_or_insert(*at);
                        Some(Some(deletion))
                    }
                    (
                        super::super::DeletionChange::Settled { sign_in, ended_at },
                        Some(deletion),
                    ) if deletion.sign_in == *sign_in && deletion.ended_at == Some(*ended_at) => {
                        Some(None)
                    }
                    _ => None,
                };
                if let Some(deletion) = changed {
                    crate::app::store_deletion(host.as_ref(), slot, deletion).await?;
                }
            }
            let what = match change {
                super::super::DeletionChange::Asked { .. } => "asked",
                super::super::DeletionChange::NotKnown { .. } => "not known",
                super::super::DeletionChange::Waits { .. } => "waits",
                super::super::DeletionChange::Refused { .. } => "refused",
                super::super::DeletionChange::CameToNothing { .. } => "came to nothing",
                super::super::DeletionChange::Settled { .. } => "settled",
                super::super::DeletionChange::Confirmed { .. } => "confirmed",
            };
            self.0
                .lock()
                .unwrap()
                .push(format!("deletion {slot} {what}"));
            Ok(())
        }

        /// A finished cleanup that frees the slot gives its user up.
        async fn finish_cleanup(&self, slot: &str, cleanup: &Cleanup) -> Result<()> {
            self.0
                .lock()
                .unwrap()
                .push(format!("release {slot} cleaned"));
            if let Some(host) = self.host()
                && super::super::stored_cleanup(host.as_ref(), slot)
                    .await?
                    .is_some_and(|c| c.sign_in == cleanup.sign_in)
            {
                crate::app::store_cleanup(host.as_ref(), slot, None).await?;
            }
            Ok(())
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_limited_lookup_answers_at_once() {
        // Continuwuity limits asking how to log in, and says no time.
        let homeserver = fake::homeserver(|received| {
            if received.method == "GET" && received.path == "/_matrix/client/v3/login" {
                return (
                    429,
                    json!({ "errcode": "M_LIMIT_EXCEEDED", "error": "Rate limit exceeded." }),
                );
            }
            fake::basics(received)
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-limited-{}", crate::util::random_id()));
        let account = AccountBackend::new(
            Arc::new(DirHost::new(&dir, "Dirac test")),
            "slot",
            Arc::new(Recorded::default()),
        );
        let looked_up = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            account.inner.discover(DiscoverParams {
                server: homeserver,
                ..Default::default()
            }),
        )
        .await
        .expect("the lookup waited out the limit");
        let matrix = looked_up
            .expect_err("a limit is an error")
            .matrix
            .expect("the homeserver's error");
        assert_eq!(
            (matrix.status, matrix.errcode.as_str()),
            (429, "M_LIMIT_EXCEEDED")
        );
        assert_eq!(matrix.retry_after_ms, None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_registration_without_a_session_leaves_a_blank_login() {
        let homeserver = fake::homeserver(|received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/register") if received.body["auth"].is_null() => (
                        401,
                        json!({ "flows": [{ "stages": ["m.login.dummy"] }], "session": "s" }),
                    ),
                    // Made, but not logged in to (`inhibit_login`, or a
                    // homeserver that wants the email confirmed first).
                    ("POST", "/_matrix/client/v3/register") => {
                        (200, json!({ "user_id": "@new:example.org" }))
                    }
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-register-{}", crate::util::random_id()));
        let claims = Arc::new(Recorded::default());
        let account = AccountBackend::new(
            Arc::new(DirHost::new(&dir, "Dirac test")),
            "slot",
            claims.clone(),
        );
        account
            .inner
            .discover(DiscoverParams {
                server: homeserver.clone(),
                ..Default::default()
            })
            .await
            .expect("discovered");

        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        let asker = Asker::new(conn.clone(), 1);
        let registering = account.inner.register(
            RegisterParams {
                server: homeserver,
                username: "new".to_owned(),
                password: "a password".to_owned(),
                device_name: None,
            },
            &asker,
        );
        let answering = async {
            let Some(Down::Ask { id, .. }) = received.recv().await else {
                panic!("expected a question");
            };
            conn.answer(id, json!({ "stage": "m.login.dummy" }));
        };
        let (registered, ()) = tokio::join!(registering, answering);
        let registered = registered.expect("the account was made");
        assert_eq!(
            registered,
            Registered {
                account: "@new:example.org".to_owned(),
                signed_in: false,
                device_id: None,
                switched: false,
            }
        );
        // The slot is still a blank login, with nothing claimed or stored.
        assert!(matches!(*account.inner.phase.borrow(), Phase::NoSession));
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert!(
            !claims
                .0
                .lock()
                .unwrap()
                .iter()
                .any(|c| c.starts_with("claim")),
            "{:?}",
            claims.0.lock().unwrap()
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A homeserver that takes every password login, each as a new device,
    /// and counts the logins and logouts.
    struct Counting {
        url: String,
        logins: Arc<std::sync::atomic::AtomicUsize>,
        logouts: Arc<std::sync::atomic::AtomicUsize>,
        /// What a logout is answered with.
        logout_status: Arc<std::sync::atomic::AtomicU16>,
        /// While set, a logout that arrives is held, unanswered.
        logouts_held: Arc<std::sync::atomic::AtomicBool>,
        /// The logouts answered.
        logouts_answered: Arc<std::sync::atomic::AtomicUsize>,
        /// What the homeserver did, in order: `login`, `logout answered`.
        events: Arc<std::sync::Mutex<Vec<&'static str>>>,
    }

    /// How long a step of these tests may take at most. Only a test that
    /// fails runs it out: it bounds the steps, the tests assert an order.
    const WAIT: std::time::Duration = std::time::Duration::from_secs(60);

    /// The patience the tests gave their homeservers, by address.
    static PATIENCE: std::sync::LazyLock<
        std::sync::Mutex<std::collections::HashMap<String, std::time::Duration>>,
    > = std::sync::LazyLock::new(Default::default);

    /// How long the app waits for `homeserver` to end a session, if a test
    /// said so.
    pub(super) fn patience_with(homeserver: &str) -> Option<std::time::Duration> {
        PATIENCE
            .lock()
            .unwrap()
            .get(homeserver.trim_end_matches('/'))
            .copied()
    }

    fn give_patience(homeserver: &str, patience: std::time::Duration) {
        PATIENCE
            .lock()
            .unwrap()
            .insert(homeserver.trim_end_matches('/').to_owned(), patience);
    }

    /// Lets the held logouts go when it goes, also when a test fails part
    /// way, so that the test's runtime is not left with a thread that never
    /// ends.
    struct HeldLogouts(Arc<std::sync::atomic::AtomicBool>);

    impl Drop for HeldLogouts {
        fn drop(&mut self) {
            self.0.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }

    impl Counting {
        /// Holds every logout that arrives, unanswered, until the guard goes.
        fn hold_logouts(&self) -> HeldLogouts {
            self.logouts_held
                .store(true, std::sync::atomic::Ordering::SeqCst);
            HeldLogouts(self.logouts_held.clone())
        }

        /// Waits until a logout has arrived.
        async fn logout_arrived(&self) {
            tokio::time::timeout(WAIT, async {
                while self.logouts.load(std::sync::atomic::Ordering::SeqCst) == 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("the logout reaches the homeserver");
        }

        fn events(&self) -> Vec<&'static str> {
            self.events.lock().unwrap().clone()
        }
    }

    /// A homeserver that counts logins and logouts and answers each at
    /// once, unless its logouts are held. The app waits for it to end a
    /// session as long as `WAIT`: it answers well within that.
    async fn counting_homeserver() -> Counting {
        use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
        let logins = Arc::new(AtomicUsize::new(0));
        let logouts = Arc::new(AtomicUsize::new(0));
        let logout_status = Arc::new(AtomicU16::new(200));
        let logouts_held = Arc::new(AtomicBool::new(false));
        let logouts_answered = Arc::new(AtomicUsize::new(0));
        let events = Arc::new(std::sync::Mutex::new(Vec::new()));
        let (counted_logins, counted_logouts, status, held, answered, happened) = (
            logins.clone(),
            logouts.clone(),
            logout_status.clone(),
            logouts_held.clone(),
            logouts_answered.clone(),
            events.clone(),
        );
        let url = fake::homeserver(move |received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/login") => {
                        happened.lock().unwrap().push("login");
                        let n = counted_logins.fetch_add(1, Ordering::SeqCst);
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "access_token": format!("token{n}"),
                                "device_id": format!("DEVICE{n}"),
                            }),
                        )
                    }
                    ("POST", "/_matrix/client/v3/logout") => {
                        counted_logouts.fetch_add(1, Ordering::SeqCst);
                        // Runs on a thread of the test's own runtime, which
                        // may be the one driving its timers and sockets:
                        // the wait hands that work to another thread, or the
                        // test's own timeouts would never fire.
                        tokio::task::block_in_place(|| {
                            while held.load(Ordering::SeqCst) {
                                std::thread::sleep(std::time::Duration::from_millis(5));
                            }
                        });
                        happened.lock().unwrap().push("logout answered");
                        answered.fetch_add(1, Ordering::SeqCst);
                        match status.load(Ordering::SeqCst) {
                            200 => (200, json!({})),
                            other => (other, json!({ "errcode": "M_UNKNOWN", "error": "not now" })),
                        }
                    }
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        give_patience(&url, WAIT);
        Counting {
            url,
            logins,
            logouts,
            logout_status,
            logouts_held,
            logouts_answered,
            events,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn each_client_on_the_stores_holds_their_locks_under_its_own_name() {
        let homeserver = fake::homeserver(|received| {
            fake::basics(received)
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let (account, _claims, dir) = test_account(&homeserver).await;
        // Direct client creation bypasses the login's lifecycle lock.
        // Let startup remove leftover stores before opening these.
        let _turn = account.inner.lifecycle.lock().await;

        let holder = |client: &Client| match client.cross_process_lock_config() {
            CrossProcessLockConfig::MultiProcess { holder_name } => holder_name.clone(),
            CrossProcessLockConfig::SingleProcess => panic!("the stores are shared"),
        };
        let first = account
            .inner
            .build_client(&homeserver, Stores::Legacy)
            .await
            .unwrap();
        let second = account
            .inner
            .build_client(&homeserver, Stores::Legacy)
            .await
            .unwrap();

        assert_ne!(holder(&first), holder(&second));
        assert!(holder(&first).starts_with("dirac-"), "{}", holder(&first));
        drop((first, second));
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A backend whose host proves it alone opens the stores builds its
    /// clients as their only users, once per location: a second client on
    /// the same stores in one run is refused. Any other backend builds them
    /// as upstream does, with a lock of their own, as often as asked.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_a_backend_proven_alone_builds_clients_as_the_stores_only_users() {
        let homeserver = fake::homeserver(|received| {
            fake::basics(received)
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = DirHost::new(&dir, "Dirac test");
        host.take_root_lock(std::time::Duration::ZERO).unwrap();
        let (alone, _claims) = account_on(&homeserver, Arc::new(host)).await;
        let (shared, _claims) =
            account_on(&homeserver, Arc::new(DirHost::new(&dir, "Dirac test"))).await;
        // Both account fixtures start by deleting leftovers from this
        // directory. Finish both restores before creating clients directly.
        drop(alone.inner.lifecycle.lock().await);
        drop(shared.inner.lifecycle.lock().await);

        let client = alone
            .inner
            .build_client(&homeserver, Stores::Login("login-a"))
            .await
            .unwrap();
        assert!(matches!(
            client.cross_process_lock_config(),
            CrossProcessLockConfig::SingleProcess
        ));
        let again = alone
            .inner
            .build_client(&homeserver, Stores::Login("login-a"))
            .await;
        assert!(again.is_err(), "a second client on the same stores");
        // Stores of another login are a first.
        alone
            .inner
            .build_client(&homeserver, Stores::Login("login-b"))
            .await
            .unwrap();

        // The same directory without the lock: as upstream, every time.
        for _ in 0..2 {
            let client = shared
                .inner
                .build_client(&homeserver, Stores::Login("login-a"))
                .await
                .unwrap();
            assert!(matches!(
                client.cross_process_lock_config(),
                CrossProcessLockConfig::MultiProcess { .. }
            ));
        }
        drop((client, alone, shared));
        let _ = std::fs::remove_dir_all(dir);
    }

    async fn test_account(homeserver: &str) -> (AccountBackend, Arc<Recorded>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let (account, claims) =
            account_on(homeserver, Arc::new(DirHost::new(&dir, "Dirac test"))).await;
        (account, claims, dir)
    }

    async fn account_on(homeserver: &str, host: Arc<dyn Host>) -> (AccountBackend, Arc<Recorded>) {
        let claims = Arc::new(Recorded::default());
        *claims.1.lock().unwrap() = Some(host.clone());
        let account = AccountBackend::new(host, "slot", claims.clone());
        account
            .inner
            .discover(DiscoverParams {
                server: homeserver.to_owned(),
                ..Default::default()
            })
            .await
            .expect("discovered");
        (account, claims)
    }

    /// An account signed in on a fake homeserver that answers the login and
    /// passes every other request to `answer` (404 when it has none), with
    /// the homeserver's log of every request. For tests of what an account
    /// does once it is signed in.
    pub(in crate::account) async fn signed_in(
        answer: impl Fn(&fake::Received) -> Option<(u16, serde_json::Value)> + Send + Sync + 'static,
    ) -> (AccountBackend, Arc<Active>, std::path::PathBuf, fake::Log) {
        signed_in_asking(|_| None, answer).await
    }

    /// [`signed_in`], with `first` asked before anything else, the login
    /// included.
    pub(in crate::account) async fn signed_in_asking(
        first: impl Fn(&fake::Received) -> Option<(u16, serde_json::Value)> + Send + Sync + 'static,
        answer: impl Fn(&fake::Received) -> Option<(u16, serde_json::Value)> + Send + Sync + 'static,
    ) -> (AccountBackend, Arc<Active>, std::path::PathBuf, fake::Log) {
        let (account, active, dir, log, _) = signed_in_recorded(first, answer).await;
        (account, active, dir, log)
    }

    /// [`signed_in_asking`], with what the account asks of the registry.
    pub(in crate::account) async fn signed_in_recorded(
        first: impl Fn(&fake::Received) -> Option<(u16, serde_json::Value)> + Send + Sync + 'static,
        answer: impl Fn(&fake::Received) -> Option<(u16, serde_json::Value)> + Send + Sync + 'static,
    ) -> (
        AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        fake::Log,
        Arc<Recorded>,
    ) {
        let (url, log) = fake::homeserver_logged(move |received| {
            first(received)
                .or_else(|| fake::basics(received))
                .or_else(|| {
                    (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                        || {
                            (
                                200,
                                json!({
                                    "user_id": "@me:example.org",
                                    "access_token": "token",
                                    "device_id": "DEVICE",
                                }),
                            )
                        },
                    )
                })
                .or_else(|| answer(received))
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let (account, claims, dir) = test_account(&url).await;
        account
            .inner
            .login_password(password(&url))
            .await
            .expect("signed in");
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        (account, active, dir, log, claims)
    }

    /// Leaves the closed account of [`signed_in`] as a "Log in again" of the
    /// same user does (`install_takeover`), and returns where the stores of
    /// the login it replaced are.
    pub(in crate::account) async fn replace_login(host: &dyn Host) -> std::path::PathBuf {
        let json = host.load("session/slot").await.unwrap().expect("stored");
        let old: StoredSession = serde_json::from_str(&json).unwrap();
        let sign_in = random_id();
        let new = StoredSession {
            stores: Some(Stores::name_for(&sign_in)),
            sign_in: Some(sign_in),
            ..stored_session(&old.homeserver, "AGAIN")
        };
        let location = host.store_location("slot", old.stores());
        let replaced = Retired {
            stores: old.stores,
            ..retired("old", "@me:example.org", 0)
        };
        let logins = RetiredLogins {
            logins: vec![replaced],
        };
        save_retired_logins(host, "slot", &logins).await.unwrap();
        host.save("session/slot", &serde_json::to_string(&new).unwrap())
            .await
            .unwrap();
        location.into()
    }

    /// Has the logins [`replace_login`] replaced be replaced so long ago.
    pub(in crate::account) async fn replaced_days_ago(host: &dyn Host, days: u64) {
        let mut logins = recorded(host, "slot").await.expect("listed");
        for login in &mut logins.logins {
            login.retired_at = now_ms() - days * 24 * 60 * 60 * 1000;
        }
        save_retired_logins(host, "slot", &logins).await.unwrap();
    }

    /// As if the replaced logins' stores had first not been readable this
    /// many days ago.
    pub(in crate::account) async fn unread_for_days(host: &dyn Host, days: u64) {
        let mut logins = recorded(host, "slot").await.expect("listed");
        for login in &mut logins.logins {
            assert!(login.unread_since.is_some(), "tried");
            login.unread_since = Some(now_ms() - days * 24 * 60 * 60 * 1000);
        }
        save_retired_logins(host, "slot", &logins).await.unwrap();
    }

    /// As if the keys of the replaced logins had been carried.
    pub(in crate::account) async fn carried(host: &dyn Host) {
        let mut logins = recorded(host, "slot").await.expect("listed");
        for login in &mut logins.logins {
            login.carry = Some(crate::account::carry::Journal {
                done: true,
                ..Default::default()
            });
        }
        save_retired_logins(host, "slot", &logins).await.unwrap();
    }

    /// An account started on what `host` stores, and how far it came.
    pub(in crate::account) async fn start_on(host: Arc<dyn Host>) -> (AccountBackend, Phase) {
        start_in(host, false).await
    }

    async fn start_in(host: Arc<dyn Host>, background: bool) -> (AccountBackend, Phase) {
        let claims = Arc::new(Recorded::default());
        let account = AccountBackend::new_with(host, "slot", claims, background);
        let mut phase = account.inner.phase.subscribe();
        let started = tokio::time::timeout(
            WAIT,
            phase.wait_for(|phase| !matches!(phase, Phase::Starting)),
        )
        .await
        .expect("the account started in time")
        .expect("the account is there")
        .clone();
        (account, started)
    }

    /// The account of [`signed_in`] started again on its data, as after a
    /// restart of the app.
    pub(in crate::account) async fn restarted(
        account: AccountBackend,
        dir: &std::path::Path,
    ) -> (AccountBackend, Arc<Active>) {
        restarted_in(account, dir, false).await
    }

    /// [`restarted`], in the `background`: a push starts the app.
    pub(in crate::account) async fn restarted_in(
        account: AccountBackend,
        dir: &std::path::Path,
        background: bool,
    ) -> (AccountBackend, Arc<Active>) {
        account.shutdown().await;
        drop(account);
        let host = Arc::new(DirHost::new(dir, "Dirac test"));
        // It restores its stored session on its own.
        let claims = Arc::new(Recorded::default());
        let account = AccountBackend::new_with(host, "slot", claims, background);
        let mut phase = account.inner.phase.subscribe();
        let started = tokio::time::timeout(
            WAIT,
            phase.wait_for(|phase| !matches!(phase, Phase::Starting)),
        )
        .await
        .expect("the account started again in time")
        .expect("the account is there")
        .clone();
        let Phase::Active(active) = started else {
            panic!("the account did not start again");
        };
        (account, active)
    }

    /// A page may show the account's name and picture already when the account
    /// starts: it is never ready without the ones stored.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_ready_account_has_its_name_and_picture() {
        const PICTURE: &str = "mxc://example.org/picture";
        let (account, active, dir, _log) = signed_in(|_| None).await;
        account.inner.update_summary(|summary| {
            summary.display_name = Some("Kim".to_owned());
            summary.avatar_url = Some(PICTURE.to_owned());
        });
        active.keep_profile(&account.inner).await;
        drop(active);
        account.shutdown().await;
        drop(account);

        let host = Arc::new(DirHost::new(&dir, "Dirac test"));
        let account = AccountBackend::new_with(host, "slot", Arc::new(Recorded::default()), false);
        let mut summary = account.summary();
        // What it says as it becomes ready, and whatever it said before.
        let first = tokio::time::timeout(WAIT, async {
            let mut now = summary.next_now();
            while now.phase != AccountPhase::Ready {
                now = summary.next().await.expect("the account is there");
            }
            now
        })
        .await
        .expect("the account started again in time");
        assert_eq!(first.display_name.as_deref(), Some("Kim"));
        assert_eq!(first.avatar_url.as_deref(), Some(PICTURE));
        std::fs::remove_dir_all(dir).ok();
    }

    /// Only a backend that runs its account alone keeps the rooms' unread
    /// state on the device: two writing at once could each put an older
    /// record back over the other's newer one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn only_a_backend_that_runs_its_account_alone_keeps_unread_records() {
        let (_alone, active, dir, _log) = signed_in(|_| None).await;
        assert!(active.book.checkpoint().is_some());
        let _ = std::fs::remove_dir_all(dir);

        let url = fake::homeserver(|received| {
            fake::basics(received)
                .or_else(|| {
                    (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                        || {
                            (
                                200,
                                json!({
                                    "user_id": "@me:example.org",
                                    "access_token": "token",
                                    "device_id": "DEVICE",
                                }),
                            )
                        },
                    )
                })
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-records-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        host.share_slots(true);
        let (shared, _claims) = account_on(&url, host).await;
        shared
            .inner
            .login_password(password(&url))
            .await
            .expect("signed in");
        let Phase::Active(active) = shared.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        assert!(active.book.checkpoint().is_none());
        drop((active, shared));
        let _ = std::fs::remove_dir_all(dir);
    }

    fn password(homeserver: &str) -> LoginPasswordParams {
        LoginPasswordParams {
            server: homeserver.to_owned(),
            user: "@me:example.org".to_owned(),
            password: "a password".to_owned(),
            device_name: None,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_account_is_ready_when_notifications_can_subscribe() {
        let homeserver = counting_homeserver().await.url;
        let dir = std::env::temp_dir().join(format!("dirac-notifications-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _) = account_on(&homeserver, host.clone()).await;
        let (reached, media_waits) = tokio::sync::oneshot::channel();
        let (resume, released) = tokio::sync::oneshot::channel();
        *host.hold_next_media_session.lock().unwrap() = Some((reached, released));
        let signing_in = tokio::spawn({
            let inner = account.inner.clone();
            async move { inner.login_password(password(&homeserver)).await }
        });
        tokio::time::timeout(WAIT, media_waits)
            .await
            .expect("publishing the media session")
            .unwrap();
        assert_ne!(account.current_summary().phase, AccountPhase::Ready);
        resume.send(()).unwrap();
        signing_in.await.unwrap().expect("signed in");
        assert_eq!(account.current_summary().phase, AccountPhase::Ready);

        let (sent, mut incoming) = tokio::sync::mpsc::unbounded_channel();
        let connection = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        account.subscribe(
            &connection,
            1,
            dirac_protocol::Subscribe::Notifications(Default::default()),
            None,
        );
        let first = tokio::time::timeout(WAIT, incoming.recv())
            .await
            .expect("the notifications stream responds");
        assert!(
            matches!(first, Some(Down::Snap { sub: 1, .. })),
            "{first:?}"
        );
        connection.close();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_logins_at_once_on_one_slot_sign_in_once() {
        use std::sync::atomic::Ordering;
        let Counting {
            url: homeserver,
            logins,
            logouts,
            ..
        } = counting_homeserver().await;
        let (account, claims, dir) = test_account(&homeserver).await;

        let (first, second) = tokio::join!(
            account.inner.login_password(password(&homeserver)),
            account.inner.login_password(password(&homeserver)),
        );
        // One of them signs in; the other finds the slot signed in and
        // never asks the homeserver, so no second device is made.
        let (signed_in, refused) = match (first, second) {
            (Ok(signed_in), Err(refused)) | (Err(refused), Ok(signed_in)) => (signed_in, refused),
            (first, second) => panic!("expected one login: {first:?} {second:?}"),
        };
        assert_eq!(refused.code, ErrorCode::Conflict, "{refused:?}");
        assert!(
            refused.message.contains("Try signing in again"),
            "{refused:?}"
        );
        assert_eq!(logins.load(Ordering::SeqCst), 1);
        assert_eq!(logouts.load(Ordering::SeqCst), 0);
        assert_eq!(
            *claims.0.lock().unwrap(),
            vec![
                "release slot".to_owned(),
                format!("claim slot {}", signed_in.account)
            ]
        );
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        assert_eq!(
            active.client.device_id().map(|d| d.to_string()),
            Some(signed_in.device_id)
        );
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A homeserver that makes a session for a login and a registration, and
    /// answers either only once it is let go, with what it was asked for.
    async fn slow_homeserver() -> (
        String,
        fake::Log,
        Arc<std::sync::atomic::AtomicBool>,
        HeldLogouts,
    ) {
        use std::sync::atomic::{AtomicBool, Ordering};
        let held = Arc::new(AtomicBool::new(true));
        let holds = held.clone();
        let made = |held: &AtomicBool| {
            while held.load(Ordering::SeqCst) {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            let session = json!({
                "user_id": "@me:example.org",
                "access_token": "token",
                "device_id": "DEVICE",
            });
            (200, session)
        };
        let (url, log) = fake::homeserver_logged(move |received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/login") => made(&holds),
                    ("POST", "/_matrix/client/v3/register") if received.body["auth"].is_null() => (
                        401,
                        json!({ "flows": [{ "stages": ["m.login.dummy"] }], "session": "s" }),
                    ),
                    ("POST", "/_matrix/client/v3/register") => made(&holds),
                    ("POST", "/_matrix/client/v3/logout") => (200, json!({})),
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        give_patience(&url, WAIT);
        (url, log, held.clone(), HeldLogouts(held))
    }

    async fn asked_for(log: &fake::Log, what: &str, times: usize) {
        tokio::time::timeout(WAIT, async {
            while log
                .lock()
                .unwrap()
                .iter()
                .filter(|one| one.contains(what))
                .count()
                < times
            {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {what}: {:?}", log.lock().unwrap()));
    }

    /// Given up while the homeserver makes its device: the answer is waited
    /// for, the device signed out, and no account comes of it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_signs_out_what_a_login_under_way_made() {
        let (homeserver, log, held, _held) = slow_homeserver().await;
        let (account, claims, dir) = test_account(&homeserver).await;
        let logging_in = tokio::spawn({
            let (inner, params) = (account.inner.clone(), password(&homeserver));
            async move { inner.login_password(params).await }
        });
        asked_for(&log, "POST /_matrix/client/v3/login", 1).await;
        let removing = tokio::spawn({
            let account = account.clone();
            async move { account.wipe().await }
        });
        account
            .inner
            .closing
            .subscribe()
            .wait_for(|how| *how == Closing::Removed)
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!logging_in.is_finished(), "its answer is still to come");
        held.store(false, std::sync::atomic::Ordering::SeqCst);
        let error = tokio::time::timeout(WAIT, logging_in)
            .await
            .expect("the login ends")
            .unwrap()
            .expect_err("given up");
        assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
        tokio::time::timeout(WAIT, removing)
            .await
            .expect("the removal ends")
            .unwrap()
            .expect("removed");
        asked_for(&log, "POST /_matrix/client/v3/logout", 1).await;
        assert!(!claims.asked().iter().any(|one| one.starts_with("claim")));
        let host = &account.inner.host;
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert!(!has_unended(host.as_ref(), "slot").await);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same for a registration whose last step is out; one that waits
    /// for the user is given up at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_signs_out_what_a_registration_under_way_made() {
        for answers in [true, false] {
            let (homeserver, log, held, _held) = slow_homeserver().await;
            let (account, _claims, dir) = test_account(&homeserver).await;
            let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
            let conn = Connection::new(Arc::new(move |down| {
                let _ = sent.send(down);
            }));
            let registering = tokio::spawn({
                let (inner, conn) = (account.inner.clone(), conn.clone());
                let params = RegisterParams {
                    server: homeserver.clone(),
                    username: "me".to_owned(),
                    password: "a password".to_owned(),
                    device_name: None,
                };
                async move { inner.register(params, &Asker::new(conn, 1)).await }
            });
            let Some(Down::Ask { id, .. }) = received.recv().await else {
                panic!("expected a question");
            };
            if answers {
                conn.answer(id, json!({ "stage": "m.login.dummy" }));
                asked_for(&log, "POST /_matrix/client/v3/register", 2).await;
            }
            let removing = tokio::spawn({
                let account = account.clone();
                async move { account.wipe().await }
            });
            if answers {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                assert!(!registering.is_finished(), "its answer is still to come");
                held.store(false, std::sync::atomic::Ordering::SeqCst);
            }
            let ended = tokio::time::timeout(WAIT, registering).await;
            let error = ended.expect("it ends").unwrap().expect_err("given up");
            assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
            let removed = tokio::time::timeout(WAIT, removing).await;
            removed.expect("it ends").unwrap().expect("removed");
            let logouts = |one: &&String| one.contains("POST /_matrix/client/v3/logout");
            assert_eq!(
                log.lock().unwrap().iter().filter(logouts).count(),
                usize::from(answers)
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// What the homeserver has not seen yet, as it refuses requests for a
    /// while, is not sent after the user gave it up: neither a login nor a
    /// registration, which would make the account and take its name.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_keeps_back_what_waits_to_be_sent() {
        for registers in [false, true] {
            let (homeserver, log) = fake::homeserver_logged(|received| {
                fake::basics(received).unwrap_or_else(|| {
                    let refused = json!({
                        "errcode": "M_UNKNOWN",
                        "error": "Not now",
                        "retry_after_ms": 20_000,
                    });
                    (503, refused)
                })
            })
            .await;
            let (account, _claims, dir) = test_account(&homeserver).await;
            let refused = account.inner.login_password(password(&homeserver)).await;
            refused.expect_err("the homeserver refuses it");
            let waiting = tokio::spawn({
                let (inner, server) = (account.inner.clone(), homeserver.clone());
                async move {
                    if !registers {
                        return inner.login_password(password(&server)).await.map(|_| ());
                    }
                    let params = RegisterParams {
                        server,
                        username: "me".to_owned(),
                        password: "a password".to_owned(),
                        device_name: None,
                    };
                    let conn = Connection::new(Arc::new(|_| {}));
                    let registered = inner.register(params, &Asker::new(conn, 1)).await;
                    registered.map(|_| ())
                }
            });
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            assert!(!waiting.is_finished(), "it waits to be sent");
            let removed = tokio::time::timeout(std::time::Duration::from_secs(10), account.wipe());
            removed.await.expect("at once").expect("removed");
            let error = waiting.await.unwrap().expect_err("given up");
            assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
            let sent = |what: &str| {
                let log = log.lock().unwrap();
                log.iter().filter(|one| one.contains(what)).count()
            };
            assert_eq!(sent("POST /_matrix/client/v3/login"), 1);
            assert_eq!(sent("POST /_matrix/client/v3/register"), 0);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// A shutdown waits for no answer of the homeserver.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_shutdown_cuts_a_login_under_way_off() {
        let (homeserver, log, _, _held) = slow_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver).await;
        let logging_in = tokio::spawn({
            let (inner, params) = (account.inner.clone(), password(&homeserver));
            async move { inner.login_password(params).await }
        });
        asked_for(&log, "POST /_matrix/client/v3/login", 1).await;
        account.shutdown().await;
        let ended = tokio::time::timeout(WAIT, logging_in).await;
        ended.expect("it ends").unwrap().expect_err("cut off");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Single sign-on given up while the system's browser is out: whoever
    /// comes back from it signs in nowhere.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_ends_the_wait_for_the_browser() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-browser-{}", random_id()));
        let host = DirHost::new(&dir, "Dirac test").with_opener(Arc::new(|_| Ok(())));
        let (account, _claims) = account_on(&homeserver.url, Arc::new(host)).await;
        let signing_on = tokio::spawn({
            let inner = account.inner.clone();
            let params = LoginSsoParams {
                server: homeserver.url.clone(),
                idp_id: None,
                action: None,
                device_name: None,
            };
            async move { inner.login_sso(params).await }
        });
        tokio::time::timeout(WAIT, async {
            while account.inner.sso_waiting.lock().unwrap().is_none() {
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the browser is out");
        account.wipe().await.expect("removed");
        let ended = tokio::time::timeout(WAIT, signing_on).await;
        let error = ended.expect("it ends").unwrap().expect_err("given up");
        assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
        assert_eq!(
            homeserver.logins.load(std::sync::atomic::Ordering::SeqCst),
            0
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-out closes the session to commands before it waits on the
    /// homeserver: one that comes meanwhile finds no session.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_takes_no_command_while_the_homeserver_answers() {
        let counting = counting_homeserver().await;
        let (account, claims, dir) = test_account(&counting.url).await;
        account
            .inner
            .login_password(password(&counting.url))
            .await
            .expect("signed in");
        let held = counting.hold_logouts();
        let logging_out = tokio::spawn({
            let inner = account.inner.clone();
            async move { inner.logout(&inner.bind(None)).await }
        });
        counting.logout_arrived().await;
        assert!(
            claims
                .0
                .lock()
                .unwrap()
                .contains(&"cleanup slot SignOut".to_owned())
        );
        let Err(refused) = account.inner.active().await else {
            panic!("the session still takes commands");
        };
        assert_eq!(refused.code, ErrorCode::NotFound);
        drop(held);
        logging_out.await.unwrap().expect("signed out");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_login_during_a_logout_waits_for_it() {
        use std::sync::atomic::Ordering;
        let counting = counting_homeserver().await;
        let homeserver = counting.url.clone();
        let (account, claims, dir) = test_account(&homeserver).await;
        let first = account
            .inner
            .login_password(password(&homeserver))
            .await
            .expect("the first login");

        // The homeserver has the logout, and holds its answer.
        let held = counting.hold_logouts();
        let logging_out = tokio::spawn({
            let inner = account.inner.clone();
            async move { inner.logout(&inner.bind(None)).await }
        });
        counting.logout_arrived().await;
        let logging_in = tokio::spawn({
            let inner = account.inner.clone();
            let homeserver = homeserver.clone();
            async move { inner.login_password(password(&homeserver)).await }
        });
        // Time for a login that did not wait to reach the homeserver; one
        // that waits passes whatever the time.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert_eq!(counting.logins.load(Ordering::SeqCst), 1, "the login waits");
        drop(held);
        let second = tokio::time::timeout(WAIT, logging_in)
            .await
            .expect("the login goes on once the logout ended")
            .unwrap()
            .expect("the login after the logout");
        let removed = logging_out.await.unwrap().expect("the logout");
        assert!(removed.session_ended);
        assert_eq!(counting.events(), ["login", "logout answered", "login"]);

        // The login started on the blank slot the logout left: a new
        // device, on new stores, claimed after the old one was given up.
        assert_ne!(first.device_id, second.device_id);
        assert_eq!(counting.logins.load(Ordering::SeqCst), 2);
        assert_eq!(
            *claims.0.lock().unwrap(),
            vec![
                // The start, which found no session.
                "release slot".to_owned(),
                format!("claim slot {}", first.account),
                // The logout, recorded before anything of it was undone,
                // and finished.
                "cleanup slot SignOut".to_owned(),
                "release slot cleaned".to_owned(),
                format!("claim slot {}", second.account),
            ]
        );
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        assert_eq!(
            active.client.device_id().map(|d| d.to_string()),
            Some(second.device_id)
        );
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn released(claims: &Recorded) -> usize {
        claims
            .0
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.starts_with("release"))
            .count()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_logout_that_stops_part_way_is_finished_by_the_next() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");

        // The process stops right after the sign-out began, before the
        // homeserver heard of it. The next start does not take the session
        // as ended: it signs the device out on the homeserver, and only
        // then is nothing left of it here.
        account.shutdown().await;
        drop(account);
        host.save(&teardown_key("slot"), "1").await.unwrap();
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 0);
        let (account, claims) = account_on(&homeserver.url, host.clone()).await;
        tokio::time::timeout(WAIT, async {
            // The summary goes blank a moment after the cleanup is done.
            while homeserver.logouts.load(Ordering::SeqCst) == 0
                || has_unended(host.as_ref(), "slot").await
                || released(&claims) == 0
                || account.current_summary().phase != AccountPhase::Pending
            {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the device is signed out on the homeserver");
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);

        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in again");
        let before = released(&claims);
        host.fail_deleting(true);
        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect_err("the stores stay");
        // Signed out, shown as unfinished, and the user still claimed.
        assert!(matches!(*account.inner.phase.borrow(), Phase::NoSession));
        let summary = account.current_summary();
        assert_eq!(summary.attention, Some(Attention::TeardownUnfinished));
        assert_eq!(summary.user_id.as_deref(), Some("@me:example.org"));
        assert_eq!(released(&claims), before);
        // Nothing signs in on what is left of it.
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect_err("the slot is not free yet");
        assert_eq!(homeserver.logins.load(Ordering::SeqCst), 2);

        host.fail_deleting(false);
        let removed = account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("finished");
        assert!(removed.session_ended);
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 2);
        assert_eq!(
            released(&claims),
            before + 1,
            "{:?}",
            claims.0.lock().unwrap()
        );
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert!(!dir.join("stores").join("slot").exists());
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("the slot is free again");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_that_stops_part_way_is_finished_by_the_next() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");

        host.fail_deleting(true);
        account.wipe().await.expect_err("the stores stay");
        assert_eq!(
            account.current_summary().attention,
            Some(Attention::TeardownUnfinished)
        );
        let refused = account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect_err("nothing starts on an account being removed");
        assert_eq!(refused.code, ErrorCode::Cancelled);

        host.fail_deleting(false);
        assert!(account.wipe().await.expect("finished"));
        assert!(!dir.join("stores").join("slot").exists());
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_extra_device_of_a_second_sign_in_is_signed_out_after_a_restart() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host: Arc<dyn Host> = Arc::new(DirHost::new(&dir, "Dirac test"));
        let app = crate::app::AppBackend::load(host.clone())
            .await
            .unwrap()
            .app;
        let start = async |slot: &str| {
            let account = AccountBackend::new(host.clone(), slot, app.clone());
            account
                .inner
                .discover(DiscoverParams {
                    server: homeserver.url.clone(),
                    ..Default::default()
                })
                .await
                .expect("discovered");
            account
        };
        let first_slot = app.begin_login(None).await.unwrap();
        let first = start(&first_slot).await;
        first
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        app.update_summary(first.current_summary()).await.unwrap();

        // The same account again, on another slot: the login switches to
        // the first, and the homeserver refuses, this once, to sign out
        // the device the second login made.
        homeserver.logout_status.store(400, Ordering::SeqCst);
        let second_slot = app.begin_login(None).await.unwrap();
        let second = start(&second_slot).await;
        let switched = second
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("switched");
        assert!(switched.switched);
        assert!(switched.session_left, "the user is told");
        assert!(has_unended(host.as_ref(), &second_slot).await);
        let tries = homeserver.logouts.load(Ordering::SeqCst);
        first.shutdown().await;
        second.shutdown().await;
        drop((first, second, app));

        // The next start gives the blank second slot up, and signs the
        // device out on the homeserver all the same.
        homeserver.logout_status.store(200, Ordering::SeqCst);
        let loaded = crate::app::AppBackend::load(host.clone()).await.unwrap();
        assert_eq!(loaded.abandoned, vec![second_slot.clone()]);
        // As the hosts do once nothing uses the slot.
        let pruning = loaded
            .app
            .begin_prune(&second_slot)
            .await
            .unwrap()
            .expect("pruned");
        erase(host.as_ref(), &second_slot, &pruning, true)
            .await
            .unwrap();
        loaded
            .app
            .finish_cleanup(&second_slot, &pruning)
            .await
            .unwrap();
        loaded.app.end_unended_later();
        tokio::time::timeout(WAIT, async {
            while has_unended(host.as_ref(), &second_slot).await {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the extra device is signed out");
        assert!(homeserver.logouts.load(Ordering::SeqCst) > tries);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_the_homeserver_did_not_end_is_ended_later() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        // A call membership the device wrote.
        let (user, device) = {
            let active = account.inner.active().await.unwrap();
            (active.user_id.to_string(), active.device_id())
        };
        let record =
            super::super::membership::Record::new(account.inner.host.clone(), &user, &device);
        let room: &matrix_sdk::ruma::RoomId = "!call:example.org".try_into().unwrap();
        record.writing(room, "key").await.unwrap();

        // Refused in a way the SDK does not wait out.
        homeserver.logout_status.store(400, Ordering::SeqCst);
        let removed = account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out here");
        assert!(!removed.session_ended, "the user is told");
        let host = account.inner.host.clone();
        assert!(has_unended(host.as_ref(), "slot").await);
        assert!(!end_unended(host.as_ref(), "slot").await, "still refused");
        assert!(has_unended(host.as_ref(), "slot").await);
        assert!(!record.ended_here().await, "not ended yet");

        homeserver.logout_status.store(200, Ordering::SeqCst);
        let tries = homeserver.logouts.load(Ordering::SeqCst);
        assert!(end_unended(host.as_ref(), "slot").await);
        assert!(homeserver.logouts.load(Ordering::SeqCst) > tries);
        assert!(!has_unended(host.as_ref(), "slot").await);
        // The session ended later: what its calls wrote is a later sign-in's
        // to clear.
        assert!(record.ended_here().await);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A record of sessions to end that cannot be read, whole or an entry
    /// of it, is kept as it is: recording another session to end, or ending
    /// the ones it can read, never drops it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_to_end_that_cannot_be_read_is_never_dropped() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (host, dir) = native_host();
        for (damaged, kept) in [
            ("not a list", r#"["not a list"]"#),
            (r#"[{"homeserver":3}]"#, r#"[{"homeserver":3}]"#),
        ] {
            host.save("unended/slot", damaged).await.unwrap();
            keep_unended(
                host.as_ref(),
                "slot",
                stored_session(&homeserver.url, "DEVICE"),
            )
            .await
            .unwrap();
            let tries = homeserver.logouts.load(Ordering::SeqCst);
            assert!(!end_unended(host.as_ref(), "slot").await, "{damaged}");
            assert_eq!(homeserver.logouts.load(Ordering::SeqCst), tries + 1);
            assert_eq!(
                host.load("unended/slot").await.unwrap().as_deref(),
                Some(kept)
            );
            assert!(has_unended(host.as_ref(), "slot").await);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The device a stored session is.
    fn session_device(stored: &StoredSession) -> String {
        let session = stored.auth.meta();
        format!("{} {}", session.user_id, session.device_id)
    }

    /// The tokens of a session, as stored to end it.
    fn tokens_of(stored: &StoredSession) -> (String, Option<String>) {
        let tokens = stored.auth.tokens();
        (tokens.access_token.clone(), tokens.refresh_token.clone())
    }

    fn unended_of(json: Option<String>) -> Vec<StoredSession> {
        serde_json::from_str(&json.expect("a record")).unwrap()
    }

    /// A session recorded again while an attempt to end it is under way
    /// (with newer tokens) is kept: the attempt drops only the entry it
    /// ended.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_recorded_again_while_it_is_ended_is_kept() {
        let homeserver = counting_homeserver().await;
        let (host, dir) = native_host();
        let first = stored_session(&homeserver.url, "DEVICE");
        keep_unended(host.as_ref(), "slot", first.clone())
            .await
            .unwrap();
        let held = homeserver.hold_logouts();
        let ending = tokio::spawn({
            let host = host.clone();
            async move { end_unended(host.as_ref(), "slot").await }
        });
        homeserver.logout_arrived().await;
        let mut newer = first.clone();
        newer.auth.tokens_mut().access_token = "token-newer".to_owned();
        keep_unended(host.as_ref(), "slot", newer.clone())
            .await
            .unwrap();
        drop(held);
        assert!(!ending.await.unwrap(), "the newer entry is left");
        let left = unended_of(host.load("unended/slot").await.unwrap());
        assert_eq!(left.len(), 1);
        assert_eq!(tokens_of(&left[0]).0, "token-newer");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An attempt to end a session that refreshed its tokens, and then
    /// failed, leaves the new tokens recorded: the old refresh token no
    /// longer works.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_to_end_keeps_the_tokens_an_attempt_refreshed() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let logouts = Arc::new(AtomicUsize::new(0));
        let counted = logouts.clone();
        let homeserver = fake::homeserver(move |received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/logout") => {
                        if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                            (
                                401,
                                json!({
                                    "errcode": "M_UNKNOWN_TOKEN",
                                    "error": "expired",
                                    "soft_logout": true,
                                }),
                            )
                        } else {
                            (400, json!({ "errcode": "M_UNKNOWN", "error": "not now" }))
                        }
                    }
                    ("POST", "/_matrix/client/v3/refresh") => (
                        200,
                        json!({
                            "access_token": "token-refreshed",
                            "refresh_token": "refresh-refreshed",
                            "expires_in_ms": 60000,
                        }),
                    ),
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        give_patience(&homeserver, WAIT);
        let (host, dir) = native_host();
        let mut stored = stored_session(&homeserver, "DEVICE");
        stored.auth.tokens_mut().refresh_token = Some("refresh-first".to_owned());
        keep_unended(host.as_ref(), "slot", stored).await.unwrap();

        assert!(!end_unended(host.as_ref(), "slot").await);
        assert_eq!(
            logouts.load(Ordering::SeqCst),
            2,
            "tried again once refreshed"
        );
        let left = unended_of(host.load("unended/slot").await.unwrap());
        assert_eq!(left.len(), 1);
        assert_eq!(
            tokens_of(&left[0]),
            (
                "token-refreshed".to_owned(),
                Some("refresh-refreshed".to_owned())
            )
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The tokens an attempt to end a session refreshed are recorded before
    /// the attempt uses them: a stop after the homeserver took the new access
    /// token (which may make it refuse the old refresh token) leaves the
    /// pair that works recorded, never only the old one.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_to_end_records_refreshed_tokens_before_it_uses_them() {
        use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
        let dir = std::env::temp_dir().join(format!("dirac-revoke-{}", random_id()));
        let record = dir.join("values").join("unended_slot.json");
        let logouts = Arc::new(AtomicUsize::new(0));
        // What the record held when the second logout, with the new access
        // token, came: 0 not yet seen, 1 the new pair, 2 something else.
        let seen = Arc::new(AtomicU8::new(0));
        let (counted, looked) = (logouts.clone(), seen.clone());
        let homeserver = fake::homeserver(move |received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/logout") => {
                        if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                            (
                                401,
                                json!({
                                    "errcode": "M_UNKNOWN_TOKEN",
                                    "error": "expired",
                                    "soft_logout": true,
                                }),
                            )
                        } else {
                            let now = std::fs::read_to_string(&record).unwrap_or_default();
                            let held = now.contains("refresh-refreshed")
                                && now.contains("token-refreshed")
                                && !now.contains("refresh-first");
                            looked.store(if held { 1 } else { 2 }, Ordering::SeqCst);
                            (400, json!({ "errcode": "M_UNKNOWN", "error": "not now" }))
                        }
                    }
                    ("POST", "/_matrix/client/v3/refresh") => (
                        200,
                        json!({
                            "access_token": "token-refreshed",
                            "refresh_token": "refresh-refreshed",
                            "expires_in_ms": 60000,
                        }),
                    ),
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        give_patience(&homeserver, WAIT);
        let host: Arc<dyn Host> = Arc::new(DirHost::new(&dir, "Dirac test"));
        let mut stored = stored_session(&homeserver, "DEVICE");
        stored.auth.tokens_mut().refresh_token = Some("refresh-first".to_owned());
        keep_unended(host.as_ref(), "slot", stored).await.unwrap();

        assert!(!end_unended(host.as_ref(), "slot").await);
        assert_eq!(logouts.load(Ordering::SeqCst), 2);
        assert_eq!(
            seen.load(Ordering::SeqCst),
            1,
            "the new tokens were used before they were recorded"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refreshed pair that cannot be recorded is not used: the attempt
    /// fails, and the record keeps the pair it had, which the homeserver
    /// still takes while the new access token is unused.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_to_end_does_not_use_tokens_it_cannot_record() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let logouts = Arc::new(AtomicUsize::new(0));
        let counted = logouts.clone();
        let homeserver = fake::homeserver(move |received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/logout") => {
                        counted.fetch_add(1, Ordering::SeqCst);
                        (
                            401,
                            json!({
                                "errcode": "M_UNKNOWN_TOKEN",
                                "error": "expired",
                                "soft_logout": true,
                            }),
                        )
                    }
                    ("POST", "/_matrix/client/v3/refresh") => (
                        200,
                        json!({
                            "access_token": "token-refreshed",
                            "refresh_token": "refresh-refreshed",
                            "expires_in_ms": 60000,
                        }),
                    ),
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        give_patience(&homeserver, WAIT);
        let dir = std::env::temp_dir().join(format!("dirac-revoke-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let mut stored = stored_session(&homeserver, "DEVICE");
        stored.auth.tokens_mut().refresh_token = Some("refresh-first".to_owned());
        keep_unended(host.as_ref(), "slot", stored).await.unwrap();

        host.fail_saving(Some("unended/slot"));
        assert!(!end_unended(host.as_ref(), "slot").await);
        host.fail_saving(None);
        assert_eq!(logouts.load(Ordering::SeqCst), 1, "the new token was used");
        let left = unended_of(host.load("unended/slot").await.unwrap());
        assert_eq!(left.len(), 1);
        assert_eq!(
            tokens_of(&left[0]),
            ("token-DEVICE".to_owned(), Some("refresh-first".to_owned()))
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A refreshed pair is written once, by the refresh itself, before the
    /// client takes it up: nothing writes the session again after it from a
    /// snapshot of the client, which a later refresh could have outdated.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_refresh_writes_the_session_once_before_the_client_takes_it_up() {
        let homeserver = fake::homeserver(move |received| {
            fake::basics(received).unwrap_or_else(|| {
                match (received.method.as_str(), received.path.as_str()) {
                    ("POST", "/_matrix/client/v3/login") => (
                        200,
                        json!({
                            "user_id": "@me:example.org",
                            "access_token": "token-first",
                            "refresh_token": "refresh-first",
                            "expires_in_ms": 300000,
                            "device_id": "DEVICE",
                        }),
                    ),
                    ("POST", "/_matrix/client/v3/refresh") => (
                        200,
                        json!({
                            "access_token": "token-refreshed",
                            "refresh_token": "refresh-refreshed",
                            "expires_in_ms": 300000,
                        }),
                    ),
                    _ => (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })),
                }
            })
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-refresh-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _claims) = account_on(&homeserver, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver))
            .await
            .expect("signed in");
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        let client = active.client.clone();
        drop(active);

        let gate = host.gate_saving("session/");
        let refreshing = tokio::spawn({
            let client = client.clone();
            async move { client.matrix_auth().refresh_access_token().await }
        });
        tokio::time::timeout(WAIT, gate.arrived.notified())
            .await
            .expect("the refresh writes the session");
        // A handoff past the observer's wait still has to wait for the pair
        // that the server already returned and the store has not committed.
        let mut shutdown = tokio::spawn(async move { account.shutdown().await });
        assert!(
            tokio::time::timeout(
                REFRESH_RECHECK_PATIENCE + std::time::Duration::from_millis(100),
                &mut shutdown,
            )
            .await
            .is_err(),
            "handoff cannot finish while the rotated pair is still being stored"
        );
        assert_eq!(client.access_token().as_deref(), Some("token-first"));
        gate.open.add_permits(1);
        tokio::time::timeout(WAIT, shutdown)
            .await
            .expect("shutdown completes after the store commits")
            .unwrap();
        tokio::time::timeout(WAIT, refreshing)
            .await
            .expect("the refresh ends")
            .unwrap()
            .expect("refreshed");
        assert_eq!(client.access_token().as_deref(), Some("token-refreshed"));
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(250),
                gate.arrived.notified()
            )
            .await
            .is_err(),
            "the session was written again after the refresh"
        );
        let stored: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            tokens_of(&stored),
            (
                "token-refreshed".to_owned(),
                Some("refresh-refreshed".to_owned())
            )
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The homeserver answering every request with the session refused,
    /// while `refusing`, as one whose auth service fails may; a renewal is
    /// refused as well. Otherwise it renews, and says who the token is of.
    fn refusing_homeserver(
        refusing: Arc<std::sync::atomic::AtomicBool>,
    ) -> impl Fn(&fake::Received) -> Option<(u16, serde_json::Value)> + Send + Sync + 'static {
        move |received| {
            use std::sync::atomic::Ordering::SeqCst;
            let refused = (
                401,
                json!({
                    "errcode": "M_UNKNOWN_TOKEN",
                    "error": "Token is not active",
                    "soft_logout": false,
                }),
            );
            match received.path.as_str() {
                _ if refusing.load(SeqCst) => Some(refused),
                "/_matrix/client/v3/refresh" => Some((
                    200,
                    json!({
                        "access_token": "token-renewed",
                        "refresh_token": "refresh-renewed",
                        "expires_in_ms": 300000,
                    }),
                )),
                "/_matrix/client/v3/account/whoami" => Some((
                    200,
                    json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }),
                )),
                _ => None,
            }
        }
    }

    /// Waits until the account shows `ended` or not.
    async fn shown_ended(account: &AccountBackend, ended: bool) {
        tokio::time::timeout(WAIT, async {
            loop {
                let attention = account.inner.summary.get().attention;
                if (attention == Some(Attention::LoggedOut)) == ended {
                    return;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("the account never showed ended = {ended}"));
    }

    /// A session the homeserver refused while it was failing comes back by
    /// itself once the homeserver takes its access token again, without a
    /// renewal (a sign-in without a refresh token never renews) and without
    /// the user doing anything.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_refused_while_the_homeserver_fails_comes_back_by_itself() {
        use std::sync::atomic::Ordering::SeqCst;
        let refusing = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (account, active, dir, _) =
            signed_in_asking(|_| None, refusing_homeserver(refusing.clone())).await;
        // Somebody sees the app.
        active.in_view.send_replace(1);
        refusing.store(true, SeqCst);
        let _ = active.client.whoami().await;
        shown_ended(&account, true).await;
        // Shown ended first, and stopped once its sync has stopped.
        tokio::time::timeout(WAIT, async {
            while !active.ended.get() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the session shows as stopped");
        // Still refused at the first rechecks: it stays ended, with
        // everything kept.
        tokio::time::sleep(ENDED_RECHECK_FIRST * 4).await;
        assert_eq!(
            account.inner.summary.get().attention,
            Some(Attention::LoggedOut)
        );
        refusing.store(false, SeqCst);
        shown_ended(&account, false).await;
        assert!(!active.ended.get(), "the session runs again");
        assert!(account.inner.summary.get().why_ended.is_none());
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A session that ran out, with nothing to renew it, asks for nothing any
    /// more: it is only asked about now and then, also while nobody sees the
    /// app, but for the background of a phone, where a push has it asked
    /// about. So it comes back where the homeserver was wrong.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_that_ran_out_asks_for_nothing_but_whether_it_is_over() {
        use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
        let over = Arc::new(AtomicBool::new(false));
        let ran_out = over.clone();
        let (account, active, dir, log) = signed_in_asking(
            move |received| {
                let refused = ran_out.load(SeqCst) && !received.path.ends_with("/versions");
                refused.then(|| {
                    (
                        401,
                        json!({
                            "errcode": "M_UNKNOWN_TOKEN",
                            "error": "Access token has expired",
                            "soft_logout": true,
                        }),
                    )
                })
            },
            |received| {
                received.path.ends_with("/account/whoami").then(|| {
                    (
                        200,
                        json!({ "user_id": "@me:example.org", "device_id": "DEVICE" }),
                    )
                })
            },
        )
        .await;
        active.in_view.send_replace(1);
        over.store(true, SeqCst);
        let _ = active.client.whoami().await;
        let ended = async |ended: bool| {
            tokio::time::timeout(WAIT, async {
                while active.ended.get() != ended {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("never ended = {ended}"));
        };
        ended(true).await;
        assert_eq!(
            account.inner.summary.get().attention,
            Some(Attention::SoftLogout)
        );
        // What was under way ends.
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        let asked = async || {
            log.lock().unwrap().clear();
            tokio::time::sleep(ENDED_RECHECK_LONGEST * 5).await;
            let log = log.lock().unwrap();
            let others: Vec<_> = log.iter().filter(|one| !one.contains("/whoami")).collect();
            assert!(others.is_empty(), "{others:?}");
            log.len()
        };
        let times = asked().await;
        assert!((2..=6).contains(&times), "asked {times} times");

        // A window that nobody sees goes on.
        active.in_view.send_replace(0);
        let times = asked().await;
        assert!((2..=6).contains(&times), "asked {times} times unseen");
        // In the background nothing is asked at all, whatever a window says.
        account.set_background(true);
        active.in_view.send_replace(1);
        assert_eq!(asked().await, 0);

        // A push asks whether it is over, and the next ones only after a
        // while.
        let push = crate::push::Push {
            tag: "test".to_owned(),
            room_id: Some("!hall:example.org".to_owned()),
            event_id: Some("$news".to_owned()),
            unread: None,
            high_priority: true,
        };
        let pushed = async || {
            log.lock().unwrap().clear();
            // No notifier tells of it.
            let patience = std::time::Duration::from_secs(5);
            let deadline = matrix_sdk::ruma::time::Instant::now() + patience;
            active.handle_push(&push, deadline).await;
            std::mem::take(&mut *log.lock().unwrap())
        };
        let first = pushed().await;
        assert!(
            matches!(&first[..], [one] if one.contains("/whoami")),
            "{first:?}"
        );
        assert_eq!(pushed().await.len(), 0);
        // The homeserver was wrong: the push that finds out is fetched, and
        // the session is back, out of sight as it is.
        over.store(false, SeqCst);
        tokio::time::sleep(ENDED_RECHECK_BACK).await;
        let found = pushed().await;
        assert!(found[0].contains("/whoami"), "{found:?}");
        assert!(
            found
                .iter()
                .any(|one| one.contains("$news") || one.contains("%24news")),
            "{found:?}"
        );
        assert!(!active.ended.get());

        account.set_background(false);
        // Over again, and wrong again: back also while nobody sees it.
        over.store(true, SeqCst);
        active.in_view.send_replace(0);
        let _ = active.client.whoami().await;
        ended(true).await;
        over.store(false, SeqCst);
        ended(false).await;
        assert_eq!(account.inner.summary.get().attention, None);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The account's data after its session was shown as over and the app
    /// closed, the log of its homeserver, and what makes that refuse the
    /// session.
    async fn ended_and_closed() -> (
        Arc<DirHost>,
        std::path::PathBuf,
        fake::Log,
        Arc<std::sync::atomic::AtomicBool>,
    ) {
        use std::sync::atomic::{AtomicBool, Ordering::SeqCst};
        let refusing = Arc::new(AtomicBool::new(false));
        let answer = refusing_homeserver(refusing.clone());
        let (account, active, dir, log) = signed_in_asking(
            |_| None,
            move |received| {
                // The login sets up as far as the device's keys.
                let keys = match received.path.as_str() {
                    "/_matrix/client/v3/keys/upload" => Some((
                        200,
                        json!({ "one_time_key_counts": { "signed_curve25519": 50 } }),
                    )),
                    "/_matrix/client/v3/keys/query" => Some((200, json!({ "device_keys": {} }))),
                    "/_matrix/client/v3/keys/device_signing/upload" => {
                        Some((403, json!({ "errcode": "M_FORBIDDEN", "error": "no" })))
                    }
                    _ => None,
                };
                answer(received).or(keys)
            },
        )
        .await;
        // The homeserver has the device's keys, as it does of any that ran.
        tokio::time::timeout(WAIT, async {
            while !log
                .lock()
                .unwrap()
                .iter()
                .any(|one| one.contains("/keys/upload"))
            {
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            // And this device knows it.
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        })
        .await
        .expect("the device's keys were uploaded");
        refusing.store(true, SeqCst);
        let _ = active.client.whoami().await;
        shown_ended(&account, true).await;
        let host = Arc::new(DirHost::new(&dir, "Dirac test"));
        for _ in 0..500 {
            if let Ok(Some(_)) = host.load(&over_key("slot")).await {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        drop(active);
        account.shutdown().await;
        drop(account);
        log.lock().unwrap().clear();
        (host, dir, log, refusing)
    }

    /// A start after the session was shown as over shows it so at once, and
    /// asks for nothing: on a phone each push may start the app. Once
    /// somebody sees it, it is asked about first.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_start_after_the_session_ended_asks_only_whether_it_is_over() {
        use std::sync::atomic::Ordering::SeqCst;
        let (host, dir, log, refusing) = ended_and_closed().await;
        let start = async |background| {
            let (account, phase) = start_in(host.clone(), background).await;
            let Phase::Active(active) = phase else {
                panic!("the account did not start");
            };
            (account, active)
        };
        // A phone has a new push token meanwhile.
        let token = dirac_protocol::push::SetPushTokenParams {
            platform: dirac_protocol::push::PushPlatform::Fcm,
            app_id: "chat.dirac.dev".to_owned(),
            token: Some("push-token".to_owned()),
            gateway: None,
            sandbox: false,
            silent: false,
            quiet: Vec::new(),
        };
        let has_token = |account: &AccountBackend| {
            let accounts = [account.current_summary()];
            let target = crate::account::pushers::Target::of_account(&token, &accounts, "slot");
            account.set_push_target(Some(Arc::new(target.expect("a target"))));
        };
        let (account, active) = start(true).await;
        has_token(&account);
        assert!(active.ended.get());
        let shown = account.inner.summary.get();
        assert!(shown.attention.is_some() && shown.why_ended.is_some());
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let asked = std::mem::take(&mut *log.lock().unwrap());
        assert!(asked.is_empty(), "{asked:?}");
        // What was queued stays as it is.
        let released = async |active: &Active, within| {
            tokio::time::timeout(within, active.queue_gate.released())
                .await
                .is_ok()
        };
        assert!(!released(&active, std::time::Duration::ZERO).await);
        let push = crate::push::Push {
            tag: "test".to_owned(),
            room_id: Some("!hall:example.org".to_owned()),
            event_id: Some("$news".to_owned()),
            unread: None,
            high_priority: true,
        };
        let deadline = matrix_sdk::ruma::time::Instant::now() + WAIT;
        active.handle_push(&push, deadline).await;
        let asked = std::mem::take(&mut *log.lock().unwrap());
        let about = |one: &String| one.contains("/whoami") || one.contains("/refresh");
        assert!(!asked.is_empty() && asked.iter().all(about), "{asked:?}");
        // Nothing that waits for the session holds the client, which a
        // removal and the next run wait for.
        let client = active.client.clone();
        drop(active);
        account.shutdown().await;
        drop(account);
        let patience = std::time::Duration::from_secs(5);
        assert!(crate::account::cache::let_go(&client, patience).await);
        drop(client);

        // The homeserver takes it again, and the next start finds out. What
        // is done once at a start is done then, the pusher among it.
        refusing.store(false, SeqCst);
        let (account, active) = start(false).await;
        has_token(&account);
        shown_ended(&account, false).await;
        for path in ["/pushers", "/room_keys/version"] {
            let asked = || log.lock().unwrap().iter().any(|one| one.contains(path));
            tokio::time::timeout(WAIT, async {
                while !asked() {
                    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap_or_else(|_| panic!("{path} was not asked: {:?}", log.lock().unwrap()));
        }
        let first = log.lock().unwrap()[0].clone();
        assert!(about(&first), "{first} before it was known to be valid");
        assert_eq!(host.load(&over_key("slot")).await.unwrap(), None);
        assert!(released(&active, WAIT).await);
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same with keys of the account that an earlier run could not take
    /// in: taking them in waits for the homeserver, and the start does not.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_start_after_the_session_ended_does_not_wait_for_kept_keys() {
        use matrix_sdk::ruma::serde::{Base64, base64::Standard};
        use std::sync::atomic::Ordering::SeqCst;
        let (host, dir, _, refusing) = ended_and_closed().await;
        let key = |byte: u8| {
            let key = Base64::<Standard, _>::new([byte; 32]).encode();
            key.trim_end_matches('=').to_owned()
        };
        let kept = host.load("session/slot").await.unwrap().expect("stored");
        let mut kept: serde_json::Value = serde_json::from_str(&kept).unwrap();
        kept["secrets"] = json!({ "cross_signing": {
            "master_key": key(1), "self_signing_key": key(2), "user_signing_key": key(3),
        } });
        let _: StoredSession = serde_json::from_value(kept.clone()).expect("kept keys");
        host.save("session/slot", &kept.to_string()).await.unwrap();

        let (account, phase) = start_on(host.clone()).await;
        assert!(
            matches!(phase, Phase::Active(_)),
            "the account did not start"
        );
        drop(phase);
        refusing.store(false, SeqCst);
        shown_ended(&account, false).await;
        // They wait for the next start.
        let stored = host.load("session/slot").await.unwrap().expect("stored");
        let stored: StoredSession = serde_json::from_str(&stored).unwrap();
        assert!(stored.secrets.is_some());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A file going up straight away when the homeserver refuses the session
    /// is stopped, and its command says that the session was refused, not
    /// that it was canceled: the UI sends it again once the session is back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_upload_stopped_by_a_refusal_says_the_session_was_refused() {
        use std::sync::atomic::Ordering::SeqCst;
        let refusing = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let uploading = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let release = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (seen, held, released) = (uploading.clone(), release.clone(), release.clone());
        let answer = refusing_homeserver(refusing.clone());
        let (url, log) = fake::homeserver_logged(move |received| {
            if received.path.ends_with("/upload") {
                seen.store(true, SeqCst);
                // Held until the test is done: the upload is in flight.
                while !held.load(SeqCst) {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                return (200, json!({ "content_uri": "mxc://example.org/file" }));
            }
            if received.path.ends_with("/media/config") {
                return (200, json!({ "m.upload.size": 1_000_000 }));
            }
            fake::basics(received)
                .or_else(|| {
                    (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                        || {
                            (
                                200,
                                json!({
                                    "user_id": "@me:example.org",
                                    "access_token": "token",
                                    "device_id": "DEVICE",
                                }),
                            )
                        },
                    )
                })
                .or_else(|| answer(received))
                .unwrap_or_else(|| (404, json!({ "errcode": "M_UNRECOGNIZED", "error": "no" })))
        })
        .await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = Arc::new(DirHost::new(&dir, "Dirac test"));
        host.put_file("file", vec![7; 1024]);
        let (account, _) = account_on(&url, host).await;
        account
            .inner
            .login_password(password(&url))
            .await
            .expect("signed in");
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        account.request(
            &conn,
            9,
            dirac_protocol::Request::MediaUpload(dirac_protocol::media::UploadParams {
                file: dirac_protocol::media::FileRef {
                    id: "file".to_owned(),
                },
                mime_type: "application/octet-stream".to_owned(),
                progress: Some("progress".to_owned()),
            }),
            None,
            None,
        );
        tokio::time::timeout(std::time::Duration::from_secs(15), async {
            while !uploading.load(SeqCst) {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap_or_else(|_| {
            let mut downs = Vec::new();
            while let Ok(down) = received.try_recv() {
                downs.push(format!("{down:?}"));
            }
            panic!(
                "the upload never reached the homeserver: {:?} {downs:?}",
                log.lock().unwrap()
            )
        });

        refusing.store(true, SeqCst);
        let _ = active.client.whoami().await;
        shown_ended(&account, true).await;
        let error = tokio::time::timeout(WAIT, async {
            loop {
                match received.recv().await {
                    Some(Down::Res { id: 9, error, .. }) => break error,
                    Some(_) => {}
                    None => panic!("the connection closed"),
                }
            }
        })
        .await
        .expect("the upload answers")
        .expect("the upload failed");
        released.store(true, SeqCst);
        assert_eq!(error.code, ErrorCode::Matrix, "{error:?}");
        let matrix = error.matrix.expect("the refusal");
        assert_eq!(
            (matrix.errcode.as_str(), matrix.status),
            ("M_UNKNOWN_TOKEN", 401)
        );
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The same for a session that renews: its refused renewal is tried
    /// again, not once but until the homeserver takes it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_renewal_refused_while_the_homeserver_fails_is_tried_until_it_is_taken() {
        use std::sync::atomic::Ordering::SeqCst;
        let refusing = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let (account, active, dir, log) = signed_in_asking(
            |received| {
                (received.method == "POST" && received.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "access_token": "token",
                                "refresh_token": "refresh-first",
                                "expires_in_ms": 300000,
                                "device_id": "DEVICE",
                            }),
                        )
                    },
                )
            },
            refusing_homeserver(refusing.clone()),
        )
        .await;
        // Somebody sees the app.
        active.in_view.send_replace(1);
        refusing.store(true, SeqCst);
        let _ = active.client.whoami().await;
        shown_ended(&account, true).await;
        let renewals = || {
            log.lock()
                .unwrap()
                .iter()
                .filter(|line| line.contains("/refresh"))
                .count()
        };
        // More than the one recheck there once was.
        tokio::time::timeout(WAIT, async {
            while renewals() < 3 {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("the renewal is tried again and again");
        assert_eq!(
            account.inner.summary.get().attention,
            Some(Attention::LoggedOut)
        );
        refusing.store(false, SeqCst);
        shown_ended(&account, false).await;
        assert_eq!(
            active.client.access_token().as_deref(),
            Some("token-renewed")
        );
        drop(active);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn shutdown_persists_a_renewal_even_if_its_request_was_cancelled() {
        let started = Arc::new(tokio::sync::Notify::new());
        let received = started.clone();
        let (answer, hold) = std::sync::mpsc::channel();
        let hold = Mutex::new(hold);
        let (account, active, dir, _) = signed_in_asking(
            |request| {
                (request.method == "POST" && request.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "device_id": "DEVICE",
                                "access_token": "access-first",
                                "refresh_token": "refresh-first",
                            }),
                        )
                    },
                )
            },
            move |request| {
                if request.path != "/_matrix/client/v3/refresh" {
                    return None;
                }
                received.notify_one();
                hold.lock().unwrap().recv_timeout(WAIT).unwrap();
                Some((
                    200,
                    json!({
                        "access_token": "access-renewed",
                        "refresh_token": "refresh-renewed",
                    }),
                ))
            },
        )
        .await;
        let host = account.inner.host.clone();
        let refreshing = tokio::spawn(async move { active.client.refresh_access_token().await });
        tokio::time::timeout(WAIT, started.notified())
            .await
            .expect("the homeserver is renewing the session");
        refreshing.abort();
        let _ = refreshing.await;

        let mut shutting_down = tokio::spawn(async move { account.shutdown().await });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut shutting_down)
                .await
                .is_err(),
            "shutdown has to wait for the homeserver's answer"
        );
        answer.send(()).unwrap();
        tokio::time::timeout(WAIT, shutting_down)
            .await
            .expect("shutdown completes after renewal")
            .unwrap();
        let stored: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            tokens_of(&stored),
            (
                "access-renewed".to_owned(),
                Some("refresh-renewed".to_owned())
            )
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The service worker's renewal of a token it found refused never renews
    /// twice: one asked while another renewal is under way waits for it,
    /// and one asked once it ended finds the token replaced and sends
    /// nothing. Between its look at the token and the refresh lock nothing
    /// else runs (no await), so no renewal can end in between.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_media_renewal_never_renews_a_token_already_replaced() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let started = Arc::new(tokio::sync::Notify::new());
        let received = started.clone();
        let renewals = Arc::new(AtomicUsize::new(0));
        let counted = renewals.clone();
        let (answer, hold) = std::sync::mpsc::channel();
        let hold = Mutex::new(hold);
        let (account, active, dir, _) = signed_in_asking(
            |request| {
                (request.method == "POST" && request.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "device_id": "DEVICE",
                                "access_token": "access-first",
                                "refresh_token": "refresh-first",
                            }),
                        )
                    },
                )
            },
            move |request| {
                if request.path != "/_matrix/client/v3/refresh" {
                    return None;
                }
                let renewal = counted.fetch_add(1, Ordering::SeqCst);
                if renewal == 0 {
                    received.notify_one();
                    hold.lock().unwrap().recv_timeout(WAIT).unwrap();
                }
                Some((
                    200,
                    json!({
                        "access_token": format!("access-{renewal}"),
                        "refresh_token": format!("refresh-{renewal}"),
                    }),
                ))
            },
        )
        .await;
        let client = active.client.clone();
        let refreshing = tokio::spawn(async move { client.refresh_access_token().await });
        tokio::time::timeout(WAIT, started.notified())
            .await
            .expect("the homeserver is renewing the session");

        // Asked while the renewal is under way: it waits for that one.
        let during = tokio::spawn(account.renew_media_session(None, "access-first".to_owned()));
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert!(!during.is_finished(), "it waits for the renewal under way");
        answer.send(()).unwrap();
        refreshing.await.unwrap().expect("renewed");
        tokio::time::timeout(WAIT, during)
            .await
            .expect("it ends with the renewal")
            .unwrap()
            .expect("the media session is handed the new token");
        assert_eq!(active.client.access_token().as_deref(), Some("access-0"));

        // Asked after it, for the token it replaced: nothing is sent.
        account
            .renew_media_session(None, "access-first".to_owned())
            .await
            .expect("the media session is handed the new token");
        assert_eq!(renewals.load(Ordering::SeqCst), 1, "renewed once");
        assert_eq!(active.client.access_token().as_deref(), Some("access-0"));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Before the process is ended from outside (Android's restart), a
    /// renewal under way is stored, and no other renewal goes out after it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_renewals_stores_the_one_under_way_and_starts_none() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        use futures_util::FutureExt;
        let started = Arc::new(tokio::sync::Notify::new());
        let received = started.clone();
        let renewals = Arc::new(AtomicUsize::new(0));
        let counted = renewals.clone();
        let (answer, hold) = std::sync::mpsc::channel();
        let hold = Mutex::new(hold);
        let (account, active, dir, _) = signed_in_asking(
            |request| {
                (request.method == "POST" && request.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "device_id": "DEVICE",
                                "access_token": "access-first",
                                "refresh_token": "refresh-first",
                            }),
                        )
                    },
                )
            },
            move |request| {
                if request.path != "/_matrix/client/v3/refresh" {
                    return None;
                }
                if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                    received.notify_one();
                    hold.lock().unwrap().recv_timeout(WAIT).unwrap();
                }
                Some((
                    200,
                    json!({
                        "access_token": "access-renewed",
                        "refresh_token": "refresh-renewed",
                    }),
                ))
            },
        )
        .await;
        let host = account.inner.host.clone();
        let client = active.client.clone();
        let refreshing = tokio::spawn(async move { client.refresh_access_token().await });
        tokio::time::timeout(WAIT, started.notified())
            .await
            .expect("the homeserver is renewing the session");

        // A host asks whether one is under way without a thread of the
        // backend's (`dirac_host_tauri::close_renewals`).
        assert!(account.close_renewals().now_or_never().is_none());
        let closer = account.clone();
        let mut closing = tokio::spawn(async move { closer.close_renewals().await });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut closing)
                .await
                .is_err(),
            "closing has to wait for the homeserver's answer"
        );
        answer.send(()).unwrap();
        tokio::time::timeout(WAIT, closing)
            .await
            .expect("closing ends once the renewal is stored")
            .unwrap();
        refreshing
            .await
            .unwrap()
            .expect("the renewal under way went through");
        let stored: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            tokens_of(&stored),
            (
                "access-renewed".to_owned(),
                Some("refresh-renewed".to_owned())
            )
        );

        active
            .client
            .refresh_access_token()
            .await
            .expect_err("no renewal starts once they are closed");
        assert_eq!(renewals.load(Ordering::SeqCst), 1);
        assert!(account.close_renewals().now_or_never().is_some());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The desktop app ending waits for a renewal under way to be stored,
    /// for as long as the renewal waits for its answer: longer than the two
    /// seconds its shutdown gets. A shorter patience gives up instead.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_app_ending_waits_for_a_slow_renewal_to_be_stored() {
        use futures_util::FutureExt;
        let started = Arc::new(tokio::sync::Notify::new());
        let received = started.clone();
        let (answer, hold) = std::sync::mpsc::channel();
        let hold = Mutex::new(hold);
        let (account, active, dir, _) = signed_in_asking(
            |request| {
                (request.method == "POST" && request.path == "/_matrix/client/v3/login").then(
                    || {
                        (
                            200,
                            json!({
                                "user_id": "@me:example.org",
                                "device_id": "DEVICE",
                                "access_token": "access-first",
                                "refresh_token": "refresh-first",
                            }),
                        )
                    },
                )
            },
            move |request| {
                if request.path != "/_matrix/client/v3/refresh" {
                    return None;
                }
                received.notify_one();
                hold.lock().unwrap().recv_timeout(WAIT).unwrap();
                Some((
                    200,
                    json!({
                        "access_token": "access-renewed",
                        "refresh_token": "refresh-renewed",
                    }),
                ))
            },
        )
        .await;
        let host = account.inner.host.clone();
        // A process of its own, which holds this account alone.
        let process =
            std::env::temp_dir().join(format!("dirac-ending-{}", crate::util::random_id()));
        let backend = crate::Backend::start(Arc::new(DirHost::new(&process, "Dirac test")))
            .await
            .unwrap();
        backend
            .inner
            .accounts
            .lock()
            .unwrap()
            .insert("slot".to_owned(), account.clone());
        assert!(
            backend.renewals_ended().now_or_never().is_some(),
            "nothing to wait for with no renewal under way"
        );
        let beginning = backend.clone();
        let began = tokio::spawn(async move { beginning.renewal_began().await });
        tokio::task::yield_now().await;
        assert!(!began.is_finished(), "none has begun");
        let client = active.client.clone();
        let refreshing = tokio::spawn(async move { client.refresh_access_token().await });
        tokio::time::timeout(WAIT, started.notified())
            .await
            .expect("the homeserver is renewing the session");
        tokio::time::timeout(WAIT, began)
            .await
            .expect("the renewal under way is told of")
            .unwrap();
        // An app being suspended waits for it as well, and lets others start.
        let suspended = backend.clone();
        let slot = host.clone();
        let waiting = tokio::spawn(async move {
            suspended.renewals_ended().await;
            slot.load("session/slot").await.unwrap().unwrap()
        });

        assert!(
            !backend
                .close_renewals_within(std::time::Duration::from_millis(100))
                .await,
            "a patience shorter than the answer gives up"
        );
        let ending = backend.clone();
        let mut closing =
            tokio::spawn(
                async move { ending.close_renewals_within(crate::RENEWAL_PATIENCE).await },
            );
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        assert!(
            !closing.is_finished(),
            "the app waits past the short patience for the homeserver's answer"
        );
        assert!(!waiting.is_finished());
        answer.send(()).unwrap();
        assert!(
            tokio::time::timeout(WAIT, &mut closing)
                .await
                .expect("closing ends once the renewal is stored")
                .unwrap(),
            "the renewal was stored in time"
        );
        let suspended_with: StoredSession = serde_json::from_str(
            &tokio::time::timeout(WAIT, waiting)
                .await
                .expect("the wait ends once the renewal is stored")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(tokens_of(&suspended_with).0, "access-renewed");
        refreshing
            .await
            .unwrap()
            .expect("the renewal under way went through");
        let stored: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            tokens_of(&stored),
            (
                "access-renewed".to_owned(),
                Some("refresh-renewed".to_owned())
            )
        );
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&process);
    }

    /// The first login of the renewal tests below, with a refresh token.
    fn renewing_login(request: &fake::Received) -> Option<(u16, serde_json::Value)> {
        (request.method == "POST" && request.path == "/_matrix/client/v3/login").then(|| {
            (
                200,
                json!({
                    "user_id": "@me:example.org",
                    "device_id": "DEVICE",
                    "access_token": "access-first",
                    "refresh_token": "refresh-first",
                }),
            )
        })
    }

    /// A homeserver that cannot answer for now.
    fn busy() -> (u16, serde_json::Value) {
        (
            503,
            json!({ "errcode": "M_UNKNOWN", "error": "busy for now" }),
        )
    }

    /// A renewal the homeserver cannot answer for now is sent again, as the
    /// client's other requests are, and goes through once it can.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_renewal_the_homeserver_cannot_answer_for_now_is_sent_again() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let renewals = Arc::new(AtomicUsize::new(0));
        let counted = renewals.clone();
        let (account, active, dir, _) = signed_in_asking(renewing_login, move |request| {
            (request.path == "/_matrix/client/v3/refresh").then(|| {
                if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                    return busy();
                }
                (
                    200,
                    json!({
                        "access_token": "access-renewed",
                        "refresh_token": "refresh-renewed",
                    }),
                )
            })
        })
        .await;
        let host = account.inner.host.clone();
        tokio::time::timeout(WAIT, active.client.refresh_access_token())
            .await
            .expect("the renewal ends")
            .expect("the renewal went through once the homeserver could answer");
        assert_eq!(renewals.load(Ordering::SeqCst), 2);
        let stored: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            tokens_of(&stored),
            (
                "access-renewed".to_owned(),
                Some("refresh-renewed".to_owned())
            )
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The process about to be ended waits for the answer to a renewal
    /// already sent, but not for the renewal to be sent again after it: the
    /// app ending gives it one send's time (`RENEWAL_PATIENCE`), not the
    /// minutes a homeserver that cannot answer for now is asked again for.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_renewals_waits_for_the_send_under_way_and_sends_no_other() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let started = Arc::new(tokio::sync::Notify::new());
        let received = started.clone();
        let renewals = Arc::new(AtomicUsize::new(0));
        let counted = renewals.clone();
        let (answer, hold) = std::sync::mpsc::channel();
        let hold = Mutex::new(hold);
        let (account, active, dir, _) = signed_in_asking(renewing_login, move |request| {
            if request.path != "/_matrix/client/v3/refresh" {
                return None;
            }
            if counted.fetch_add(1, Ordering::SeqCst) == 0 {
                received.notify_one();
                hold.lock().unwrap().recv_timeout(WAIT).unwrap();
            }
            Some(busy())
        })
        .await;
        let host = account.inner.host.clone();
        let client = active.client.clone();
        let refreshing = tokio::spawn(async move { client.refresh_access_token().await });
        tokio::time::timeout(WAIT, started.notified())
            .await
            .expect("the homeserver is renewing the session");

        let closer = account.clone();
        let mut closing = tokio::spawn(async move { closer.close_renewals().await });
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(100), &mut closing)
                .await
                .is_err(),
            "closing has to wait for the homeserver's answer"
        );
        answer.send(()).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), closing)
            .await
            .expect("closing ends with the answer to the send under way")
            .unwrap();
        refreshing
            .await
            .unwrap()
            .expect_err("the homeserver could not answer");
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(
            renewals.load(Ordering::SeqCst),
            1,
            "sent again after closing"
        );
        let stored: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            tokens_of(&stored),
            ("access-first".to_owned(), Some("refresh-first".to_owned()))
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Renewals closed while a renewal waits to be sent again end it at once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn closing_renewals_ends_a_renewal_waiting_to_be_sent_again() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let renewals = Arc::new(AtomicUsize::new(0));
        let counted = renewals.clone();
        let (account, active, dir, _) = signed_in_asking(renewing_login, move |request| {
            (request.path == "/_matrix/client/v3/refresh").then(|| {
                counted.fetch_add(1, Ordering::SeqCst);
                // Asked to wait longer than the test does.
                (
                    429,
                    json!({
                        "errcode": "M_LIMIT_EXCEEDED",
                        "error": "too many",
                        "retry_after_ms": 600_000,
                    }),
                )
            })
        })
        .await;
        let client = active.client.clone();
        let refreshing = tokio::spawn(async move { client.refresh_access_token().await });
        let deadline = tokio::time::Instant::now() + WAIT;
        while renewals.load(Ordering::SeqCst) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "no renewal was sent"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(
            !refreshing.is_finished(),
            "the renewal waits to be sent again"
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), account.close_renewals())
            .await
            .expect("closing ends the wait");
        refreshing
            .await
            .unwrap()
            .expect_err("the homeserver did not renew the session");
        assert_eq!(renewals.load(Ordering::SeqCst), 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A session of `device` on `homeserver`, as this device stores one.
    fn stored_session(homeserver: &str, device: &str) -> StoredSession {
        StoredSession {
            homeserver: homeserver.to_owned(),
            auth: StoredAuth::Matrix(MatrixSession {
                meta: SessionMeta {
                    user_id: "@me:example.org".try_into().unwrap(),
                    device_id: device.into(),
                },
                tokens: SessionTokens {
                    access_token: format!("token-{device}"),
                    refresh_token: None,
                },
            }),
            stores: None,
            sign_in: None,
            staged: false,
            secrets: None,
            recovered_search: None,
        }
    }

    #[test]
    fn a_session_of_the_oauth_server_is_stored_whole() {
        use matrix_sdk::authentication::oauth::{ClientId, UserSession};

        let StoredAuth::Matrix(session) = stored_session("https://example.org", "QR").auth else {
            unreachable!()
        };
        let stored = StoredSession {
            auth: StoredAuth::OAuth(OAuthSession {
                client_id: ClientId::new("client".into()),
                user: UserSession {
                    meta: session.meta,
                    tokens: SessionTokens {
                        refresh_token: Some("renews".into()),
                        ..session.tokens
                    },
                },
            }),
            ..stored_session("https://example.org", "QR")
        };
        let json = serde_json::to_string(&stored).unwrap();
        let read: StoredSession = serde_json::from_str(&json).unwrap();
        let StoredAuth::OAuth(session) = &read.auth else {
            panic!("it is another kind of session now: {json}")
        };
        assert_eq!(session.client_id.as_str(), "client");
        assert_eq!(read.auth.meta().device_id, "QR");
        assert_eq!(read.auth.tokens().access_token, "token-QR");
        assert_eq!(read.auth.tokens().refresh_token.as_deref(), Some("renews"));
    }

    /// What a removal of the whole slot erases, once nothing runs it.
    async fn wipe_stored(host: &dyn Host, slot: &str) -> Result<bool> {
        erase(host, slot, &Cleanup::removal(), true).await
    }

    fn native_host() -> (Arc<dyn Host>, std::path::PathBuf) {
        let dir = std::env::temp_dir().join(format!("dirac-revoke-{}", random_id()));
        (Arc::new(DirHost::new(&dir, "Dirac test")), dir)
    }

    /// The removal of an account its homeserver deleted, finished after a
    /// stop (at the next start, by a backend that does not run it): nothing
    /// is asked of the homeserver, which ended the sessions, and nothing of
    /// them stays, those of the same user kept to end before included.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deleted_account_is_erased_without_a_word_to_the_homeserver() {
        let (homeserver, log) =
            fake::homeserver_logged(|_| (500, json!({ "errcode": "M_UNKNOWN", "error": "no" })))
                .await;
        let (host, dir) = native_host();
        let mut stored = stored_session(&homeserver, "DEVICE");
        stored.sign_in = Some("sign-in".to_owned());
        host.save("session/slot", &serde_json::to_string(&stored).unwrap())
            .await
            .unwrap();
        keep_unended(
            host.as_ref(),
            "slot",
            stored_session(&homeserver, "EARLIER"),
        )
        .await
        .unwrap();
        let cleanup = Cleanup {
            op: CleanupOp::Deleted,
            sign_in: Some("sign-in".to_owned()),
            stores: None,
            ends: Ends::Removed,
        };
        assert!(erase(host.as_ref(), "slot", &cleanup, true).await.unwrap());
        assert!(log.lock().unwrap().is_empty(), "{:?}", log.lock().unwrap());
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert_eq!(host.load("unended/slot").await.unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Deleting the stores has one limit for all of it: a deletion that
    /// never finishes fails in time, and the next removal finishes it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_deletion_of_the_stores_that_hangs_fails_in_time() {
        let dir = std::env::temp_dir().join(format!("dirac-hang-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        host.inner.save("session/slot", "{}").await.unwrap();
        host.hang_deleting(true);
        let started = std::time::Instant::now();
        let failed = tokio::time::timeout(
            STORES_DELETE_LIMIT + std::time::Duration::from_secs(5),
            wipe_stored(host.as_ref(), "slot"),
        )
        .await
        .expect("the removal ends");
        assert!(failed.is_err(), "the stores are not deleted yet");
        assert!(started.elapsed() < STORES_DELETE_LIMIT + std::time::Duration::from_secs(3));
        host.hang_deleting(false);
        wipe_stored(host.as_ref(), "slot").await.expect("finished");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_does_not_wait_on_a_homeserver_that_never_answers() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        // The app's own patience with it, and a logout it never answers
        // while the test runs.
        give_patience(&homeserver.url, REVOKE_PATIENCE);
        let _held = homeserver.hold_logouts();
        let (host, dir) = native_host();
        let stored = stored_session(&homeserver.url, "SILENT");
        host.save("session/slot", &serde_json::to_string(&stored).unwrap())
            .await
            .unwrap();
        let ended = tokio::time::timeout(WAIT, wipe_stored(host.as_ref(), "slot"))
            .await
            .expect("the removal goes on")
            .expect("wiped");
        assert!(!ended, "the user is told");
        // Gone on without the homeserver's answer, which never came.
        assert_eq!(homeserver.logouts_answered.load(Ordering::SeqCst), 0);
        assert!(
            has_unended(host.as_ref(), "slot").await,
            "tried again later"
        );
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_on_a_homeserver_never_reached_is_not_kept_to_end() {
        let (host, dir) = native_host();
        let off = stored_session("http://matrix.example.org", "CLEAR");
        host.save("session/slot", &serde_json::to_string(&off).unwrap())
            .await
            .unwrap();
        assert!(stored_never_reached(host.as_ref(), "slot").await);
        // A removal that stopped after deleting the session, and is
        // finished later, still says why.
        host.save(&never_reached_key("slot"), "1").await.unwrap();
        host.remove("session/slot").await.unwrap();
        assert!(stored_never_reached(host.as_ref(), "slot").await);
        assert!(!wipe_stored(host.as_ref(), "slot").await.expect("wiped"));
        assert!(
            !stored_never_reached(host.as_ref(), "slot").await,
            "done with it"
        );
        host.save("session/slot", &serde_json::to_string(&off).unwrap())
            .await
            .unwrap();
        let ended = wipe_stored(host.as_ref(), "slot").await.expect("wiped");
        assert!(!ended, "the user is told");
        assert!(
            !has_unended(host.as_ref(), "slot").await,
            "never tried again"
        );
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        // One recorded before: dropped, without asking anyone.
        host.save(
            &unended_key("slot"),
            &serde_json::to_string(&vec![off]).unwrap(),
        )
        .await
        .unwrap();
        assert!(end_unended(host.as_ref(), "slot").await);
        assert!(!has_unended(host.as_ref(), "slot").await);
        // A session on this device's own homeserver is kept as before.
        assert!(!never_reached("http://127.0.0.1:8008"));
        assert!(!never_reached("https://matrix.example.org"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_recorded_while_others_are_ended_is_kept() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (host, dir) = native_host();
        keep_unended(
            host.as_ref(),
            "slot",
            stored_session(&homeserver.url, "OLD"),
        )
        .await
        .unwrap();
        // The homeserver holds the logout until the new session is recorded,
        // and the end of the old one waits for it as long as that takes.
        let held = homeserver.hold_logouts();
        let ending = tokio::spawn({
            let host = host.clone();
            async move { end_unended(host.as_ref(), "slot").await }
        });
        homeserver.logout_arrived().await;
        // Recorded while the homeserver is asked: at once, and kept. Had the
        // recording waited for the homeserver's answer, it would still be
        // waiting when `WAIT` runs out.
        tokio::time::timeout(
            WAIT,
            keep_unended(
                host.as_ref(),
                "slot",
                stored_session(&homeserver.url, "NEW"),
            ),
        )
        .await
        .expect("recorded without waiting for the homeserver")
        .unwrap();
        assert_eq!(
            homeserver.logouts_answered.load(Ordering::SeqCst),
            0,
            "recorded while the homeserver was asked"
        );
        drop(held);
        let all_ended = tokio::time::timeout(WAIT, ending)
            .await
            .expect("the old session is ended once the homeserver answers")
            .unwrap();
        assert!(!all_ended, "one is left");
        let left: Vec<StoredSession> =
            serde_json::from_str(&host.load("unended/slot").await.unwrap().unwrap()).unwrap();
        assert_eq!(
            left.iter().map(session_device).collect::<Vec<_>>(),
            vec!["@me:example.org NEW".to_owned()]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_given_up_is_recorded_before_the_homeserver_is_asked() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        let session = stored_session(&homeserver.url, "EXTRA").auth;
        let held = homeserver.hold_logouts();
        let giving_up = tokio::spawn({
            let account = account.clone();
            let url = homeserver.url.clone();
            async move { account.inner.abandon_session(&url, session).await }
        });
        homeserver.logout_arrived().await;
        // The homeserver has been asked and has not answered: whatever
        // stops the app now, the session is ended later.
        let host = account.inner.host.clone();
        assert!(has_unended(host.as_ref(), "slot").await);
        assert_eq!(homeserver.logouts_answered.load(Ordering::SeqCst), 0);
        drop(held);
        let taken = tokio::time::timeout(WAIT, giving_up)
            .await
            .expect("given up once the homeserver answers")
            .unwrap();
        assert_eq!(taken, Abandoned::Ended, "the homeserver took it");
        assert!(!has_unended(host.as_ref(), "slot").await);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Where the stores of the slot's stored session are.
    async fn stored_location(host: &dyn Host) -> String {
        let json = host
            .load("session/slot")
            .await
            .unwrap()
            .expect("a stored session");
        let stored: StoredSession = serde_json::from_str(&json).unwrap();
        host.store_location("slot", stored.stores())
    }

    /// The SDK's stores at `location`, opened as a client opens them.
    async fn stores_at(homeserver: &str, location: &str) -> Client {
        Client::builder()
            .homeserver_url(homeserver)
            .sqlite_store(location, None)
            .build()
            .await
            .expect("the stores open")
    }

    /// Leaves stores in the slot as a login would, files and all.
    fn leave_stores(host: &dyn Host, stores: Stores<'_>) {
        let location = std::path::PathBuf::from(host.store_location("slot", stores));
        std::fs::create_dir_all(&location).unwrap();
        std::fs::write(location.join("matrix-sdk-state.sqlite3"), b"left").unwrap();
    }

    /// What the directory of the slot's stores holds, by name.
    fn slot_holds(host: &dyn Host) -> Vec<String> {
        match std::fs::read_dir(host.store_location("slot", Stores::Legacy)) {
            Ok(entries) => entries
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => panic!("{error}"),
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_in_after_a_sign_out_opens_stores_of_its_own() {
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        let host = account.inner.host.clone();
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let first = stored_location(host.as_ref()).await;
        assert!(std::path::Path::new(&first).exists());

        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in again");
        let second = stored_location(host.as_ref()).await;
        assert_ne!(
            first, second,
            "the second login's stores are where none were"
        );
        assert!(
            !std::path::Path::new(&first).exists(),
            "the first login's are gone"
        );
        assert!(std::path::Path::new(&second).exists());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The stores of a session that goes are deleted only once nothing else
    /// holds its client: a task let go late, or a request under way, may
    /// still write to them, and a deletion meanwhile fails or leaves files.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_deletes_the_stores_once_nothing_holds_the_client() {
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        let host = account.inner.host.clone();
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let stores = stored_location(host.as_ref()).await;
        let held = match &*account.inner.phase.borrow() {
            Phase::Active(active) => active.client.clone(),
            _ => panic!("not signed in"),
        };
        let inner = account.inner.clone();
        let out = tokio::spawn(async move { inner.logout(&inner.bind(None)).await });
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(
            !out.is_finished(),
            "the sign-out finished while the client was held"
        );
        assert!(
            std::path::Path::new(&stores).exists(),
            "the stores went while the client was held"
        );
        // It writes to them meanwhile, as a task let go late would.
        held.state_store()
            .set_custom_value(b"dirac.test.late", b"late".to_vec())
            .await
            .expect("written while held");
        drop(held);
        let removed = tokio::time::timeout(std::time::Duration::from_secs(5), out)
            .await
            .expect("the sign-out went on once the client was let go")
            .unwrap()
            .expect("signed out");
        assert!(removed.session_ended);
        assert!(
            !std::path::Path::new(&stores).exists(),
            "the stores are left"
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A store of a login that is still open after that login signed out
    /// and the next one signed in touches nothing of the next one's stores:
    /// neither the connections it opens late nor its close.
    /// Windows does not delete a file that is open: there the sign-out does
    /// not finish while the store is open, and the slot is not used until
    /// it does (`a_slot_whose_leftovers_stay_is_not_used_until_they_go`).
    #[cfg(not(windows))]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_store_closed_late_leaves_the_next_logins_alone() {
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        let host = account.inner.host.clone();
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let first = stored_location(host.as_ref()).await;
        // The first login's stores, opened by the SDK and kept open past
        // the sign-out and the next sign-in.
        let late = stores_at(&homeserver.url, &first).await;
        late.state_store()
            .set_custom_value(b"late", b"first".to_vec())
            .await
            .unwrap();
        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in again");
        let second = stored_location(host.as_ref()).await;
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        active
            .client
            .state_store()
            .set_custom_value(b"kept", b"second".to_vec())
            .await
            .unwrap();

        // The late store reads, with connections it opens now (its pool
        // opens them as they are needed), writes, then closes. It never
        // reaches the second login's stores.
        let reads = futures_util::future::join_all(
            (0..32).map(|_| late.state_store().get_custom_value(b"kept")),
        )
        .await;
        for read in reads {
            assert!(
                !matches!(read, Ok(Some(ref value)) if value == b"second"),
                "the first login's store read the second's"
            );
        }
        let _ = late
            .state_store()
            .set_custom_value(b"late", b"again".to_vec())
            .await;
        drop(late);
        let read = async || {
            let reader = stores_at(&homeserver.url, &second).await;
            let store = reader.state_store();
            let late = store.get_custom_value(b"late").await;
            assert_eq!(late.expect("the stores are readable"), None);
            store
                .get_custom_value(b"kept")
                .await
                .expect("the stores are readable")
        };
        // Read afresh while the client still runs, for as long as the late
        // store may take to close, and once the client stopped.
        for _ in 0..20 {
            assert_eq!(read().await, Some(b"second".to_vec()));
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        drop(active);
        account.shutdown().await;
        assert_eq!(read().await, Some(b"second".to_vec()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Stores earlier logins left in a slot without a session go when the
    /// account starts, and before a login claims the slot.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn leftovers_of_a_slot_without_a_session_go_before_it_is_used() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host: Arc<dyn Host> = Arc::new(DirHost::new(&dir, "Dirac test"));
        // A login's, and those of a session from before each login had its
        // own.
        leave_stores(host.as_ref(), Stores::Login("login-earlier"));
        leave_stores(host.as_ref(), Stores::Legacy);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        drop(account.inner.lifecycle.lock().await);
        assert_eq!(slot_holds(host.as_ref()), Vec::<String>::new());
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);

        // Left while the account runs, as by a deletion that finished late.
        leave_stores(host.as_ref(), Stores::Login("login-later"));
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let json = host.load("session/slot").await.unwrap().unwrap();
        let stored: StoredSession = serde_json::from_str(&json).unwrap();
        assert_eq!(slot_holds(host.as_ref()), vec![stored.stores.unwrap()]);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A slot whose leftovers cannot be deleted, at the start or after a
    /// login that failed, is shown unfinished rather than offered to a
    /// login, takes none, and is cleared at the next start.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_slot_whose_leftovers_stay_is_not_used_until_they_go() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let refused = async |account: &AccountBackend| {
            let summary = account.current_summary();
            assert_eq!(summary.phase, AccountPhase::Failed);
            assert_eq!(summary.attention, Some(Attention::TeardownUnfinished));
            let logins = homeserver.logins.load(Ordering::SeqCst);
            account
                .inner
                .login_password(password(&homeserver.url))
                .await
                .expect_err("the slot is not free yet");
            assert_eq!(homeserver.logins.load(Ordering::SeqCst), logins);
        };
        let restarted = async || {
            let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
            drop(account.inner.lifecycle.lock().await);
            account
        };

        // At the start.
        leave_stores(host.as_ref(), Stores::Login("login-earlier"));
        host.fail_deleting(true);
        let account = restarted().await;
        refused(&account).await;
        account.shutdown().await;
        host.fail_deleting(false);
        let account = restarted().await;
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert_eq!(slot_holds(host.as_ref()), Vec::<String>::new());

        // After a login that failed once its stores were made: its session
        // was stored as not started, and could not be stored as started.
        host.fail_saving_after(Some("session/"), 1);
        host.fail_deleting(true);
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect_err("the session cannot be stored");
        assert_eq!(
            slot_holds(host.as_ref()).len(),
            1,
            "{:?}",
            slot_holds(host.as_ref())
        );
        host.fail_saving(None);
        refused(&account).await;
        account.shutdown().await;
        host.fail_deleting(false);
        let account = restarted().await;
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert_eq!(slot_holds(host.as_ref()), Vec::<String>::new());
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("the slot is free again");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A backend that cannot prove it runs its slot alone deletes no stores
    /// but those of its own logins, at the start, at a login, after one that
    /// failed, at sign-out and at removal: what else it finds in the slot may
    /// be the stores of a login another backend is making there, before that
    /// one stored its session. A backend that runs alone deletes them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_backend_that_may_not_be_alone_deletes_only_its_own_stores() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        host.share_slots(true);
        let held = || {
            let mut held = slot_holds(host.as_ref());
            held.sort();
            held
        };
        // Another backend's login, its session not stored yet, and stores of
        // a session from before each login had its own.
        leave_stores(host.as_ref(), Stores::Login("login-other"));
        leave_stores(host.as_ref(), Stores::Legacy);
        let others = held();
        assert_eq!(others.len(), 2);

        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        drop(account.inner.lifecycle.lock().await);
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert_eq!(held(), others, "the start deleted another's stores");

        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let own = stored_location(host.as_ref()).await;
        assert!(std::path::Path::new(&own).exists());
        assert_eq!(held().len(), others.len() + 1, "{:?}", held());
        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        assert!(!std::path::Path::new(&own).exists(), "its own stay");
        assert_eq!(held(), others, "the sign-out deleted another's stores");

        host.fail_saving_after(Some("session/"), 1);
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect_err("the session cannot be stored");
        host.fail_saving(None);
        assert_eq!(held(), others, "the failed login left or took stores");

        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        account.inner.wipe().await.expect("removed");
        assert_eq!(held(), others, "the removal left or took stores");
        account.shutdown().await;

        host.share_slots(false);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        drop(account.inner.lifecycle.lock().await);
        assert_eq!(held(), Vec::<String>::new());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A session stored for one sign-in, on `homeserver`.
    fn session_of(homeserver: &str, sign_in: &str, staged: bool) -> StoredSession {
        StoredSession {
            stores: Some(Stores::name_for(sign_in)),
            sign_in: Some(sign_in.to_owned()),
            staged,
            recovered_search: None,
            ..stored_session(homeserver, &sign_in.to_ascii_uppercase())
        }
    }

    /// A login that stopped after the homeserver handed out its session and
    /// before it started on it leaves the session stored as not started:
    /// the next start ends it on the homeserver and deletes what it left,
    /// and never uses it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_login_stopped_before_it_started_is_ended_at_the_next_start() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (host, dir) = native_host();
        let staged = session_of(&homeserver.url, "staged", true);
        host.save("session/slot", &serde_json::to_string(&staged).unwrap())
            .await
            .unwrap();
        leave_stores(host.as_ref(), Stores::Login(&Stores::name_for("staged")));

        let (account, claims) = account_on(&homeserver.url, host.clone()).await;
        drop(account.inner.lifecycle.lock().await);
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 1);
        assert!(!has_unended(host.as_ref(), "slot").await);
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert_eq!(slot_holds(host.as_ref()), Vec::<String>::new());
        assert_eq!(account.current_summary().phase, AccountPhase::Pending);
        assert!(matches!(*account.inner.phase.borrow(), Phase::NoSession));
        assert_eq!(
            *claims.0.lock().unwrap(),
            ["cleanup slot FailedLogin", "release slot cleaned"]
        );
        assert_eq!(
            super::super::stored_cleanup(host.as_ref(), "slot")
                .await
                .unwrap(),
            None
        );
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-out is recorded before anything of it is undone. One that
    /// cannot be recorded changes nothing: the account runs on.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_that_cannot_be_recorded_changes_nothing() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let stored = host.load("session/slot").await.unwrap();

        host.fail_saving(Some("registry"));
        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect_err("not recorded");
        host.fail_saving(None);
        assert!(matches!(*account.inner.phase.borrow(), Phase::Active(_)));
        // Still shown signed in, as it is: nothing of it stopped.
        let shown = account.current_summary();
        assert_eq!(shown.phase, AccountPhase::Ready);
        assert_eq!(shown.attention, None);
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 0);
        assert_eq!(host.load("session/slot").await.unwrap(), stored);

        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 1);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Changes to an account's summary made at the same time all stay: the
    /// sync's own never takes back the "Ready" a login has just shown.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn changes_to_a_summary_made_at_once_all_stay() {
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host: Arc<dyn Host> = Arc::new(DirHost::new(&dir, "Dirac test"));
        let account = AccountBackend::new(host, "slot", Arc::new(Recorded::default()));
        drop(account.inner.lifecycle.lock().await);
        const EACH: u32 = 20_000;
        let writers: Vec<_> = (0..4)
            .map(|which| {
                let inner = account.inner.clone();
                std::thread::spawn(move || {
                    for _ in 0..EACH {
                        inner.update_summary(|s| {
                            if which % 2 == 0 {
                                s.order += 1;
                            } else {
                                s.unread.notifications += 1;
                            }
                        });
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().expect("wrote");
        }
        let shown = account.current_summary();
        assert_eq!(shown.order, 2 * EACH);
        assert_eq!(shown.unread.notifications, 2 * EACH);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Nothing an account stores for a sign-in brings it back once it was
    /// signed out: a token refreshed late does not store the session again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_signed_out_is_never_stored_again() {
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        let (client, sign_in, stores) = (
            active.client.clone(),
            active.sign_in.clone(),
            active.stores.clone(),
        );
        drop(active);
        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        let refused = account
            .inner
            .save_session(&client, &sign_in, stores.as_deref(), false)
            .await
            .expect_err("not stored again");
        assert_eq!(refused.code, ErrorCode::Cancelled);
        let host = account.inner.host.clone();
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A write of the session under way as a sign-out begins (a refreshed
    /// token being stored) lands before the sign-out erases the session,
    /// even when whatever asked for it stopped waiting, as a browser's
    /// write goes on once begun: once signed out, neither the session nor
    /// the media route's token is back.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_session_write_under_way_lands_before_a_sign_out_erases() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let Phase::Active(active) = account.inner.phase.borrow().clone() else {
            panic!("the account is not signed in");
        };
        let (client, sign_in, stores) = (
            active.client.clone(),
            active.sign_in.clone(),
            active.stores.clone(),
        );
        drop(active);
        assert!(host.media.lock().unwrap().contains_key("slot"));

        // A refreshed token being stored, held as it is written; whoever
        // asked stops waiting.
        let gate = host.gate_saving("session/");
        let inner = account.inner.clone();
        let refresh = tokio::spawn(async move {
            inner
                .store_session(&client, &sign_in, stores.as_deref(), false, true)
                .await
        });
        gate.arrived.notified().await;
        refresh.abort();

        let inner = account.inner.clone();
        let mut logout = tokio::spawn(async move { inner.logout(&inner.bind(None)).await });
        // The sign-out cannot erase the session while the write is held.
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(250), &mut logout)
                .await
                .is_err(),
            "signed out over a write under way"
        );
        gate.open.close();
        logout.await.unwrap().expect("signed out");

        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert!(!host.media.lock().unwrap().contains_key("slot"));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A stream runs on the session it was opened on, and ends once that
    /// session does: also when the account shows another sign-in straight
    /// after it, without a phase between them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stream_ends_with_its_session_even_when_another_follows_at_once() {
        let (account, _active, dir, _log) = signed_in(|_| None).await;
        let (_other, next, other_dir, _other_log) = signed_in(|_| None).await;
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        account.subscribe(
            &conn,
            7,
            dirac_protocol::Subscribe::SessionStream(Default::default()),
            None,
        );
        // Open: its first value arrived.
        let first = tokio::time::timeout(WAIT, received.recv())
            .await
            .expect("the stream sends its value");
        assert!(!matches!(first, Some(Down::End { .. })), "{first:?}");

        account.inner.phase.send_replace(Phase::Active(next));
        let ended = tokio::time::timeout(WAIT, async {
            loop {
                if let Some(Down::End { sub, error }) = received.recv().await {
                    break (sub, error);
                }
            }
        })
        .await
        .expect("the stream ends with its session");
        assert_eq!(ended.0, 7);
        assert_eq!(ended.1.code, ErrorCode::Cancelled);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&other_dir);
    }

    /// A cleanup deletes what its own sign-in stored, and nothing of a
    /// later one, nor anything a damaged record names.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_cleanup_touches_only_its_own_sign_in() {
        let dir = std::env::temp_dir().join(format!("dirac-revoke-{}", random_id()));
        let flaky = crate::host::flaky::FlakyHost::new(&dir);
        let host: Arc<dyn Host> = flaky.clone();
        host.set_media_session(
            "slot",
            Some("later"),
            Some(MediaSession {
                homeserver: "https://matrix.example.org".to_owned(),
                access_token: "later".to_owned(),
                sign_in: "later".to_owned(),
            }),
        )
        .await
        .unwrap();
        let later = session_of("https://matrix.example.org", "later", false);
        host.save("session/slot", &serde_json::to_string(&later).unwrap())
            .await
            .unwrap();
        leave_stores(host.as_ref(), Stores::Login(&Stores::name_for("earlier")));
        leave_stores(host.as_ref(), Stores::Login(&Stores::name_for("later")));
        let cleanup = |stores: &str| Cleanup {
            op: CleanupOp::SignOut,
            sign_in: Some("earlier".to_owned()),
            stores: Some(stores.to_owned()),
            ends: Ends::Freed,
        };

        // A name no sign-in makes names nothing.
        for name in ["", "login-", "login-../later", "slot", "login-LATER"] {
            erase(host.as_ref(), "slot", &cleanup(name), true)
                .await
                .expect("erased");
            assert_eq!(slot_holds(host.as_ref()).len(), 2, "{name}");
        }
        erase(
            host.as_ref(),
            "slot",
            &cleanup(&Stores::name_for("earlier")),
            true,
        )
        .await
        .expect("erased");
        assert_eq!(slot_holds(host.as_ref()), vec![Stores::name_for("later")]);
        assert_eq!(
            host.load("session/slot").await.unwrap(),
            Some(serde_json::to_string(&later).unwrap()),
            "the later sign-in's session stays"
        );
        assert_eq!(
            flaky
                .media
                .lock()
                .unwrap()
                .get("slot")
                .map(|(_, token)| token.as_str()),
            Some("later"),
            "and its media token"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A login that was never finished is forgotten at the start only once
    /// its stores are gone. Until then its slot stays, shown unfinished, and
    /// nothing starts on it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_unfinished_login_is_forgotten_only_once_its_stores_are_gone() {
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let slot = crate::app::AppBackend::load(host.clone())
            .await
            .unwrap()
            .app
            .begin_login(None)
            .await
            .unwrap();
        let left = std::path::PathBuf::from(host.store_location(&slot, Stores::Login("login-a")));
        std::fs::create_dir_all(&left).unwrap();
        let pending = crate::app::pending_key(&slot);

        host.fail_deleting(true);
        let backend = crate::Backend::start(host.clone()).await.unwrap();
        // Given time to try.
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert_eq!(backend.inner.app.slot_of(&pending), Some(slot.clone()));
        assert!(!backend.inner.accounts.lock().unwrap().contains_key(&slot));
        let listed = backend.inner.app.accounts();
        let listed = listed.iter().find(|s| s.slot == slot).unwrap();
        assert_eq!(listed.attention, Some(Attention::TeardownUnfinished));
        assert!(left.exists());
        backend.shutdown().await;
        drop(backend);

        host.fail_deleting(false);
        let backend = crate::Backend::start(host.clone()).await.unwrap();
        tokio::time::timeout(WAIT, async {
            while backend.inner.app.slot_of(&pending).is_some() {
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("forgotten");
        assert!(!left.exists());
        backend.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Signing out ends the commands still under way on the session: an
    /// identity reset waiting for the user's password stops, and its
    /// question is withdrawn.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_ends_an_identity_reset_waiting_on_the_user() {
        let (account, active, dir, _log) = signed_in(|received: &fake::Received| {
            match (received.method.as_str(), received.path.as_str()) {
                ("POST", "/_matrix/client/v3/keys/upload") => {
                    Some((200, json!({ "one_time_key_counts": {} })))
                }
                ("POST", "/_matrix/client/v3/keys/device_signing/upload") => Some((
                    401,
                    json!({
                        "flows": [{ "stages": ["m.login.password"] }],
                        "params": {},
                        "session": "reset",
                    }),
                )),
                ("GET", "/_matrix/client/v3/room_keys/version") => Some((
                    404,
                    json!({ "errcode": "M_NOT_FOUND", "error": "no backup" }),
                )),
                ("POST", "/_matrix/client/v3/logout") => Some((200, json!({}))),
                _ => None,
            }
        })
        .await;
        drop(active);
        let (sent, mut received) = tokio::sync::mpsc::unbounded_channel();
        let conn = Connection::new(Arc::new(move |down| {
            let _ = sent.send(down);
        }));
        account.request(
            &conn,
            1,
            dirac_protocol::Request::CryptoResetIdentity(
                dirac_protocol::crypto::ResetIdentityParams {
                    passphrase: None,
                    ..Default::default()
                },
            ),
            None,
            None,
        );
        let asked = tokio::time::timeout(WAIT, async {
            loop {
                match received.recv().await {
                    Some(Down::Ask { id, req: 1, .. }) => break id,
                    Some(Down::Res { id: 1, error, .. }) => {
                        panic!("the reset ended without asking: {error:?}")
                    }
                    Some(_) => {}
                    None => panic!("the connection went"),
                }
            }
        })
        .await
        .expect("the reset asks for the password");

        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        let (mut withdrawn, mut answer) = (false, None);
        tokio::time::timeout(WAIT, async {
            while !withdrawn || answer.is_none() {
                match received.recv().await {
                    Some(Down::Unask { id }) if id == asked => withdrawn = true,
                    Some(Down::Res { id: 1, error, .. }) => answer = Some(error),
                    Some(_) => {}
                    None => panic!("the connection went"),
                }
            }
        })
        .await
        .expect("the reset ends with the sign-out");
        let error = answer.unwrap().expect("the reset failed");
        assert_eq!(error.code, ErrorCode::Cancelled, "{error:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A command the device took while no one was signed in is refused,
    /// even when a sign-in starts before it runs: it never goes out as that
    /// sign-in.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_command_taken_with_no_session_never_runs_on_a_later_one() {
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        drop(account.inner.lifecycle.lock().await);
        let taken = account.inner.bind(None);
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let asker = crate::conn::Asker::new(Connection::new(Arc::new(|_| {})), 1);
        let refused = account
            .inner
            .dispatch(
                dirac_protocol::Request::ProfileSetDisplayName(
                    dirac_protocol::profile::SetDisplayNameParams {
                        display_name: "Someone else".to_owned(),
                    },
                ),
                &asker,
                &taken,
            )
            .await
            .expect_err("ran on the later session");
        assert_eq!(refused.code, ErrorCode::NotFound, "{refused:?}");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-out asked for one session never ends the session that
    /// followed it.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_of_one_session_never_ends_the_next() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let first = account.inner.bind(None);
        account
            .inner
            .logout(&account.inner.bind(None))
            .await
            .expect("signed out");
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in again");
        let logouts = homeserver.logouts.load(Ordering::SeqCst);
        let refused = account
            .inner
            .logout(&first)
            .await
            .expect_err("ended the next session");
        assert_eq!(refused.code, ErrorCode::Cancelled);
        assert!(matches!(*account.inner.phase.borrow(), Phase::Active(_)));
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), logouts);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// An account shows as signed in only once it takes commands: a view
    /// opened on that never meets "not logged in".
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_account_shows_signed_in_only_once_it_takes_commands() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        let gate = host.gate_media();
        let login = {
            let inner = account.inner.clone();
            let url = homeserver.url.clone();
            tokio::spawn(async move { inner.login_password(password(&url)).await })
        };
        gate.arrived.notified().await;
        assert_ne!(
            account.current_summary().phase,
            AccountPhase::Ready,
            "shown signed in before it takes commands"
        );
        gate.open.close();
        login.await.unwrap().expect("signed in");
        assert_eq!(account.current_summary().phase, AccountPhase::Ready);
        assert!(matches!(
            account.inner.bind(None),
            crate::account::Bound::Session(_)
        ));
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A removal that stopped after its session was deleted still knows
    /// the stores it has left to delete, also where the backend cannot
    /// tell it is alone on the slot.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_removal_stopped_after_its_session_went_still_deletes_its_stores() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        host.share_slots(true);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        let own = stored_location(host.as_ref()).await;

        host.fail_deleting(true);
        account.wipe().await.expect_err("the stores stay");
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert!(std::path::Path::new(&own).exists());
        account.shutdown().await;

        // The next start finishes it.
        host.fail_deleting(false);
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        drop(account.inner.lifecycle.lock().await);
        assert!(!std::path::Path::new(&own).exists(), "the stores stayed");
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A cleanup of an old sign-in, with a later one stored, deletes the
    /// old sign-in's stores alone: never the later one's, even under a name
    /// the cleanup holds, nor the slot's search index.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_old_sign_ins_cleanup_leaves_the_later_ones_stores_and_index() {
        let dir = std::env::temp_dir().join(format!("dirac-revoke-{}", random_id()));
        let flaky = crate::host::flaky::FlakyHost::new(&dir);
        let host: Arc<dyn Host> = flaky.clone();
        let later = session_of("http://127.0.0.1:9", "later", false);
        host.save("session/slot", &serde_json::to_string(&later).unwrap())
            .await
            .unwrap();
        let (old_name, later_name) = (Stores::name_for("old"), Stores::name_for("later"));
        leave_stores(host.as_ref(), Stores::Login(&old_name));
        leave_stores(host.as_ref(), Stores::Login(&later_name));
        let location =
            |name: &str| std::path::PathBuf::from(host.store_location("slot", Stores::Login(name)));
        let of_old = |stores: &str| Cleanup {
            op: CleanupOp::SignOut,
            sign_in: Some("old".to_owned()),
            stores: Some(stores.to_owned()),
            ends: Ends::Freed,
        };

        erase(host.as_ref(), "slot", &of_old(&later_name), false)
            .await
            .unwrap();
        assert!(location(&later_name).exists(), "the later stores went");
        erase(host.as_ref(), "slot", &of_old(&old_name), false)
            .await
            .unwrap();
        assert!(!location(&old_name).exists());
        assert!(location(&later_name).exists());
        assert_eq!(*flaky.deletions.lock().unwrap(), ["sign-in"]);
        assert_eq!(
            host.load("session/slot").await.unwrap(),
            Some(serde_json::to_string(&later).unwrap())
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What a write stopped part way left (a crash between writing a file
    /// and renaming it) goes with the sign-out: no token of any session
    /// stays on the device.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_write_stopped_part_way_leaves_no_token_behind() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (host, dir) = native_host();
        let values = dir.join("values");
        let recorded = session_of(&homeserver.url, "recorded", false);
        host.save("session/slot", &serde_json::to_string(&recorded).unwrap())
            .await
            .unwrap();
        // A newer write of another sign-in, and sessions to end, neither
        // renamed into place.
        let unsaved = session_of(&homeserver.url, "unsaved", false);
        std::fs::write(
            values.join("session_slot.tmp"),
            serde_json::to_string(&unsaved).unwrap(),
        )
        .unwrap();
        let owed = stored_session(&homeserver.url, "OWED");
        std::fs::write(
            values.join("unended_slot.tmp"),
            serde_json::to_string(&[&owed]).unwrap(),
        )
        .unwrap();

        assert!(wipe_stored(host.as_ref(), "slot").await.unwrap());
        assert!(end_unended(host.as_ref(), "slot").await);
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 3);
        for entry in std::fs::read_dir(&values).unwrap() {
            let path = entry.unwrap().path();
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            for token in ["token-RECORDED", "token-UNSAVED", "token-OWED"] {
                assert!(!text.contains(token), "{} holds {token}", path.display());
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-out on a homeserver that never answers ends in time, and the
    /// session is kept to end later.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_on_a_homeserver_that_never_answers_ends_in_time() {
        let homeserver = counting_homeserver().await;
        let (account, _claims, dir) = test_account(&homeserver.url).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        give_patience(&homeserver.url, std::time::Duration::from_secs(1));
        let _held = homeserver.hold_logouts();
        let removed = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            account.inner.logout(&account.inner.bind(None)),
        )
        .await
        .expect("the sign-out waited on the homeserver")
        .expect("signed out here");
        assert!(!removed.session_ended);
        assert!(has_unended(account.inner.host.as_ref(), "slot").await);
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-out finished again after it stopped keeps the newer tokens an
    /// earlier attempt recorded: the session's own may no longer work.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_sign_out_finished_again_keeps_the_newer_tokens() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let (host, dir) = native_host();
        let stored = session_of(&homeserver.url, "a", false);
        host.save("session/slot", &serde_json::to_string(&stored).unwrap())
            .await
            .unwrap();
        let mut newer = stored.clone();
        newer.auth.tokens_mut().access_token = "token-newer".to_owned();
        keep_unended(host.as_ref(), "slot", newer).await.unwrap();

        homeserver.logout_status.store(400, Ordering::SeqCst);
        let cleanup = Cleanup {
            op: CleanupOp::SignOut,
            sign_in: Some("a".to_owned()),
            stores: stored.stores.clone(),
            ends: Ends::Freed,
        };
        assert!(!erase(host.as_ref(), "slot", &cleanup, true).await.unwrap());
        let left = unended_of(host.load("unended/slot").await.unwrap());
        assert!(
            left.iter().any(|s| tokens_of(s).0 == "token-newer"),
            "the newer tokens were dropped"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A failed login whose cleanup cannot be recorded erases nothing: its
    /// session stays recorded as not started, and the next start ends it
    /// and deletes its stores.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failed_login_whose_cleanup_is_not_recorded_erases_nothing() {
        use std::sync::atomic::Ordering;
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host = crate::host::flaky::FlakyHost::new(&dir);
        let (account, claims) = account_on(&homeserver.url, host.clone()).await;
        host.fail_saving_after(Some("session/"), 1);
        claims.2.store(true, Ordering::SeqCst);
        let refused = account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect_err("the session cannot be stored");
        assert!(refused.message.contains(LOCAL_LEFT), "{}", refused.message);
        host.fail_saving(None);
        claims.2.store(false, Ordering::SeqCst);
        let left: StoredSession =
            serde_json::from_str(&host.load("session/slot").await.unwrap().expect("kept")).unwrap();
        assert!(left.staged, "kept as a login not started");
        let own = stored_location(host.as_ref()).await;
        assert!(std::path::Path::new(&own).exists());
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 0);
        account.shutdown().await;

        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        drop(account.inner.lifecycle.lock().await);
        assert_eq!(homeserver.logouts.load(Ordering::SeqCst), 1);
        assert_eq!(host.load("session/slot").await.unwrap(), None);
        assert!(!std::path::Path::new(&own).exists());
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The stores of one login of `slot` with what the SDK and the search
    /// index keep there, as files of those names.
    fn login_files(host: &dyn Host, slot: &str, name: Option<&str>) -> std::path::PathBuf {
        let dir = std::path::PathBuf::from(host.store_location(slot, Stores::named(name)));
        std::fs::create_dir_all(&dir).unwrap();
        for file in [
            "matrix-sdk-state.sqlite3",
            "matrix-sdk-event-cache.sqlite3",
            "matrix-sdk-media.sqlite3",
            "matrix-sdk-crypto.sqlite3",
            "matrix-sdk-crypto.sqlite3-wal",
        ] {
            std::fs::write(dir.join(file), "kept").unwrap();
        }
        dir
    }

    fn files_in(dir: &std::path::Path) -> Vec<String> {
        let mut files: Vec<String> = std::fs::read_dir(dir)
            .map(|entries| {
                entries
                    .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        files.sort();
        files
    }

    fn retired(stores: &str, user_id: &str, days_ago: u64) -> Retired {
        Retired {
            stores: Some(stores.to_owned()),
            user_id: user_id.to_owned(),
            device_id: Some(stores.to_ascii_uppercase()),
            homeserver: Some("https://example.org".to_owned()),
            retired_at: now_ms() - days_ago * 24 * 60 * 60 * 1000,
            keeps: RetiredKeeps::All,
            carry: None,
            unread_since: None,
            keys_from: None,
            takings: Default::default(),
        }
    }

    async fn recorded(host: &dyn Host, slot: &str) -> Option<RetiredLogins> {
        host.load(&retained_stores_key(slot))
            .await
            .unwrap()
            .map(|json| serde_json::from_str(&json).unwrap())
    }

    /// A login a "Log in again" replaced keeps only its keys, and the
    /// account's search index where that is, and its keys only a while.
    #[tokio::test]
    async fn a_replaced_login_keeps_only_its_keys_for_a_while() {
        let (host, dir) = native_host();
        let me = "@me:example.org";
        let old_name = Stores::name_for(&random_id());
        let old = login_files(host.as_ref(), "slot", Some(&old_name));
        std::fs::write(old.join("search.sqlite3"), "index").unwrap();
        std::fs::write(old.join("search.sqlite3-wal"), "index").unwrap();
        let stored = StoredSession {
            recovered_search: Some(RecoveredSearch {
                stores: Some(old_name.clone()),
                previous_owner: format!("{me} OLD"),
            }),
            ..session_of("https://example.org", &random_id(), false)
        };
        let current = login_files(host.as_ref(), "slot", stored.stores.as_deref());
        let logins = RetiredLogins {
            logins: vec![retired(&old_name, me, 2)],
        };
        save_retired_logins(host.as_ref(), "slot", &logins)
            .await
            .unwrap();

        settle_retired(host.as_ref(), "slot", &stored, Some(&Default::default()))
            .await
            .unwrap();
        assert_eq!(
            files_in(&old),
            [
                "matrix-sdk-crypto.sqlite3",
                "matrix-sdk-crypto.sqlite3-wal",
                "search.sqlite3",
                "search.sqlite3-wal"
            ]
        );
        assert_eq!(files_in(&current).len(), 5, "the session's own stay whole");
        let kept = recorded(host.as_ref(), "slot").await.expect("listed");
        assert_eq!(kept.logins[0].keeps, RetiredKeeps::Keys);

        // The bound reached: the keys go, the account's index stays, and
        // stays listed for a removal to find.
        let mut expired = kept.clone();
        expired.logins[0].retired_at =
            now_ms() - u64::try_from(RETIRED_KEYS_KEPT.as_millis()).unwrap() - 1;
        save_retired_logins(host.as_ref(), "slot", &expired)
            .await
            .unwrap();
        settle_retired(host.as_ref(), "slot", &stored, Some(&Default::default()))
            .await
            .unwrap();
        assert_eq!(files_in(&old), ["search.sqlite3", "search.sqlite3-wal"]);
        let kept = recorded(host.as_ref(), "slot").await.expect("listed");
        assert_eq!(kept.logins.len(), 1);
        assert_eq!(kept.logins[0].keeps, RetiredKeeps::Search);
        // Settled: a later start changes nothing.
        settle_retired(host.as_ref(), "slot", &stored, Some(&Default::default()))
            .await
            .unwrap();
        assert_eq!(recorded(host.as_ref(), "slot").await, Some(kept));
        assert_eq!(files_in(&old), ["search.sqlite3", "search.sqlite3-wal"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The bound holds while the account runs: a replaced login's keys go
    /// when their time is up, not at the next start.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn replaced_keys_go_when_their_time_is_up_while_the_account_runs() {
        let homeserver = counting_homeserver().await;
        let dir = std::env::temp_dir().join(format!("dirac-lifecycle-{}", random_id()));
        let host: Arc<dyn Host> = Arc::new(DirHost::new(&dir, "Dirac test"));
        let old_name = Stores::name_for(&random_id());
        let old = login_files(host.as_ref(), "slot", Some(&old_name));
        let mut login = retired(&old_name, "@me:example.org", 0);
        login.keeps = RetiredKeeps::Keys;
        login.retired_at = now_ms() - u64::try_from(RETIRED_KEYS_KEPT.as_millis()).unwrap() + 350;
        let time_up = login.retired_at + u64::try_from(RETIRED_KEYS_KEPT.as_millis()).unwrap();
        save_retired_logins(
            host.as_ref(),
            "slot",
            &RetiredLogins {
                logins: vec![login],
            },
        )
        .await
        .unwrap();
        let (account, _claims) = account_on(&homeserver.url, host.clone()).await;
        account
            .inner
            .login_password(password(&homeserver.url))
            .await
            .expect("signed in");
        // Kept until the time is up: gone, they were looked for after it.
        // (How soon the login is done depends on the machine; this holds
        // however long it took.)
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            let kept = old.join("matrix-sdk-crypto.sqlite3").exists();
            let looked_at = now_ms();
            if !kept {
                assert!(looked_at >= time_up, "kept until the time is up");
                break;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "the keys outlived their time while the account ran"
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        // The record is written once the files are gone.
        while recorded(host.as_ref(), "slot").await.is_some() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the record outlived the keys"
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A carry takes keys only from a replaced login of this exact user on
    /// this homeserver that keeps its keys, in time, never from the stores
    /// the session runs on, and the latest first.
    #[tokio::test]
    async fn a_carry_takes_keys_only_from_the_users_replaced_logins_in_time() {
        let (host, dir) = native_host();
        let me = "@me:example.org";
        let name = || Stores::name_for(&random_id());
        let keeping = |stores: &str, user_id: &str, days_ago: u64| Retired {
            keeps: RetiredKeeps::Keys,
            ..retired(stores, user_id, days_ago)
        };
        let (latest, older, current) = (name(), name(), name());
        // Its stores are still whole, for what it had not sent.
        let whole = name();
        let mut elsewhere = keeping(&name(), me, 1);
        elsewhere.homeserver = Some("https://other.example.org".to_owned());
        let mut unnamed = keeping(&name(), me, 1);
        unnamed.stores = Some("../elsewhere".to_owned());
        let logins = RetiredLogins {
            logins: vec![
                keeping(&older, me, 4),
                keeping(&name(), "@me:other.example.org", 1),
                elsewhere,
                retired(&whole, me, 1),
                Retired {
                    keeps: RetiredKeeps::Search,
                    ..retired(&name(), me, 1)
                },
                keeping(&current, me, 1),
                keeping(&name(), me, 31),
                unnamed,
                keeping(&latest, me, 2),
            ],
        };
        save_retired_logins(host.as_ref(), "slot", &logins)
            .await
            .unwrap();
        let found = retired_keys(
            host.as_ref(),
            "slot",
            me,
            "https://example.org",
            Some(&current),
        )
        .await
        .unwrap();
        let found: Vec<_> = found.iter().map(|login| login.stores.clone()).collect();
        assert_eq!(found, [Some(whole.clone()), Some(latest), Some(older)]);
        // Carried, the whole stores stay for what is in them.
        let carried = crate::account::carry::Journal {
            done: true,
            ..Default::default()
        };
        save_carry(host.as_ref(), "slot", Some(&whole), carried.clone())
            .await
            .unwrap();
        forget_retired_keys(host.as_ref(), "slot", Some(&whole))
            .await
            .unwrap();
        let listed = recorded(host.as_ref(), "slot").await.expect("listed");
        let login = (listed.logins.iter())
            .find(|login| login.stores.as_deref() == Some(&*whole))
            .expect("still listed");
        assert_eq!(login.keeps, RetiredKeeps::All);
        assert_eq!(login.carry, Some(carried));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A record of replaced logins that a later build wrote, with a field
    /// this build does not know and without one it does, still reads: its
    /// logins stay listed, each with its 30-day clock, and its carry with
    /// what it knows.
    #[tokio::test]
    async fn a_record_with_fields_added_or_missing_keeps_its_logins_and_their_time() {
        let (host, dir) = native_host();
        let me = "@me:example.org";
        let (first, second) = (
            Stores::name_for(&random_id()),
            Stores::name_for(&random_id()),
        );
        let mut carrying = Retired {
            keeps: RetiredKeeps::Keys,
            ..retired(&first, me, 4)
        };
        carrying.carry = Some(crate::account::carry::Journal {
            sign_in: "new-sign-in".to_owned(),
            passes: 2,
            imported: 7,
            ..Default::default()
        });
        let logins = RetiredLogins {
            logins: vec![carrying, retired(&second, me, 9)],
        };
        let mut json = serde_json::to_value(&logins).unwrap();
        json["shownAt"] = json!(1);
        json["logins"][0]["carry"]["skipped"] = json!(3);
        json["logins"][0]["carry"]
            .as_object_mut()
            .unwrap()
            .remove("unread");
        json["logins"][1]["label"] = json!("phone");
        host.save(&retained_stores_key("slot"), &json.to_string())
            .await
            .unwrap();
        let read = retired_logins(host.as_ref(), "slot", Some(me))
            .await
            .unwrap();
        assert_eq!(read, Some(logins));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The login a carry runs for is the stored session's only while it is
    /// that sign-in's and has started.
    #[tokio::test]
    async fn a_carry_runs_only_for_the_stored_sign_in() {
        let (host, dir) = native_host();
        let sign_in = random_id();
        let stored = session_of("https://example.org", &sign_in, false);
        let stores = stored.stores.clone();
        host.save("session/slot", &serde_json::to_string(&stored).unwrap())
            .await
            .unwrap();
        assert_eq!(
            stored_login(host.as_ref(), "slot", &sign_in).await.unwrap(),
            Some(("https://example.org".to_owned(), stores))
        );
        assert_eq!(
            stored_login(host.as_ref(), "slot", &random_id())
                .await
                .unwrap(),
            None
        );
        let staged = session_of("https://example.org", &sign_in, true);
        host.save("session/slot", &serde_json::to_string(&staged).unwrap())
            .await
            .unwrap();
        assert_eq!(
            stored_login(host.as_ref(), "slot", &sign_in).await.unwrap(),
            None
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// What a carry records goes through the slot's one writer, as a
    /// takeover's record does, and only to a login that keeps its keys; one
    /// whose keys are gone is not deleted again.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_carry_writes_the_record_through_the_slots_writer() {
        let (host, dir) = native_host();
        let me = "@me:example.org";
        let (kept, gone) = (
            Stores::name_for(&random_id()),
            Stores::name_for(&random_id()),
        );
        let gone_files = login_files(host.as_ref(), "slot", Some(&gone));
        let kept_files = login_files(host.as_ref(), "slot", Some(&kept));
        let logins = RetiredLogins {
            logins: vec![
                Retired {
                    keeps: RetiredKeeps::Keys,
                    ..retired(&kept, me, 1)
                },
                Retired {
                    keeps: RetiredKeeps::Search,
                    ..retired(&gone, me, 1)
                },
            ],
        };
        save_retired_logins(host.as_ref(), "slot", &logins)
            .await
            .unwrap();
        let journal = crate::account::carry::Journal {
            sign_in: "new".to_owned(),
            passes: 1,
            ..Default::default()
        };

        // One after the other: at once, the second could get the writer first.
        let writer = session_writer(host.as_ref(), "slot");
        let held = writer.lock().await;
        let saving = tokio::spawn({
            let (host, kept, journal) = (host.clone(), kept.clone(), journal.clone());
            async move { save_carry(host.as_ref(), "slot", Some(&kept), journal).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(!saving.is_finished(), "the carry wrote past the writer");
        drop(held);
        saving.await.unwrap().unwrap();

        let held = writer.lock().await;
        let forgetting = tokio::spawn({
            let (host, kept) = (host.clone(), kept.clone());
            async move { forget_retired_keys(host.as_ref(), "slot", Some(&kept)).await }
        });
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(
            !forgetting.is_finished() && kept_files.join("matrix-sdk-crypto.sqlite3").exists(),
            "the carry deleted keys past the writer"
        );
        drop(held);
        forgetting.await.unwrap().unwrap();
        assert!(!kept_files.join("matrix-sdk-crypto.sqlite3").exists());

        save_carry(host.as_ref(), "slot", Some(&gone), journal)
            .await
            .expect_err("its keys are gone");
        forget_retired_keys(host.as_ref(), "slot", Some(&gone))
            .await
            .unwrap();
        assert!(gone_files.join("matrix-sdk-crypto.sqlite3").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Replaced keys that are no longer on the device are not opened: that
    /// would make an empty store in their place.
    #[tokio::test]
    async fn replaced_keys_that_are_gone_are_not_made_anew() {
        let (host, dir) = native_host();
        let name = Stores::name_for(&random_id());
        let location = std::path::PathBuf::from(host.store_location("slot", Stores::Login(&name)));
        assert!(
            open_retired_keys(host.as_ref(), "slot", Some(&name))
                .await
                .unwrap()
                .is_none()
        );
        assert!(!location.join("matrix-sdk-crypto.sqlite3").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Keys are kept for the latest few replaced logins of the slot's own
    /// user alone: those of an older one, or another user's, go whole.
    #[tokio::test]
    async fn keys_are_kept_for_the_latest_logins_of_the_user_alone() {
        let (host, dir) = native_host();
        let me = "@me:example.org";
        let stored = session_of("https://example.org", &random_id(), false);
        let names: Vec<_> = (0..5).map(|_| Stores::name_for(&random_id())).collect();
        let dirs: Vec<_> = names
            .iter()
            .map(|name| login_files(host.as_ref(), "slot", Some(name)))
            .collect();
        let logins = RetiredLogins {
            logins: vec![
                retired(&names[0], me, 5),
                retired(&names[1], "@me:other.example.org", 1),
                retired(&names[2], me, 3),
                retired(&names[3], me, 4),
                retired(&names[4], me, 6),
            ],
        };
        save_retired_logins(host.as_ref(), "slot", &logins)
            .await
            .unwrap();
        settle_retired(host.as_ref(), "slot", &stored, Some(&Default::default()))
            .await
            .unwrap();
        let kept = recorded(host.as_ref(), "slot").await.expect("listed");
        let listed: Vec<_> = kept
            .logins
            .iter()
            .map(|login| (login.stores.clone().unwrap(), login.keeps))
            .collect();
        assert_eq!(
            listed,
            [
                (names[2].clone(), RetiredKeeps::Keys),
                (names[3].clone(), RetiredKeeps::Keys),
                (names[0].clone(), RetiredKeeps::Keys),
            ]
        );
        assert!(!dirs[1].exists(), "another user's keys are not kept");
        assert!(!dirs[4].exists(), "the oldest beyond the most kept go");
        for kept in [&dirs[0], &dirs[2], &dirs[3]] {
            assert_eq!(
                files_in(kept),
                ["matrix-sdk-crypto.sqlite3", "matrix-sdk-crypto.sqlite3-wal"]
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A sign-out or a removal of the account deletes what its replaced
    /// logins kept, also where the backend deletes only the stores it can
    /// name, and forgets them.
    #[tokio::test]
    async fn signing_out_deletes_what_replaced_logins_kept() {
        for ends in [Ends::Freed, Ends::Removed] {
            let dir = std::env::temp_dir().join(format!("dirac-retired-{}", random_id()));
            let host = crate::host::flaky::FlakyHost::new(&dir);
            host.share_slots(true);
            let me = "@me:example.org";
            let (name_a, name_b) = (
                Stores::name_for(&random_id()),
                Stores::name_for(&random_id()),
            );
            let stored = StoredSession {
                recovered_search: Some(RecoveredSearch {
                    stores: Some(name_a.clone()),
                    previous_owner: format!("{me} A"),
                }),
                ..session_of("https://example.org", &random_id(), false)
            };
            let json = serde_json::to_string(&stored).unwrap();
            host.save("session/slot", &json).await.unwrap();
            let current = login_files(host.as_ref(), "slot", stored.stores.as_deref());
            let a = login_files(host.as_ref(), "slot", Some(&name_a));
            let b = login_files(host.as_ref(), "slot", Some(&name_b));
            let logins = RetiredLogins {
                logins: vec![retired(&name_b, me, 1), retired(&name_a, me, 2)],
            };
            save_retired_logins(host.as_ref(), "slot", &logins)
                .await
                .unwrap();
            let cleanup = Cleanup {
                op: CleanupOp::SignOut,
                sign_in: stored.sign_in.clone(),
                stores: stored.stores.clone(),
                ends,
            };
            erase(host.as_ref(), "slot", &cleanup, false).await.unwrap();
            assert!(!current.exists(), "{ends:?}");
            assert!(!a.exists(), "{ends:?}: the search index's login");
            assert!(!b.exists(), "{ends:?}");
            assert_eq!(recorded(host.as_ref(), "slot").await, None, "{ends:?}");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// A mark from before replaced logins were listed lists those the
    /// slot's lineage names, kept from now on.
    #[tokio::test]
    async fn an_earlier_mark_lists_the_replaced_logins_of_the_lineage() {
        let (host, dir) = native_host();
        host.save(&retained_stores_key("slot"), "1").await.unwrap();
        let (old_sign_in, new_sign_in) = (random_id(), random_id());
        let lineage = RecoveryLineage {
            sign_in: new_sign_in.clone(),
            replaced: vec![old_sign_in.clone()],
        };
        host.save(
            &recovery_lineage_key("slot"),
            &serde_json::to_string(&lineage).unwrap(),
        )
        .await
        .unwrap();
        let old = login_files(host.as_ref(), "slot", Some(&Stores::name_for(&old_sign_in)));
        let stored = session_of("https://example.org", &new_sign_in, false);
        settle_retired(host.as_ref(), "slot", &stored, Some(&Default::default()))
            .await
            .unwrap();
        let kept = recorded(host.as_ref(), "slot").await.expect("listed");
        assert_eq!(kept.logins.len(), 1);
        assert_eq!(kept.logins[0].user_id, "@me:example.org");
        assert_eq!(kept.logins[0].keeps, RetiredKeeps::Keys);
        assert_eq!(
            files_in(&old),
            ["matrix-sdk-crypto.sqlite3", "matrix-sdk-crypto.sqlite3-wal"]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_the_unstable_sliding_sync_can_be_synced_with() {
        use SlidingSyncVersion::{Stable, Unstable};
        assert!(can_sync_with(&[Unstable]));
        assert!(can_sync_with(&[Stable, Unstable]));
        // The stable endpoint alone: a login would go through, and no room
        // list would ever come.
        assert!(!can_sync_with(&[Stable]));
        assert!(!can_sync_with(&[]));
    }
}
