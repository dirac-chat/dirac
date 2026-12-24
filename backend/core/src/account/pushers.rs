//! The account's pusher on its homeserver (see `crate::push`).
//!
//! One pusher per account and install, with this device's push token as
//! its `pushkey` and a random tag of the account's own in its `data`. It is
//! set when the account starts (a login, a restore) and whenever the token
//! changes, and deleted when the token goes and when the account signs
//! out. A start in the background, by a push, only looks whether it is
//! there, and sets it if it is not. `append` is set: two accounts of one
//! homeserver share the token, and without it the homeserver drops the
//! first account's pusher when the second sets its own.
//!
//! The tag is kept with the sign-in it belongs to (`push/<slot>`), so that a
//! push names the account however the process started, and a later sign-in
//! of the slot gets a tag of its own. Beside it the account keeps a journal
//! of every pusher it may have left on the homeserver, written before each
//! is set and cleared only once the homeserver confirmed its deletion, so
//! that a rotation or a clear that stops part way is finished later; and at
//! each reconcile it looks at the homeserver's own list for pushers of this
//! install's token or this account's tag that are no longer its own.
//!
//! Every request is bounded and made once; the task retries with a delay
//! that grows, spread at random, or as long as the homeserver asks. A
//! sign-out never waits on it.
//!
//! The gateway is Dirac's own: only a test build may name another
//! (`overrides_allowed`), and only the app's own IDs are taken as `app_id`.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use dirac_protocol::{
    BackendError, ErrorCode,
    push::{PushPlatform, PushState, PusherState, SetPushTokenParams},
};
use eyeball::SharedObservable;
use matrix_sdk::{
    Client,
    config::RequestConfig,
    ruma::{
        MilliSecondsSinceUnixEpoch,
        api::client::push::{
            Pusher as Listed, PusherIds, PusherInit, PusherKind, get_pushers, set_pusher,
        },
        push::{HttpPusherData, PushFormat},
    },
    sleep::sleep,
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
    host::Host,
    util::random_id,
};

/// What the account's pusher carries besides its tag: the same for every
/// account of the device.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    pub app_id: String,
    pub pushkey: String,
    pub url: String,
}

/// The longest `pushkey` the spec allows.
const PUSHKEY_MAX: usize = 512;

/// The path a push gateway's URL must have (the Push Gateway API).
const NOTIFY_PATH: &str = "/_matrix/push/v1/notify";

use crate::push::{APP_IDS, overrides_allowed};

impl Target {
    /// What `push.setToken` asks for, checked: None when the device has no
    /// token.
    pub(crate) fn from_params(params: &SetPushTokenParams) -> Result<Option<Self>> {
        Self::checked(params, overrides_allowed())
    }

    /// What the registry kept, as this build may use it: a gateway a test
    /// build named is not taken by a shipped one, which pushes through
    /// Dirac's own.
    pub(crate) fn restored(params: &SetPushTokenParams) -> Option<Self> {
        let allowed = overrides_allowed();
        let params = SetPushTokenParams {
            gateway: params.gateway.clone().filter(|_| allowed),
            ..params.clone()
        };
        Self::checked(&params, allowed).ok().flatten()
    }

    fn checked(params: &SetPushTokenParams, overrides: bool) -> Result<Option<Self>> {
        let PushPlatform::Fcm = params.platform;
        let known = APP_IDS.contains(&params.app_id.as_str());
        if !known && !(overrides && !params.app_id.is_empty() && params.app_id.len() <= 64) {
            return Err(BackendError::bad_request("not an app ID of Dirac's"));
        }
        let Some(token) = &params.token else {
            return Ok(None);
        };
        if token.is_empty() || token.len() > PUSHKEY_MAX {
            return Err(BackendError::bad_request(format!(
                "a push token has 1 to {PUSHKEY_MAX} bytes"
            )));
        }
        let url = match &params.gateway {
            None => crate::push::GATEWAY_URL.to_owned(),
            Some(_) if !overrides => {
                return Err(BackendError::bad_request(
                    "only a test build may name a push gateway",
                ));
            }
            Some(url) => {
                let parsed = url::Url::parse(url)
                    .map_err(|_| BackendError::bad_request("the gateway is not a URL"))?;
                if !matches!(parsed.scheme(), "https" | "http") || parsed.path() != NOTIFY_PATH {
                    return Err(BackendError::bad_request(format!(
                        "a gateway is an HTTP(S) URL with the path {NOTIFY_PATH}"
                    )));
                }
                url.clone()
            }
        };
        Ok(Some(Self {
            app_id: params.app_id.clone(),
            pushkey: token.clone(),
            url,
        }))
    }

    fn ids(&self) -> SetWith {
        SetWith {
            app_id: self.app_id.clone(),
            pushkey: self.pushkey.clone(),
        }
    }

    /// Whether `pusher`, as the homeserver lists it, is what `set` sets
    /// with `tag`.
    fn is_set_by(&self, pusher: &Listed, tag: &str) -> bool {
        let PusherKind::Http(data) = &pusher.kind else {
            return false;
        };
        pusher.ids.app_id == self.app_id
            && pusher.ids.pushkey == self.pushkey
            && data.url == self.url
            && data.format == Some(PushFormat::EventIdOnly)
            && data.data.get("tag").and_then(|t| t.as_str()) == Some(tag)
    }
}

/// The token every account's pusher carries now, as the accounts follow it.
pub(crate) type Token = watch::Sender<Option<Arc<Target>>>;

/// The key the account's tag is kept under.
pub(crate) fn record_key(slot: &str) -> String {
    format!("push/{slot}")
}

/// What the account keeps about its pusher.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    /// The sign-in the tag is for.
    pub sign_in: String,
    pub tag: String,
    /// What an earlier version kept: the pusher last set.
    #[serde(default, skip_serializing)]
    set: Option<SetWith>,
    /// Every pusher of this sign-in the homeserver may hold: written before
    /// one is set, and taken out once its deletion was confirmed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pushers: Vec<SetWith>,
}

impl Record {
    fn journal(&mut self) -> &mut Vec<SetWith> {
        if let Some(set) = self.set.take()
            && !self.pushers.contains(&set)
        {
            self.pushers.push(set);
        }
        &mut self.pushers
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetWith {
    pub app_id: String,
    pub pushkey: String,
}

fn new_tag() -> String {
    // About 120 random bits.
    format!("{}{}", random_id(), random_id())
}

/// The record kept for the slot, whatever sign-in it is for; None when it
/// keeps none, an error when what it keeps cannot be read.
pub(crate) async fn stored_record(host: &dyn Host, slot: &str) -> Result<Option<Record>> {
    let Some(json) = host
        .load(&record_key(slot))
        .await
        .context("reading the push tag")?
    else {
        return Ok(None);
    };
    serde_json::from_str(&json)
        .map(Some)
        .context("reading the push tag")
}

async fn store_record(host: &dyn Host, slot: &str, record: &Record) -> Result<()> {
    let json = serde_json::to_string(record).context("keeping the push tag")?;
    host.save(&record_key(slot), &json)
        .await
        .context("keeping the push tag")
}

/// The record of `sign_in`, made with a new tag when the slot keeps none
/// for it.
async fn record_for(host: &dyn Host, slot: &str, sign_in: &str) -> Result<Record> {
    if let Some(record) = stored_record(host, slot).await?
        && record.sign_in == sign_in
    {
        return Ok(record);
    }
    let record = Record {
        sign_in: sign_in.to_owned(),
        tag: new_tag(),
        set: None,
        pushers: Vec::new(),
    };
    store_record(host, slot, &record).await?;
    Ok(record)
}

/// The account's pusher, as Settings shows it.
pub(crate) struct Pusher {
    pub state: SharedObservable<PushState>,
    /// Held by the reconcile under way.
    turn: tokio::sync::Mutex<()>,
    /// Set once the account signs out: nothing sets a pusher after.
    ended: AtomicBool,
}

impl Default for Pusher {
    fn default() -> Self {
        Self {
            state: SharedObservable::new(PushState {
                pusher: PusherState::NoToken,
                error: None,
                changed_at: None,
                last_push_at: None,
            }),
            turn: Default::default(),
            ended: AtomicBool::new(false),
        }
    }
}

fn now() -> u64 {
    u64::from(MilliSecondsSinceUnixEpoch::now().0)
}

impl Pusher {
    fn show(&self, pusher: PusherState, error: Option<BackendError>) {
        self.state.update(|state| {
            state.pusher = pusher;
            state.error = error;
            if pusher != PusherState::Setting {
                state.changed_at = Some(now());
            }
        });
    }

    /// Notes that a push for the account arrived.
    pub(crate) fn pushed(&self) {
        self.state.update(|state| state.last_push_at = Some(now()));
    }
}

/// An error as it may be shown and logged: what was done, the status and
/// the Matrix error code, never the homeserver's own words, which may
/// quote the token or the tag.
fn quiet(error: &BackendError, what: &str) -> BackendError {
    let message = match &error.matrix {
        Some(matrix) => format!("{what}: HTTP {} {}", matrix.status, matrix.errcode),
        None => format!("{what}: {:?}", error.code),
    };
    BackendError {
        code: error.code,
        message,
        matrix: error.matrix.clone(),
    }
}

/// Whether a failure may pass if the same is asked again later: the
/// homeserver was not reached, was busy, or failed itself.
fn passing(error: &BackendError) -> bool {
    match error.code {
        ErrorCode::Network | ErrorCode::Timeout => true,
        ErrorCode::Matrix => error
            .matrix
            .as_ref()
            .is_some_and(|m| m.status == 429 || m.status >= 500),
        _ => false,
    }
}

/// How long a pusher that could not be set waits before it is tried again,
/// at first; doubled each time up to `RETRY_MAX`, and spread at random so
/// that several accounts do not ask together.
const RETRY_FIRST: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(3600);

/// How long one request about pushers may take.
const REQUEST_PATIENCE: Duration = Duration::from_secs(15);

fn request_config() -> RequestConfig {
    RequestConfig::new()
        .disable_retry()
        .timeout(REQUEST_PATIENCE)
}

/// `wait`, spread over its last half at random.
fn jittered(wait: Duration) -> Duration {
    let spread = wait.as_millis() as u64 / 2;
    let random = u64::from(MilliSecondsSinceUnixEpoch::now().0)
        .wrapping_mul(6364136223846793005)
        .rotate_left(17);
    wait - Duration::from_millis(if spread == 0 { 0 } else { random % spread })
}

/// What a reconcile came to.
enum Reconciled {
    Done,
    /// Some of it may pass later: try again after this long at the least.
    Again(Option<Duration>),
    /// Refused: tried again at the next start or change of token.
    Refused,
}

/// Keeps the account's pusher with the device's token, for as long as the
/// account runs: sets it now, again whenever the token changes, and again
/// after a while when something may pass later.
pub(super) async fn pusher_task(
    active: Arc<Active>,
    host: Arc<dyn Host>,
    slot: String,
    mut token: watch::Receiver<Option<Arc<Target>>>,
) {
    let mut wait = RETRY_FIRST;
    loop {
        let target = token.borrow_and_update().clone();
        let again = match reconcile(&active, host.as_ref(), &slot, target.as_deref()).await {
            Reconciled::Done | Reconciled::Refused => {
                wait = RETRY_FIRST;
                None
            }
            Reconciled::Again(asked) => {
                let after = jittered(wait).max(asked.unwrap_or_default());
                wait = (wait * 2).min(RETRY_MAX);
                Some(after)
            }
        };
        let changed = async {
            match again {
                Some(after) => {
                    tokio::select! {
                        changed = token.changed() => changed.is_ok(),
                        () = sleep(after) => true,
                    }
                }
                None => token.changed().await.is_ok(),
            }
        };
        if !changed.await || active.pusher.ended.load(Ordering::SeqCst) {
            return;
        }
    }
}

/// Makes the homeserver hold the pusher `target` asks for, with the
/// account's tag, and none other of this account's on this install; or
/// none at all without a target. What it comes to shows in the account's
/// push state.
async fn reconcile(
    active: &Active,
    host: &dyn Host,
    slot: &str,
    target: Option<&Target>,
) -> Reconciled {
    let _turn = active.pusher.turn.lock().await;
    if active.pusher.ended.load(Ordering::SeqCst) {
        return Reconciled::Done;
    }
    let failed = |error: BackendError, what: &str| {
        let shown = quiet(&error, what);
        tracing::warn!(error = %shown.message, "{what}");
        tracing::debug!(%error, "{what}");
        let again = passing(&error);
        active.pusher.show(PusherState::Failed, Some(shown));
        if again {
            Reconciled::Again(
                error
                    .matrix
                    .as_ref()
                    .and_then(|m| m.retry_after_ms)
                    .map(|ms| Duration::from_millis(ms.into())),
            )
        } else {
            Reconciled::Refused
        }
    };
    let Some(target) = target else {
        // Nothing is written for an account that never had a pusher.
        let mut record = match stored_record(host, slot).await {
            Ok(Some(record)) if record.sign_in == active.sign_in => record,
            Ok(_) => {
                active.pusher.show(PusherState::NoToken, None);
                return Reconciled::Done;
            }
            Err(error) => return failed(error, "could not read the push tag"),
        };
        if !record.journal().is_empty() {
            active.pusher.show(PusherState::Setting, None);
        }
        let mut left = Vec::new();
        for pusher in record.journal().clone() {
            if let Err(error) = delete(&active.client, &pusher).await {
                tracing::debug!(%error, "could not delete a pusher");
                left.push(pusher);
            }
        }
        // Those of this tag the journal lost track of.
        let strays = strays(&active.client, &record.tag, None).await;
        for pusher in strays {
            if delete(&active.client, &pusher).await.is_err() && !left.contains(&pusher) {
                left.push(pusher);
            }
        }
        *record.journal() = left.clone();
        // A push still on its way under the old tag names nobody now.
        if left.is_empty() {
            record.tag = new_tag();
        }
        if let Err(error) = store_record(host, slot, &record).await {
            return failed(error, "could not keep the push tag");
        }
        if !left.is_empty() {
            return failed(
                BackendError::new(ErrorCode::Network, "a pusher is left to delete"),
                "could not delete the pusher",
            );
        }
        active.pusher.show(PusherState::NoToken, None);
        return Reconciled::Done;
    };
    let mut record = match record_for(host, slot, &active.sign_in).await {
        Ok(record) => record,
        Err(error) => return failed(error, "could not keep the push tag"),
    };
    active.pusher.show(PusherState::Setting, None);
    // Journaled before it is asked for: a run that ends now still knows to
    // delete it.
    let now_set = target.ids();
    if !record.journal().contains(&now_set) {
        record.journal().push(now_set.clone());
        if let Err(error) = store_record(host, slot, &record).await {
            return failed(error, "could not keep the push tag");
        }
    }
    // Started by a push, whose pusher is there then: only looked at. Synapse
    // goes on from its newest event for a pusher set again, the same or not,
    // and leaves out the pushes it still owed (those the gateway could not
    // take, which it sends again later).
    let listed = if *active.background_now.borrow() {
        listed(&active.client).await
    } else {
        None
    };
    let stands = listed
        .iter()
        .flatten()
        .any(|pusher| target.is_set_by(pusher, &record.tag));
    if !stands && let Err(error) = set(&active.client, target, &record.tag).await {
        return failed(error, "the homeserver did not take the pusher");
    }
    // Those of earlier tokens, journaled or found on the homeserver: they
    // would push to an install that no longer listens.
    let mut left = vec![now_set.clone()];
    let mut stale: Vec<SetWith> = record
        .journal()
        .iter()
        .filter(|p| **p != now_set)
        .cloned()
        .collect();
    let found = match listed {
        Some(listed) if stands => strays_among(listed, &record.tag, Some(target)),
        // As it is since the set, which takes the place of one of the same
        // token.
        _ => strays(&active.client, &record.tag, Some(target)).await,
    };
    for stray in found {
        if !stale.contains(&stray) {
            stale.push(stray);
        }
    }
    let mut all_gone = true;
    for pusher in stale {
        if let Err(error) = delete(&active.client, &pusher).await {
            tracing::debug!(%error, "could not delete an earlier pusher");
            left.push(pusher);
            all_gone = false;
        }
    }
    *record.journal() = left;
    if let Err(error) = store_record(host, slot, &record).await {
        return failed(error, "could not keep the push tag");
    }
    active.pusher.show(PusherState::Set, None);
    if all_gone {
        Reconciled::Done
    } else {
        Reconciled::Again(None)
    }
}

/// Pushers on the homeserver that are this account's on this install but
/// not the one it wants: with this install's token (as `target` has it)
/// under another tag, an earlier sign-in's; or with this account's tag and
/// another token. Nothing when the list cannot be read.
async fn strays(client: &Client, tag: &str, target: Option<&Target>) -> Vec<SetWith> {
    strays_among(listed(client).await.unwrap_or_default(), tag, target)
}

/// The user's pushers as the homeserver lists them; None when it cannot say.
async fn listed(client: &Client) -> Option<Vec<Listed>> {
    client
        .send(get_pushers::v3::Request::new())
        .with_request_config(request_config())
        .await
        .ok()
        .map(|listed| listed.pushers)
}

/// [`strays`] in what the homeserver listed.
fn strays_among(listed: Vec<Listed>, tag: &str, target: Option<&Target>) -> Vec<SetWith> {
    listed
        .into_iter()
        .filter_map(|pusher| {
            let PusherKind::Http(data) = &pusher.kind else {
                return None;
            };
            let their_tag = data.data.get("tag").and_then(|t| t.as_str());
            let ids = SetWith {
                app_id: pusher.ids.app_id.clone(),
                pushkey: pusher.ids.pushkey.clone(),
            };
            let ours = match target {
                Some(target) => {
                    let same_token = ids.app_id == target.app_id && ids.pushkey == target.pushkey;
                    (same_token && their_tag != Some(tag))
                        || (their_tag == Some(tag) && !same_token)
                }
                None => their_tag == Some(tag),
            };
            ours.then_some(ids)
        })
        .collect()
}

async fn set(client: &Client, target: &Target, tag: &str) -> Result<()> {
    let mut data = HttpPusherData::new(target.url.clone());
    data.format = Some(PushFormat::EventIdOnly);
    data.data.insert("tag".to_owned(), tag.into());
    let pusher = PusherInit {
        ids: PusherIds::new(target.pushkey.clone(), target.app_id.clone()),
        kind: PusherKind::Http(data),
        app_display_name: "Dirac".to_owned(),
        device_display_name: client
            .device_id()
            .map(|d| d.to_string())
            .unwrap_or_else(|| "Dirac".to_owned()),
        profile_tag: None,
        lang: "en".to_owned(),
    };
    let mut request = set_pusher::v3::Request::post(pusher.into());
    if let set_pusher::v3::PusherAction::Post(data) = &mut request.action {
        data.append = true;
    }
    client
        .send(request)
        .with_request_config(request_config())
        .await
        .context("setting the pusher")?;
    Ok(())
}

async fn delete(client: &Client, set: &SetWith) -> Result<()> {
    client
        .send(set_pusher::v3::Request::delete(PusherIds::new(
            set.pushkey.clone(),
            set.app_id.clone(),
        )))
        .with_request_config(request_config())
        .await
        .context("deleting the pusher")?;
    Ok(())
}

/// How long a sign-out gives the homeserver to delete the pushers.
const DELETE_PATIENCE: Duration = Duration::from_secs(5);

/// Deletes the account's pushers as it signs out, while its session still
/// works, and sets none after; never waits on a reconcile under way, nor
/// past `DELETE_PATIENCE`. What is left goes with the session: the
/// homeserver drops a device's pushers with it (Synapse does), and an
/// earlier sign-in's that stayed is deleted by the next sign-in of the
/// account here.
pub(super) async fn sign_out(active: &Active, host: &dyn Host, slot: &str) {
    active.pusher.ended.store(true, Ordering::SeqCst);
    let Ok(Some(mut record)) = stored_record(host, slot).await else {
        return;
    };
    if record.sign_in != active.sign_in {
        return;
    }
    let pushers = record.journal().clone();
    let deleted = matrix_sdk::timeout::timeout(
        futures_util::future::join_all(pushers.iter().map(|p| delete(&active.client, p))),
        DELETE_PATIENCE,
    )
    .await;
    match deleted {
        Ok(results) if results.iter().all(Result::is_ok) => {}
        Ok(_) => tracing::warn!("the homeserver did not delete every pusher"),
        Err(_) => tracing::warn!("the homeserver did not delete the pushers in time"),
    }
}

impl Active {
    pub(super) async fn push_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut changes = self.pusher.state.subscribe();
        let mut last = changes.get();
        emitter.snap(&last);
        while let Some(state) = changes.next().await {
            if state != last {
                emitter.snap(&state);
                last = state;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(token: Option<&str>, gateway: Option<&str>) -> SetPushTokenParams {
        SetPushTokenParams {
            platform: PushPlatform::Fcm,
            app_id: "chat.dirac.dev".to_owned(),
            token: token.map(str::to_owned),
            gateway: gateway.map(str::to_owned),
        }
    }

    #[test]
    fn a_token_names_dirac_s_gateway_unless_a_test_build_names_its_own() {
        let target = Target::checked(&params(Some("token-1"), None), false)
            .unwrap()
            .unwrap();
        assert_eq!(target.url, crate::push::GATEWAY_URL);
        assert_eq!(target.pushkey, "token-1");
        assert_eq!(target.app_id, "chat.dirac.dev");
        let own = "http://127.0.0.1:8099/_matrix/push/v1/notify";
        let target = Target::checked(&params(Some("token-1"), Some(own)), true)
            .unwrap()
            .unwrap();
        assert_eq!(target.url, own);
    }

    /// A shipped build takes no gateway but Dirac's, and no app ID but the
    /// app's own, from the page or from what a test build kept.
    #[test]
    fn a_shipped_build_takes_only_dirac_s_gateway_and_app_ids() {
        let own = "https://push.example.org/_matrix/push/v1/notify";
        assert!(Target::checked(&params(Some("t"), Some(own)), false).is_err());
        let mut other = params(Some("t"), None);
        other.app_id = "org.example.app".to_owned();
        assert!(Target::checked(&other, false).is_err());
        assert!(Target::checked(&other, true).is_ok());
        // What a test build kept comes back with Dirac's gateway only where
        // overrides are not allowed.
        let restored = Target::restored(&params(Some("t"), Some(own))).unwrap();
        if overrides_allowed() {
            assert_eq!(restored.url, own);
        } else {
            assert_eq!(restored.url, crate::push::GATEWAY_URL);
        }
    }

    #[test]
    fn no_token_is_no_target() {
        assert_eq!(Target::checked(&params(None, None), false).unwrap(), None);
    }

    #[test]
    fn what_a_homeserver_would_refuse_is_refused_here() {
        for gateway in [
            "https://push.example.org/notify",
            "ftp://push.example.org/_matrix/push/v1/notify",
            "not a url",
        ] {
            assert!(Target::checked(&params(Some("t"), Some(gateway)), true).is_err());
        }
        assert!(Target::checked(&params(Some(""), None), false).is_err());
        assert!(Target::checked(&params(Some(&"x".repeat(513)), None), false).is_err());
        let mut long = params(Some("t"), None);
        long.app_id = "a".repeat(65);
        assert!(Target::checked(&long, true).is_err());
    }

    #[test]
    fn a_record_reads_back_and_takes_in_what_an_earlier_version_kept() {
        let record = Record {
            sign_in: "s1".to_owned(),
            tag: "t1".to_owned(),
            set: None,
            pushers: vec![SetWith {
                app_id: "chat.dirac".to_owned(),
                pushkey: "k".to_owned(),
            }],
        };
        let json = serde_json::to_string(&record).unwrap();
        assert_eq!(serde_json::from_str::<Record>(&json).unwrap(), record);
        let mut older: Record = serde_json::from_str(
            r#"{"signIn":"s1","tag":"t1","set":{"appId":"chat.dirac","pushkey":"k"}}"#,
        )
        .unwrap();
        assert_eq!(older.journal().clone(), record.pushers);
    }

    #[test]
    fn only_what_may_pass_is_tried_again() {
        assert!(passing(&BackendError::new(ErrorCode::Network, "down")));
        let mut refused = BackendError::new(ErrorCode::Matrix, "no");
        refused.matrix = Some(dirac_protocol::MatrixErrorInfo {
            errcode: "M_UNKNOWN".to_owned(),
            status: 400,
            retry_after_ms: None,
        });
        assert!(!passing(&refused));
        refused.matrix.as_mut().unwrap().status = 502;
        assert!(passing(&refused));
    }

    /// What is shown and logged of a refusal says what was done, the status
    /// and the code, never the homeserver's own words.
    #[test]
    fn a_refusal_is_shown_without_the_homeserver_s_words() {
        let mut error = BackendError::new(
            ErrorCode::Matrix,
            "setting the pusher: pushkey token-secret is not valid for tag abc",
        );
        error.matrix = Some(dirac_protocol::MatrixErrorInfo {
            errcode: "M_INVALID_PARAM".to_owned(),
            status: 400,
            retry_after_ms: None,
        });
        let shown = quiet(&error, "the homeserver did not take the pusher");
        assert!(!shown.message.contains("token-secret"), "{}", shown.message);
        assert!(shown.message.contains("400"));
        assert!(shown.message.contains("M_INVALID_PARAM"));
    }

    /// A push starts the app: its pusher is there, and is not set again,
    /// which would have the homeserver leave out the pushes it still owes.
    /// One the homeserver lost is set, and so is any when the app opens.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_start_by_a_push_leaves_a_pusher_that_stands_alone() {
        use crate::account::{
            AccountBackend,
            auth::tests::{Recorded, signed_in},
        };

        let held: Arc<std::sync::Mutex<Vec<serde_json::Value>>> = Default::default();
        let pushers = held.clone();
        let (account, _active, dir, log) = signed_in(move |received| {
            if received.path.ends_with("/pushers/set") {
                // One by its token, as homeservers keep them; without a kind
                // it goes.
                *pushers.lock().unwrap() = (!received.body["kind"].is_null())
                    .then(|| received.body.clone())
                    .into_iter()
                    .collect();
                Some((200, serde_json::json!({})))
            } else if received.path.ends_with("/pushers") {
                let listed = pushers.lock().unwrap().clone();
                Some((200, serde_json::json!({ "pushers": listed })))
            } else {
                None
            }
        })
        .await;
        let sets = || {
            let log = log.lock().unwrap();
            log.iter()
                .filter(|line| line.ends_with("/pushers/set"))
                .count()
        };
        let target = Target::checked(&params(Some("token-1"), None), false)
            .unwrap()
            .map(Arc::new);
        let until_set = async |account: &AccountBackend| {
            let active = account.inner.active().await.expect("signed in");
            let mut state = active.pusher.state.subscribe();
            tokio::time::timeout(Duration::from_secs(20), async {
                while state.get().pusher != PusherState::Set {
                    state.next().await.expect("the account runs");
                }
            })
            .await
            .expect("the pusher is set in time");
        };
        let mut account = account;
        account.set_push_target(target.clone());
        until_set(&account).await;
        assert_eq!(sets(), 1);

        for (background, before, expected) in [
            (true, "the pusher", 1),
            (true, "none", 2),
            (true, "one of another tag", 3),
            (false, "the pusher", 4),
        ] {
            account.shutdown().await;
            drop(account);
            match before {
                "none" => held.lock().unwrap().clear(),
                "one of another tag" => held.lock().unwrap()[0]["data"]["tag"] = "other".into(),
                _ => {}
            }
            let host = Arc::new(crate::host::native::DirHost::new(&dir, "Dirac test"));
            let claims = Arc::new(Recorded::default());
            account = AccountBackend::new_with(host, "slot", claims, background);
            account.set_push_target(target.clone());
            until_set(&account).await;
            assert_eq!(sets(), expected, "background {background}, {before}");
            let held = held.lock().unwrap();
            assert_eq!(held.len(), 1, "background {background}, {before}");
            assert_ne!(held[0]["data"]["tag"], "other");
        }

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn a_wait_is_spread_over_its_last_half() {
        for _ in 0..20 {
            let wait = jittered(Duration::from_secs(60));
            assert!(wait <= Duration::from_secs(60) && wait >= Duration::from_secs(30));
        }
    }
}
