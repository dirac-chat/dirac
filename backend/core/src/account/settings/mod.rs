//! The settings an account keeps for its user, in its account data.
//!
//! Nothing is asked of the homeserver for them: they come with the sync, and
//! what this device has seen of them is kept beside its session. A change is
//! written two seconds after the last one, with everything else this device
//! knows, so that whatever two devices wrote over each other comes back
//! (`doc`, `keeper`). What the homeserver must not read is encrypted with a
//! key every verified device of the account derives for itself (`seal`).

mod doc;
mod keeper;
mod seal;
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
use futures_util::{
    StreamExt,
    stream::{self, FuturesUnordered, select_all},
};
use matrix_sdk::{
    BoxFuture, Client,
    encryption::NoAppDataKey,
    event_handler::EventHandlerDropGuard,
    ruma::{
        api::client::config::set_global_account_data,
        events::{AnyGlobalAccountDataEvent, secret::send::ToDeviceSecretSendEvent},
        serde::Raw,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, value::RawValue};
use sha2::{Digest, Sha256};
use tokio::sync::{Notify, mpsc};

use self::{
    doc::{Doc, Kind},
    keeper::{Failure, Keeper, Read, Record},
};
use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
    host::Host,
    util::{boxed, in_own_task},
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
    /// The private event as the homeserver last said it: opened again when
    /// this device gets the key, or loses it.
    sealed: Mutex<Option<String>>,
    /// Held from the reading of the key to what follows from it, so that
    /// the last word on it is the latest one.
    opening: tokio::sync::Mutex<()>,
    /// Wakes the task after something the user did.
    changed: Notify,
    host: Arc<dyn Host>,
    key: String,
    user: String,
    /// What the host has; held through a write, so that the last one wins.
    stored: tokio::sync::Mutex<String>,
}

impl Settings {
    /// `fresh` for an account that signs in now.
    pub async fn load(host: Arc<dyn Host>, slot: &str, user: &str, fresh: bool) -> Self {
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
            .map(|stored| stored.record);
        let new_here = fresh && record.is_none();
        let mut keeper = Keeper::new(record.unwrap_or_default(), doc::now(), random);
        if new_here {
            keeper.new_here();
        }
        Self {
            shown: SharedObservable::new(keeper.shown()),
            keeper: Mutex::new(keeper),
            sealed: Mutex::default(),
            opening: tokio::sync::Mutex::default(),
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

    /// Takes in what the homeserver has of an open event.
    fn arrived(&self, kind: Kind, content: &str) {
        let print = print(content);
        self.with(|keeper, now| keeper.arrived(kind, Doc::read(kind, content, now), print, now));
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

/// The settings among what the syncs bring, from before the first on.
pub(super) struct Listening {
    arrivals: mpsc::UnboundedReceiver<(Kind, String)>,
    /// A secret of the account came from another device: the key may be here.
    secrets: mpsc::UnboundedReceiver<()>,
    _handlers: [EventHandlerDropGuard; 2],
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
    let (secret, secrets) = mpsc::unbounded_channel();
    let secret_handle = client.add_event_handler(move |_: ToDeviceSecretSendEvent| {
        let _ = secret.send(());
        async {}
    });
    Listening {
        arrivals,
        secrets,
        _handlers: [handle, secret_handle].map(|handle| client.event_handler_drop_guard(handle)),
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
        secrets,
        _handlers,
    } = listening;
    let settings = &active.settings;
    let secrets = stream::unfold(secrets, |mut secrets| async move {
        secrets.recv().await.map(|()| ((), secrets))
    });
    // What may give this device the key, or take it.
    let mut trust = select_all([
        active.device_trust_changes().await,
        boxed(active.served_own_keys_answers.subscribe().map(|_| ())),
        boxed(secrets),
    ]);
    active.take_settings_from(&active.client).await;
    let mut first_sync = Box::pin(active.first_sync());
    let mut answered = false;
    let mut reached = active.reached();
    let mut well = false;
    let mut writes = FuturesUnordered::<BoxFuture<'static, Written>>::new();
    loop {
        settings.store().await;
        active.rules_follow_settings();
        let (write, wait) = settings.with(|keeper, now| match keeper.due(now) {
            Some((at, kind)) if at <= now => (keeper.write(kind, now).map(|doc| (kind, doc)), None),
            Some((at, _)) => (None, Some(at - now)),
            None => (None, None),
        });
        if let Some((kind, doc)) = write {
            // It reads the key under a lock of the encryption, which this
            // loop, and the sync, may want while it is under way.
            let active = active.clone();
            let write = Box::pin(async move { active.write_settings(kind, doc).await });
            writes.push(Box::pin(in_own_task(write)));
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
            Some((kind, content)) = arrivals.recv() => active.take_setting(kind, content).await,
            Some(()) = trust.next() => active.open_private_settings().await,
            Some((kind, doc, result)) = writes.next() => {
                let failed = result.is_err();
                settings.with(|keeper, now| keeper.written(kind, doc, result, now));
                if failed && kind == Kind::Private {
                    // It may have been the key.
                    active.open_private_settings().await;
                }
            }
            () = &mut first_sync, if !answered => {
                answered = true;
                settings.with(Keeper::answered);
                active.look_for_earlier_choices().await;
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
            match client.account().account_data_raw(event_type).await {
                Ok(Some(content)) => self.take_setting(kind, content.json().get().into()).await,
                Ok(None) => {}
                Err(error) => tracing::warn!(%error, "could not read the settings stored here"),
            }
        }
        self.rules_follow_settings();
        // Kept, too.
        self.settings.changed.notify_one();
    }

    async fn take_setting(&self, kind: Kind, content: String) {
        if kind == Kind::Private {
            *self.settings.sealed.lock().unwrap() = Some(content);
            self.open_private_settings().await;
        } else {
            self.settings.arrived(kind, &content);
        }
    }

    /// The key of the private settings, and whether this device may encrypt
    /// with it now, or why not, once that is known.
    async fn private_settings_key(
        &self,
    ) -> (
        Option<seal::Key>,
        std::result::Result<(), Option<SettingsLock>>,
    ) {
        let encryption = self.client.encryption();
        let event_type = Kind::Private.event_type();
        let key = match encryption.app_data_key(event_type, seal::VERSION).await {
            Ok(Some(key)) => key,
            Ok(None) => return (None, Err(None)),
            Err(error) => {
                tracing::warn!(%error, "could not read the key of the private settings");
                return (None, Err(None));
            }
        };
        let verified = self.own_device_verified().await;
        match key {
            // Until the homeserver said which keys the account has now, it
            // reads what this identity encrypted, and encrypts nothing.
            Ok(key) => match verified {
                Some(true) => (Some(key.into()), Ok(())),
                Some(false) => (None, Err(Some(SettingsLock::Unverified))),
                None => (Some(key.into()), Err(None)),
            },
            Err(why) => {
                let answered = self.served_own_keys.lock().unwrap().answer.is_some();
                let lock = match why {
                    NoAppDataKey::NoIdentity => SettingsLock::NoIdentity,
                    NoAppDataKey::Unverified => SettingsLock::Unverified,
                    NoAppDataKey::MissingKey => SettingsLock::WaitingForKeys,
                };
                (None, Err(answered.then_some(lock)))
            }
        }
    }

    /// Reads the private event with the key this device has now.
    pub(super) async fn open_private_settings(&self) {
        let settings = &self.settings;
        let _opening = settings.opening.lock().await;
        let (key, can_write) = self.private_settings_key().await;
        settings.with(|keeper, _| keeper.key(can_write));
        let sealed = settings.sealed.lock().unwrap().clone();
        if let Some(event) = sealed {
            let (read, print) = if seal::is_empty(&event) {
                (Read::Open(None), print(&event))
            } else {
                match key.map(|key| seal::open(&event, &self.user_id, &key)) {
                    None => (Read::Shut(can_write.err().flatten()), print(&event)),
                    Some(Err(lock)) => (Read::Shut(Some(lock)), print(&event)),
                    Some(Ok(text)) => (
                        Doc::read(Kind::Private, &text, doc::now()).into(),
                        print(&text),
                    ),
                }
            };
            settings.with(|keeper, now| keeper.arrived(Kind::Private, read, print, now));
        }
        self.look_for_earlier_choices().await;
        // Something may be due now.
        settings.changed.notify_one();
    }

    /// Whether a device that just signed in is to say that it found no
    /// private settings: once it is verified, and other devices could have
    /// written some.
    async fn look_for_earlier_choices(&self) {
        if !self.settings.with(|keeper, _| keeper.may_find_nothing())
            || self.own_device_verified().await != Some(true)
        {
            return;
        }
        let encryption = self.client.encryption();
        let Ok(devices) = encryption.get_user_devices(&self.user_id).await else {
            return;
        };
        let others = devices.devices().filter(|device| !device.is_dehydrated());
        let others = others.count() > 1;
        self.settings.with(|keeper, _| keeper.nothing_found(others));
    }

    /// The account's encryption identity was reset on this device.
    pub(super) async fn settings_after_reset(&self) {
        self.open_private_settings().await;
        self.settings
            .act(|keeper, now| keeper.identity_reset(now))
            .await;
    }

    /// The private event that holds `content`.
    async fn seal_settings(
        &self,
        content: &Value,
        outdated: bool,
    ) -> std::result::Result<Value, Failure> {
        // Encrypted for an identity the account had before, as this device
        // knows it: one that has not heard of a reset elsewhere would put
        // the old one's key back.
        if outdated && self.ask_own_keys().await.is_none() {
            return Err(Failure::ForNow { wait: None });
        }
        match self.private_settings_key().await {
            (Some(key), Ok(())) => seal::seal(content, &self.user_id, &key).ok_or(Failure::Refused),
            _ => Err(Failure::ForNow { wait: None }),
        }
    }

    /// One write, sent once: when it is sent again is the keeper's to say.
    async fn write_settings(&self, kind: Kind, doc: Doc) -> Written {
        let Some(content) = doc.content(kind) else {
            return (kind, doc, Err(Failure::Refused));
        };
        let print = print(&content.to_string());
        let content = match kind {
            Kind::Private => {
                let outdated = self.settings.with(|keeper, _| keeper.is_outdated(kind));
                match self.seal_settings(&content, outdated).await {
                    Ok(content) => content,
                    Err(failure) => return (kind, doc, Err(failure)),
                }
            }
            _ => content,
        };
        let result = put(&self.client, kind, &content).await;
        if result.is_ok() {
            if kind == Kind::Private {
                *self.settings.sealed.lock().unwrap() = Some(content.to_string());
            }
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
