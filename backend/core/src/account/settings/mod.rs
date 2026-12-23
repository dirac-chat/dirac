//! The settings an account keeps for its user, in its account data.
//!
//! Nothing is asked of the homeserver for them: they come with the sync, and
//! what this device has seen of them is kept beside its session. A change is
//! written two seconds after the last one, with everything else this device
//! knows, so that whatever two devices wrote over each other comes back
//! (`doc`, `keeper`).

mod doc;
mod keeper;
#[cfg(test)]
mod tests;

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use dirac_protocol::{
    ErrorCode,
    settings::{
        AccountSettings, ChooseSettingsParams, OfferSettingsParams, SetSettingsParams,
        SettingsLock, SettingsOffered,
    },
};
use eyeball::SharedObservable;
use futures_util::{StreamExt, stream::FuturesUnordered};
use matrix_sdk::{
    BoxFuture, Client,
    event_handler::EventHandlerDropGuard,
    ruma::{
        api::client::config::set_global_account_data, events::AnyGlobalAccountDataEvent, serde::Raw,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, mpsc};

use self::{
    doc::{Doc, Kind},
    keeper::{Failure, Keeper, Record},
};
use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
    host::Host,
};

/// How long a sign-out waits for the last changes to reach the homeserver.
const FLUSH_PATIENCE: Duration = Duration::from_secs(2);

/// Where the settings this device knows of an account are kept, beside its
/// session: they outlast its stores.
pub(super) fn record_key(slot: &str) -> String {
    format!("settings/{slot}")
}

fn random() -> u64 {
    let bytes = matrix_sdk::ruma::TransactionId::new();
    first_bytes(bytes.as_str())
}

fn first_bytes(text: &str) -> u64 {
    let digest = Sha256::digest(text.as_bytes());
    u64::from_be_bytes(digest[..8].try_into().expect("eight bytes"))
}

/// Tells one content from another, however a homeserver writes it. Never 0.
fn print(content: &str) -> u64 {
    let text = match content.len() <= doc::MAX_EVENT {
        true => serde_json::from_str::<Value>(content).map(|content| doc::canonical(&content)),
        false => Ok(content.to_owned()),
    };
    first_bytes(text.as_deref().unwrap_or(content)).max(1)
}

/// What is stored, with whose it is.
#[derive(Deserialize)]
struct Stored {
    user: String,
    record: Record,
}

#[derive(Serialize)]
struct ToStore<'a> {
    user: &'a str,
    record: &'a Record,
}

/// One account's settings on this device.
pub(crate) struct Settings {
    keeper: Mutex<Keeper>,
    /// What the UI sees.
    shown: SharedObservable<AccountSettings>,
    /// Wakes the task after something the user did.
    changed: Notify,
    host: Arc<dyn Host>,
    key: String,
    user: String,
    /// What the host has; held through a write, so that the last one wins.
    stored: tokio::sync::Mutex<String>,
}

impl Settings {
    pub async fn load(host: Arc<dyn Host>, slot: &str, user: &str) -> Self {
        let key = record_key(slot);
        let stored = match host.load(&key).await {
            Ok(stored) => stored.unwrap_or_default(),
            Err(error) => {
                tracing::warn!(%error, "could not read the settings kept here");
                String::new()
            }
        };
        let record = serde_json::from_str::<Stored>(&stored)
            .ok()
            .filter(|stored| stored.user == user)
            .map(|stored| stored.record)
            .unwrap_or_default();
        let keeper = Keeper::new(record, doc::now(), random);
        Self {
            shown: SharedObservable::new(keeper.shown()),
            keeper: Mutex::new(keeper),
            changed: Notify::new(),
            host,
            key,
            user: user.to_owned(),
            stored: tokio::sync::Mutex::new(stored),
        }
    }

    /// Does something with the settings at the present time, and shows what
    /// came of it.
    fn with<R>(&self, act: impl FnOnce(&mut Keeper, u64) -> R) -> R {
        let mut keeper = self.keeper.lock().unwrap();
        let result = act(&mut keeper, doc::now());
        self.shown.set_if_not_eq(keeper.shown());
        result
    }

    /// What this device goes by now.
    pub fn current(&self) -> AccountSettings {
        self.shown.get()
    }

    /// Keeps what changed on this device.
    async fn store(&self) {
        let mut stored = self.stored.lock().await;
        let record = serde_json::to_string(&ToStore {
            user: &self.user,
            record: self.keeper.lock().unwrap().record(),
        });
        let Ok(record) = record else {
            tracing::error!("the settings kept here cannot be written");
            return;
        };
        if *stored == record {
            return;
        }
        match self.host.save(&self.key, &record).await {
            Ok(()) => *stored = record,
            Err(error) => tracing::warn!(%error, "could not store the settings kept here"),
        }
    }

    /// Something the user did: stored before it is answered, and written to
    /// the homeserver by the task.
    async fn act<R>(&self, act: impl FnOnce(&mut Keeper, u64) -> R) -> R {
        let result = self.with(act);
        self.changed.notify_one();
        self.store().await;
        result
    }

    /// Takes in what the homeserver has of an event.
    fn arrived(&self, kind: Kind, content: &str) {
        let print = print(content);
        self.with(|keeper, now| {
            let read = match kind {
                Kind::Private => sealed(content),
                _ => Doc::read(kind, content, now),
            };
            keeper.arrived(kind, read, print, now);
        });
    }

    /// Before the session ends: what still waits is written now, as far as
    /// that takes no longer than a moment.
    pub async fn flush(&self) {
        let kinds = self.with(Keeper::hurry);
        if kinds.is_empty() {
            return;
        }
        let mut shown = self.shown.subscribe_reset();
        self.changed.notify_one();
        let parts = || kinds.iter().flat_map(|kind| kind.parts());
        let written = async {
            while let Some(now) = shown.next().await
                && parts().any(|(part, ..)| now.part(*part).waiting)
            {}
        };
        if matrix_sdk::timeout::timeout(written, FLUSH_PATIENCE)
            .await
            .is_err()
        {
            tracing::warn!("the last changes of the settings did not reach the homeserver");
        }
    }
}

/// A private event: not opened yet.
fn sealed(content: &str) -> std::result::Result<Option<Doc>, SettingsLock> {
    match serde_json::from_str::<Value>(content) {
        Ok(Value::Object(content)) if !content.is_empty() => Err(SettingsLock::WaitingForKeys),
        _ => Ok(None),
    }
}

/// The settings among what the syncs bring, from before the first on.
pub(super) struct Listening {
    arrivals: mpsc::UnboundedReceiver<(Kind, String)>,
    _handler: EventHandlerDropGuard,
}

pub(super) fn listen(client: &Client) -> Listening {
    let (arrived, arrivals) = mpsc::unbounded_channel();
    // Raw: only the settings' own events are parsed for this.
    let handle = client.add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
        let event_type = raw.get_field::<String>("type").ok().flatten();
        if let Some(kind) = event_type.as_deref().and_then(Kind::from_type)
            && let Ok(Some(content)) = raw.get_field::<Box<RawValue>>("content")
        {
            let _ = arrived.send((kind, content.get().to_owned()));
        }
        async {}
    });
    Listening {
        arrivals,
        _handler: client.event_handler_drop_guard(handle),
    }
}

async fn put(client: &Client, kind: Kind, content: &Value) -> std::result::Result<(), Failure> {
    let (Some(user), Ok(raw)) = (client.user_id(), Raw::new(content)) else {
        return Err(Failure::Refused);
    };
    let request = set_global_account_data::v3::Request::new_raw(
        user.to_owned(),
        kind.event_type().into(),
        raw.cast_unchecked(),
    );
    let sent = client
        .send(request)
        .with_request_config(super::auth::at_once())
        .await;
    let Err(error) = sent.context("writing the settings") else {
        return Ok(());
    };
    tracing::warn!(event = kind.event_type(), %error, "could not write the settings");
    Err(failure(&error))
}

fn failure(error: &dirac_protocol::BackendError) -> Failure {
    let answered = match (&error.code, &error.matrix) {
        (ErrorCode::Matrix, Some(matrix)) => matrix,
        _ => return Failure::ForNow { wait: None },
    };
    match answered.status {
        // A session that ended may come back (`Attention`).
        401 | 408 | 429 | 500.. => Failure::ForNow {
            wait: answered.retry_after_ms.map(u64::from),
        },
        _ => Failure::Refused,
    }
}

/// What was written, and the print of what the homeserver has then.
type Written = (Kind, Doc, std::result::Result<u64, Failure>);

/// Follows the account's settings: takes in what the syncs bring, and writes
/// what this device changed.
pub(super) async fn run(active: Arc<Active>, listening: Listening) {
    let Listening {
        mut arrivals,
        _handler,
    } = listening;
    let settings = &active.settings;
    for kind in Kind::ALL {
        let account = active.client.account();
        match account.account_data_raw(kind.event_type().into()).await {
            Ok(Some(content)) => settings.arrived(kind, content.json().get()),
            Ok(None) => {}
            Err(error) => tracing::warn!(%error, "could not read the settings stored here"),
        }
    }
    let mut first_sync = Box::pin(active.first_sync());
    let mut answered = false;
    let mut reached = active.reached();
    let mut well = false;
    let mut writes = FuturesUnordered::<BoxFuture<'_, Written>>::new();
    loop {
        settings.store().await;
        active.rules_follow_settings();
        let (write, wait) = settings.with(|keeper, now| match keeper.due(now) {
            Some((at, kind)) if at <= now => (keeper.write(kind, now).map(|doc| (kind, doc)), None),
            Some((at, _)) => (None, Some(at - now)),
            None => (None, None),
        });
        if let Some((kind, doc)) = write {
            writes.push(Box::pin(active.write_settings(kind, doc)));
            continue;
        }
        let due = async {
            match wait {
                Some(wait) => matrix_sdk::sleep::sleep(Duration::from_millis(wait)).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            // What a sync brought is taken in before the sync counts as in.
            biased;
            Some((kind, content)) = arrivals.recv() => settings.arrived(kind, &content),
            Some((kind, doc, result)) = writes.next() => {
                settings.with(|keeper, now| keeper.written(kind, doc, result, now));
            }
            () = &mut first_sync, if !answered => {
                answered = true;
                settings.with(Keeper::answered);
            }
            Some(now_well) = reached.next() => {
                if now_well && !well {
                    settings.with(|keeper, _| keeper.reached());
                }
                well = now_well;
            }
            () = settings.changed.notified() => {}
            () = due => {}
        }
    }
}

impl Active {
    /// Takes in the account's settings as `client`'s store holds them, which
    /// a push's small sync just filled: what another device changed counts
    /// for that push already, although this device's own sync is stopped.
    pub(super) async fn take_settings_from(&self, client: &Client) {
        for kind in Kind::ALL {
            let event_type = kind.event_type().into();
            if let Ok(Some(content)) = client.account().account_data_raw(event_type).await {
                self.settings.arrived(kind, content.json().get());
            }
        }
        self.rules_follow_settings();
        // Kept, too.
        self.settings.changed.notify_one();
    }

    /// One write, sent once: when it is sent again is the keeper's to say.
    async fn write_settings(&self, kind: Kind, doc: Doc) -> Written {
        let Some(content) = doc.content(kind) else {
            return (kind, doc, Err(Failure::Refused));
        };
        let result = put(&self.client, kind, &content).await;
        let print = print(&content.to_string());
        if result.is_ok() {
            let event_type = kind.event_type().to_owned();
            let _ = self.account_data_written.send((None, event_type, content));
        }
        (kind, doc, result.map(|()| print))
    }

    pub(super) async fn set_settings(&self, params: SetSettingsParams) -> Result<()> {
        self.settings
            .act(|keeper, now| keeper.set(&params.changes, now))
            .await
    }

    pub(super) async fn offer_settings(
        &self,
        params: OfferSettingsParams,
    ) -> Result<SettingsOffered> {
        let (outcome, differs) = self
            .settings
            .act(|keeper, now| keeper.offer(params.part, &params.values, params.later, now))
            .await?;
        Ok(SettingsOffered { outcome, differs })
    }

    pub(super) async fn choose_settings(&self, params: ChooseSettingsParams) -> Result<()> {
        self.settings
            .act(|keeper, now| keeper.choose(params.part, params.choice, now))
            .await;
        Ok(())
    }

    pub(super) async fn settings_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut shown = self.settings.shown.subscribe_reset();
        while let Some(now) = shown.next().await {
            emitter.snap(&now);
        }
        Ok(())
    }
}
