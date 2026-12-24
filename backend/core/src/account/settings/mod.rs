//! The settings an account keeps for its user, in its account data.
//!
//! Nothing is asked of the homeserver for them: they come with the sync, and
//! what this device has seen of them is kept beside its session. A change is
//! written two seconds after the last one, with everything else this device
//! knows, so that whatever two devices wrote over each other comes back
//! (`doc`, `keeper`). What the homeserver must not read is encrypted with a
//! key every verified device of the account derives for itself (`seal`).

mod doc;
#[cfg(not(target_family = "wasm"))]
mod encrypted_previews;
mod keeper;
mod seal;
#[cfg(test)]
mod tests;

use std::{
    collections::BTreeMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering::SeqCst},
    },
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

#[cfg(not(target_family = "wasm"))]
pub(super) use self::encrypted_previews::EncryptedPreviews;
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
/// After how long the record is looked for again where it could not be read.
const FIND_AGAIN: Duration = Duration::from_secs(20);

/// Where the settings this device knows of an account are kept, beside its
/// session: they outlast its stores.
pub(super) fn record_key(slot: &str) -> String {
    format!("settings/{slot}")
}

/// Where a record goes that this version does not understand whole, before
/// another takes its place: a newer version wrote it, or it is damaged.
pub(super) fn aside_key(slot: &str) -> String {
    format!("settings-aside/{slot}")
}

/// Where a record goes that the host can never read again.
pub(super) fn damaged_key(slot: &str) -> String {
    format!("settings-damaged/{slot}")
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
    record: Value,
}

/// What the host has of the record.
struct AtHost {
    /// None while it could not be read: nothing is stored over it.
    text: Option<String>,
    /// There is something in it that this version does not understand.
    keep_aside: bool,
}

/// The record in `text`, if it is `user`'s, with what the host has.
fn read_record(text: Option<String>, user: &str) -> (Option<Record>, AtHost) {
    let (record, whole) = match text.as_deref().map(serde_json::from_str::<Stored>) {
        None => (None, true),
        Some(Ok(stored)) if stored.user == user => {
            let (record, whole) = Record::read(stored.record);
            (Some(record), whole)
        }
        Some(Ok(_)) => (None, true),
        // Cut short, or written over by something else.
        Some(Err(_)) => (Some(Record::started_over()), false),
    };
    let at_host = AtHost {
        text: Some(text.unwrap_or_default()),
        keep_aside: !whole,
    };
    (record, at_host)
}

/// Reads the record of the account `user` in `slot`. One that can never be
/// read again is put aside, and the settings start over from the account's.
async fn look_for_record(
    host: &dyn Host,
    slot: &str,
    user: &str,
) -> Result<(Option<Record>, AtHost)> {
    let key = record_key(slot);
    let error = match host.load(&key).await {
        Ok(text) => return Ok(read_record(text, user)),
        Err(error) => error,
    };
    match host.set_aside(&key, &damaged_key(slot)).await {
        Ok(true) => {}
        Ok(false) => return Err(error).context("reading the settings kept here"),
        Err(why) => {
            tracing::warn!(error = %why, "could not put the damaged settings kept here aside");
            return Err(error).context("reading the settings kept here");
        }
    }
    tracing::warn!(%error, "the settings kept here are damaged, and start over");
    let at_host = AtHost {
        text: Some(String::new()),
        keep_aside: false,
    };
    Ok((Some(Record::started_over()), at_host))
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
    /// this device gets the key, or loses it. With how often it said one.
    sealed: Mutex<(u64, Option<String>)>,
    /// The print of each event as it was said last.
    said: Mutex<BTreeMap<Kind, u64>>,
    /// How many events a sync brought that are not taken in yet.
    arriving: Arc<AtomicUsize>,
    /// Held from the reading of the key to what follows from it, so that
    /// the last word on it is the latest one.
    opening: tokio::sync::Mutex<()>,
    /// Wakes the task after something the user did.
    changed: Notify,
    host: Arc<dyn Host>,
    slot: String,
    user: String,
    /// Held through a write, so that the last one wins.
    at_host: tokio::sync::Mutex<AtHost>,
    /// The record is read. Until then it is not known what this device goes
    /// by: nothing is said, written or taken from the UI.
    found: SharedObservable<bool>,
}

impl Settings {
    /// `fresh` for an account that signs in now.
    pub async fn load(host: Arc<dyn Host>, slot: &str, user: &str, fresh: bool) -> Self {
        let (record, at_host) = match look_for_record(&*host, slot, user).await {
            Ok(found) => found,
            Err(error) => {
                tracing::warn!(%error, "could not read the settings kept here");
                let nothing = AtHost {
                    text: None,
                    keep_aside: false,
                };
                (None, nothing)
            }
        };
        let new_here = fresh && record.is_none();
        let mut keeper = Keeper::new(record.unwrap_or_default(), doc::now(), random);
        if new_here {
            keeper.new_here();
        }
        Self {
            shown: SharedObservable::new(keeper.shown()),
            keeper: Mutex::new(keeper),
            sealed: Mutex::default(),
            said: Mutex::default(),
            arriving: Arc::default(),
            opening: tokio::sync::Mutex::default(),
            changed: Notify::new(),
            host,
            slot: slot.to_owned(),
            user: user.to_owned(),
            found: SharedObservable::new(at_host.text.is_some()),
            at_host: tokio::sync::Mutex::new(at_host),
        }
    }

    /// Reads the record where that could not be done yet.
    async fn find(&self, at_host: &mut AtHost) -> Result<()> {
        if at_host.text.is_some() {
            return Ok(());
        }
        let (record, found) = look_for_record(&*self.host, &self.slot, &self.user).await?;
        *at_host = found;
        if let Some(record) = record {
            self.with(|keeper, now| keeper.found(record, now));
        }
        self.found.set(true);
        Ok(())
    }

    /// Does something with the settings at the present time, and shows what
    /// came of it.
    fn with<R>(&self, act: impl FnOnce(&mut Keeper, u64) -> R) -> R {
        let mut keeper = self.keeper.lock().unwrap();
        let result = act(&mut keeper, doc::now());
        self.shown.set_if_not_eq(keeper.shown());
        result
    }

    /// What this device goes by now; nothing is known before the record is
    /// read.
    pub fn current(&self) -> AccountSettings {
        match self.found.get() {
            true => self.shown.get(),
            false => AccountSettings::default(),
        }
    }

    /// Keeps what changed on this device.
    async fn store(&self) {
        let mut at_host = self.at_host.lock().await;
        if let Err(error) = self.find(&mut at_host).await {
            tracing::warn!(%error, "could not read the settings kept here yet");
            return;
        }
        let record = serde_json::to_string(&ToStore {
            user: &self.user,
            record: self.keeper.lock().unwrap().record(),
        });
        let Ok(record) = record else {
            tracing::error!("the settings kept here cannot be written");
            return;
        };
        if at_host.text.as_ref() == Some(&record) {
            return;
        }
        if at_host.keep_aside {
            let text = at_host.text.as_deref().unwrap_or_default();
            if let Err(error) = self.host.save(&aside_key(&self.slot), text).await {
                tracing::warn!(%error, "could not put the settings kept here aside");
                return;
            }
            at_host.keep_aside = false;
        }
        match self.host.save(&record_key(&self.slot), &record).await {
            Ok(()) => at_host.text = Some(record),
            Err(error) => tracing::warn!(%error, "could not store the settings kept here"),
        }
    }

    /// Something the user did: stored before it is answered, and written to
    /// the homeserver by the task.
    async fn act<R>(&self, act: impl FnOnce(&mut Keeper, u64) -> R) -> Result<R> {
        // The UI keeps what is not taken, and asks again.
        self.find(&mut *self.at_host.lock().await).await?;
        let result = self.with(act);
        self.changed.notify_one();
        self.store().await;
        Ok(result)
    }

    /// Takes in what an event holds, as the homeserver says it now (`news`)
    /// or said it before.
    fn arrived(&self, kind: Kind, read: impl Into<Read>, print: u64, news: bool) {
        self.with(|keeper, now| match news {
            true => keeper.arrived(kind, read, print, now),
            false => keeper.reread(kind, read, print, now),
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

/// The settings among what the syncs bring, from before the first on.
pub(super) struct Listening {
    arrivals: mpsc::UnboundedReceiver<(Kind, String)>,
    /// A secret of the account came from another device: the key may be here.
    secrets: mpsc::UnboundedReceiver<()>,
    _handlers: [EventHandlerDropGuard; 2],
}

pub(super) fn listen(client: &Client, settings: &Settings) -> Listening {
    let (arrived, arrivals) = mpsc::unbounded_channel();
    let arriving = settings.arriving.clone();
    // Raw: only the settings' own events are parsed for this.
    let handle = client.add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
        let event_type = raw.get_field::<String>("type").ok().flatten();
        if let Some(kind) = event_type.as_deref().and_then(Kind::from_type)
            && let Ok(Some(content)) = raw.get_field::<Box<RawValue>>("content")
        {
            arriving.fetch_add(1, SeqCst);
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
        let (write, wait) = match settings.found.get() {
            false => (None, Some(FIND_AGAIN)),
            true => settings.with(|keeper, now| match keeper.due(now) {
                Some((at, kind)) if at <= now => (Some((kind, keeper.write(kind, now))), None),
                Some((at, _)) => (None, Some(Duration::from_millis(at - now))),
                None => (None, None),
            }),
        };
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
                Some(wait) => matrix_sdk::sleep::sleep(wait).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            // What a sync brought is taken in before the sync counts as in.
            biased;
            Some((kind, content)) = arrivals.recv() => {
                active.take_setting(kind, content, true).await;
                settings.arriving.fetch_sub(1, SeqCst);
            }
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
                Ok(Some(content)) => {
                    let content = content.json().get();
                    // What it said last is no news.
                    let said = self.settings.said.lock().unwrap().get(&kind).copied();
                    let news = said != Some(print(content));
                    self.take_setting(kind, content.to_owned(), news).await;
                }
                Ok(None) => {}
                Err(error) => tracing::warn!(%error, "could not read the settings stored here"),
            }
        }
        self.rules_follow_settings();
        // Kept, too.
        self.settings.changed.notify_one();
    }

    async fn take_setting(&self, kind: Kind, content: String, news: bool) {
        let settings = &self.settings;
        let print = print(&content);
        settings.said.lock().unwrap().insert(kind, print);
        if kind == Kind::Private {
            if news {
                let mut sealed = settings.sealed.lock().unwrap();
                *sealed = (sealed.0 + 1, Some(content));
            }
            self.open_private(news).await;
        } else if news {
            // An open one said again changes nothing: this device may have
            // written since what a store that is not synced still has.
            let read = Doc::read(kind, &content, doc::now());
            settings.arrived(kind, read, print, news);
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

    /// Reads the private event again, with the key this device has now.
    pub(super) async fn open_private_settings(&self) {
        self.open_private(false).await;
    }

    async fn open_private(&self, news: bool) {
        let settings = &self.settings;
        let _opening = settings.opening.lock().await;
        let (key, can_write) = self.private_settings_key().await;
        settings.with(|keeper, _| keeper.key(can_write));
        let (_, sealed) = settings.sealed.lock().unwrap().clone();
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
            settings.arrived(Kind::Private, read, print, news);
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
        let reset = |keeper: &mut Keeper, now| keeper.identity_reset(now);
        if let Err(error) = self.settings.act(reset).await {
            tracing::warn!(%error, "the settings do not know of the reset");
        }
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
        let before = self.settings.sealed.lock().unwrap().0;
        let result = put(&self.client, kind, &content).await;
        if result.is_ok() {
            if kind == Kind::Private {
                let mut sealed = self.settings.sealed.lock().unwrap();
                // What came meanwhile may be later than this (`Keeper::written`).
                if sealed.0 == before {
                    sealed.1 = Some(content.to_string());
                }
            }
            let event_type = kind.event_type().to_owned();
            let _ = self.account_data_written.send((None, event_type, content));
        }
        (kind, doc, result.map(|()| print))
    }

    pub(super) async fn set_settings(&self, params: SetSettingsParams) -> Result<()> {
        self.settings
            .act(|keeper, now| keeper.set(&params.changes, params.later, now))
            .await?
    }

    pub(super) async fn offer_settings(
        &self,
        params: OfferSettingsParams,
    ) -> Result<SettingsOffered> {
        let offered = self
            .settings
            .act(|keeper, now| keeper.offer(params.part, &params.values, params.later, now))
            .await??;
        Ok(offered)
    }

    pub(super) async fn choose_settings(&self, params: ChooseSettingsParams) -> Result<()> {
        self.settings
            .act(|keeper, now| keeper.choose(params.part, params.choice, now))
            .await
    }

    pub(super) async fn settings_stream(&self, emitter: &Emitter) -> Result<()> {
        // What the UI knew last goes on showing until then.
        let mut found = self.settings.found.subscribe_reset();
        while found.next().await == Some(false) {}
        let mut shown = self.settings.shown.subscribe_reset();
        while let Some(now) = shown.next().await {
            emitter.snap(&now);
        }
        Ok(())
    }
}
