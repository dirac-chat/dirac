//! The account's pusher on its homeserver (see `crate::push`).
//!
//! One pusher per account and install, with this device's push token as
//! its `pushkey` and a random tag of the account's own in its `data`. It is
//! set when the account starts (a login, a restore) and whenever the token
//! changes, and deleted when the token goes and when the account signs
//! out. `append` is set: two accounts of one homeserver share the token,
//! and without it the homeserver drops the first account's pusher when the
//! second sets its own.
//!
//! The tag is kept with the sign-in it belongs to (`push/<slot>`), so that a
//! push names the account however the process started, and a later sign-in
//! of the slot gets a tag of its own.

use std::{sync::Arc, time::Duration};

use dirac_protocol::{
    BackendError, ErrorCode,
    push::{PushPlatform, PushState, PusherState, SetPushTokenParams},
};
use eyeball::SharedObservable;
use matrix_sdk::{
    Client,
    ruma::{
        MilliSecondsSinceUnixEpoch,
        api::client::push::{PusherIds, PusherInit, PusherKind},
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

/// The longest `app_id` and `pushkey` the spec allows.
const APP_ID_MAX: usize = 64;
const PUSHKEY_MAX: usize = 512;

/// The path a push gateway's URL must have (the Push Gateway API).
const NOTIFY_PATH: &str = "/_matrix/push/v1/notify";

impl Target {
    /// What `push.setToken` asks for, checked: None when the device has no
    /// token.
    pub(crate) fn from_params(params: &SetPushTokenParams) -> Result<Option<Self>> {
        let PushPlatform::Fcm = params.platform;
        if params.app_id.is_empty() || params.app_id.len() > APP_ID_MAX {
            return Err(BackendError::bad_request(format!(
                "an app ID has 1 to {APP_ID_MAX} characters"
            )));
        }
        let Some(token) = &params.token else {
            return Ok(None);
        };
        if token.is_empty() || token.len() > PUSHKEY_MAX {
            return Err(BackendError::bad_request(format!(
                "a push token has 1 to {PUSHKEY_MAX} bytes"
            )));
        }
        let url = params
            .gateway
            .clone()
            .unwrap_or_else(|| crate::push::GATEWAY_URL.to_owned());
        let parsed = url::Url::parse(&url)
            .map_err(|_| BackendError::bad_request("the gateway is not a URL"))?;
        if !matches!(parsed.scheme(), "https" | "http") || parsed.path() != NOTIFY_PATH {
            return Err(BackendError::bad_request(format!(
                "a gateway is an HTTPS (or, for a test, HTTP) URL with the path {NOTIFY_PATH}"
            )));
        }
        Ok(Some(Self {
            app_id: params.app_id.clone(),
            pushkey: token.clone(),
            url,
        }))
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
    /// The pusher the homeserver last took, to delete once another token
    /// replaces it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub set: Option<SetWith>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SetWith {
    pub app_id: String,
    pub pushkey: String,
}

/// The record kept for the slot, whatever sign-in it is for.
pub(crate) async fn stored_record(host: &dyn Host, slot: &str) -> Option<Record> {
    let json = host.load(&record_key(slot)).await.ok()??;
    serde_json::from_str(&json).ok()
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
    if let Some(record) = stored_record(host, slot).await
        && record.sign_in == sign_in
    {
        return Ok(record);
    }
    let record = Record {
        sign_in: sign_in.to_owned(),
        // About 160 random bits.
        tag: format!("{}{}", random_id(), random_id()),
        set: None,
    };
    store_record(host, slot, &record).await?;
    Ok(record)
}

/// The account's pusher, as Settings shows it.
pub(crate) struct Pusher {
    pub state: SharedObservable<PushState>,
    /// Held by whoever changes the pusher; true once the account signs out,
    /// after which nothing sets it again.
    turn: tokio::sync::Mutex<bool>,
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
            turn: tokio::sync::Mutex::new(false),
        }
    }
}

fn now() -> u64 {
    u64::from(MilliSecondsSinceUnixEpoch::now().0)
}

impl Pusher {
    fn show(&self, pusher: PusherState, error: Option<BackendError>) {
        let mut state = self.state.get();
        state.pusher = pusher;
        state.error = error;
        if pusher != PusherState::Setting {
            state.changed_at = Some(now());
        }
        self.state.set(state);
    }

    /// Notes that a push for the account arrived.
    pub(crate) fn pushed(&self) {
        let mut state = self.state.get();
        state.last_push_at = Some(now());
        self.state.set(state);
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
/// at first; doubled each time up to `RETRY_MAX`.
const RETRY_FIRST: Duration = Duration::from_secs(30);
const RETRY_MAX: Duration = Duration::from_secs(3600);

/// Keeps the account's pusher with the device's token, for as long as the
/// account runs: sets it now, again whenever the token changes, and again
/// after a while when the homeserver could not be reached.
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
            Ok(()) => {
                wait = RETRY_FIRST;
                None
            }
            Err(error) if passing(&error) => {
                let after = wait;
                wait = (wait * 2).min(RETRY_MAX);
                Some(after)
            }
            Err(_) => None,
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
        if !changed.await {
            return;
        }
    }
}

/// Makes the homeserver hold the pusher `target` asks for, with the
/// account's tag, and none with an earlier token; or none at all without a
/// target. What it comes to shows in the account's push state.
async fn reconcile(
    active: &Active,
    host: &dyn Host,
    slot: &str,
    target: Option<&Target>,
) -> Result<()> {
    let ended = active.pusher.turn.lock().await;
    if *ended {
        return Ok(());
    }
    let Some(target) = target else {
        // Nothing is written for an account that never had a pusher.
        if let Some(mut record) = stored_record(host, slot)
            .await
            .filter(|record| record.sign_in == active.sign_in)
            && let Some(set) = record.set.take()
        {
            active.pusher.show(PusherState::Setting, None);
            if let Err(error) = delete(&active.client, &set).await {
                tracing::warn!(%error, "could not delete the pusher");
                active.pusher.show(PusherState::Failed, Some(error.clone()));
                return Err(error);
            }
            store_record(host, slot, &record).await?;
        }
        active.pusher.show(PusherState::NoToken, None);
        return Ok(());
    };
    let mut record = match record_for(host, slot, &active.sign_in).await {
        Ok(record) => record,
        Err(error) => {
            active.pusher.show(PusherState::Failed, Some(error.clone()));
            return Err(error);
        }
    };
    active.pusher.show(PusherState::Setting, None);
    if let Err(error) = set(&active.client, target, &record.tag).await {
        tracing::warn!(%error, "the homeserver did not take the pusher");
        active.pusher.show(PusherState::Failed, Some(error.clone()));
        return Err(error);
    }
    let now_set = SetWith {
        app_id: target.app_id.clone(),
        pushkey: target.pushkey.clone(),
    };
    // The pusher of the token this one replaces would push to an install
    // that no longer listens.
    if let Some(before) = record.set.as_ref().filter(|before| **before != now_set)
        && let Err(error) = delete(&active.client, before).await
    {
        tracing::warn!(%error, "could not delete the pusher of an earlier token");
    }
    record.set = Some(now_set);
    let stored = store_record(host, slot, &record).await;
    active.pusher.show(PusherState::Set, None);
    stored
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
    client
        .pusher()
        .set(pusher.into(), true)
        .await
        .context("setting the pusher")
}

async fn delete(client: &Client, set: &SetWith) -> Result<()> {
    client
        .pusher()
        .delete(PusherIds::new(set.pushkey.clone(), set.app_id.clone()))
        .await
        .context("deleting the pusher")
}

/// How long a sign-out waits for the homeserver to delete the pusher.
const DELETE_PATIENCE: Duration = Duration::from_secs(5);

/// Deletes the account's pusher as it signs out, while its session still
/// works, and sets none after. The homeserver drops a device's pushers
/// with its session in any case (Synapse does); this is for those that may
/// not, so a failure only shows in the log.
pub(super) async fn sign_out(active: &Active, host: &dyn Host, slot: &str) {
    let mut ended = active.pusher.turn.lock().await;
    *ended = true;
    let Some(record) = stored_record(host, slot).await else {
        return;
    };
    if record.sign_in != active.sign_in {
        return;
    }
    if let Some(set) = &record.set {
        match matrix_sdk::timeout::timeout(delete(&active.client, set), DELETE_PATIENCE).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => tracing::warn!(%error, "could not delete the pusher"),
            Err(_) => tracing::warn!("the homeserver did not delete the pusher in time"),
        }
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
        let target = Target::from_params(&params(Some("token-1"), None))
            .unwrap()
            .unwrap();
        assert_eq!(target.url, crate::push::GATEWAY_URL);
        assert_eq!(target.pushkey, "token-1");
        assert_eq!(target.app_id, "chat.dirac.dev");
        let own = "http://127.0.0.1:8099/_matrix/push/v1/notify";
        let target = Target::from_params(&params(Some("token-1"), Some(own)))
            .unwrap()
            .unwrap();
        assert_eq!(target.url, own);
    }

    #[test]
    fn no_token_is_no_target() {
        assert_eq!(Target::from_params(&params(None, None)).unwrap(), None);
    }

    #[test]
    fn what_a_homeserver_would_refuse_is_refused_here() {
        for gateway in [
            "https://push.example.org/notify",
            "ftp://push.example.org/_matrix/push/v1/notify",
            "not a url",
        ] {
            assert!(Target::from_params(&params(Some("t"), Some(gateway))).is_err());
        }
        assert!(Target::from_params(&params(Some(""), None)).is_err());
        assert!(Target::from_params(&params(Some(&"x".repeat(513)), None)).is_err());
        let mut long = params(Some("t"), None);
        long.app_id = "a".repeat(65);
        assert!(Target::from_params(&long).is_err());
    }

    #[test]
    fn a_record_reads_back() {
        let record = Record {
            sign_in: "s1".to_owned(),
            tag: "t1".to_owned(),
            set: Some(SetWith {
                app_id: "chat.dirac".to_owned(),
                pushkey: "k".to_owned(),
            }),
        };
        let json = serde_json::to_string(&record).unwrap();
        assert_eq!(serde_json::from_str::<Record>(&json).unwrap(), record);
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
}
