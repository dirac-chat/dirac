//! The desktop app's store key: 32 random bytes made on the first start
//! and kept in the system's secret store (the macOS Keychain, the Windows
//! Credential Manager, the Secret Service on Linux), never on disk beside
//! the data, in a log or in anything the page is told. Everything the
//! backend keeps under its folder is encrypted with it
//! (`dirac_core::store_key`), and a folder an earlier version kept in the
//! clear is encrypted in place on the first start that has a key
//! (`dirac_core::store_conversion`).
//!
//! Where no secret store can keep the key for good (Linux without a running
//! Secret Service, a bare window manager, a headless session, or one whose
//! default keyring lasts only until logout), the app keeps working in the
//! clear, as before, says so in its settings, and encrypts the folder on a
//! later start that finds one. So it does when the conversion fails before
//! it changed anything. It never writes the key to a file instead: a key
//! beside the data protects nothing.
//!
//! Data encrypted with a key the secret store no longer gives (the entry
//! deleted, the folder copied to another machine) is never opened without
//! it, nor deleted: the page says so, and only the user's choice moves it
//! aside for a new sign-in (`set_aside`).

#![cfg_attr(not(desktop), allow(dead_code))]

use std::path::{Path, PathBuf};
#[cfg(desktop)]
use std::sync::Arc;

use dirac_core::{
    store_conversion::{self, Marker},
    store_key::StoreKey,
};
use serde::Serialize;

/// Whether this build encrypts the data on this system. Off where the app
/// has not been proven to keep the key safely yet; there it runs on the data
/// in the clear exactly as before: no key is made or read, nothing is
/// converted, the page keeps its storage in the webview, and the settings
/// say the data is not encrypted on this system yet
/// (`Encryption::NotYet`).
///
/// - macOS: off until the app is signed with a Developer ID. An unsigned
///   build's signature changes with every update, so the Keychain asks
///   again for each one, and cannot ask while the screen sleeps; then add
///   `target_os = "macos"`.
pub(crate) const ENCRYPTS_HERE: bool = cfg!(any(target_os = "linux", windows));

/// The system's secret store for the app `identifier`, where this build
/// encrypts the data (`ENCRYPTS_HERE`), or None.
#[cfg(desktop)]
pub(crate) fn system_secret_store(identifier: &str) -> Option<Arc<dyn SecretStore>> {
    ENCRYPTS_HERE.then(|| SystemSecretStore::for_app(identifier))
}

/// The name of the key's entry in the secret store, under the app's
/// identifier (`chat.dirac`, or `chat.dirac.dev` for the test app, whose
/// data is apart too).
const ENTRY_USER: &str = "store-key";

/// What the entry is called where the secret store shows it.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const ENTRY_LABEL: &str = "Dirac data key";

/// What starts an error the page tells apart (`backend.ts`), followed by
/// what it says.
pub(crate) const KEY_LOST: &str = "[dirac:store-key-lost] ";
pub(crate) const STORE_UNREACHABLE: &str = "[dirac:secret-store-unreachable] ";
pub(crate) const NOT_CONVERTED: &str = "[dirac:store-not-converted] ";

/// A key the secret store holds for the app.
#[derive(Debug)]
pub(crate) struct Kept {
    pub(crate) key: StoreKey,
    /// Whether the keyring it is in outlives the user's session; when not,
    /// why.
    pub(crate) lasting: Result<(), String>,
}

/// What the secret store gave for the key.
#[derive(Debug)]
pub(crate) enum Lookup {
    /// One entry, or more: two keyrings may each hold one.
    Found(Vec<Kept>),
    /// It holds no key for this app.
    Missing,
    /// It holds something under the key's name that is not a key.
    Unusable(String),
    /// It cannot be reached, or refused: why.
    Unavailable(String),
}

/// Where the key is kept.
pub(crate) trait SecretStore: Send + Sync {
    fn get(&self) -> Lookup;
    /// Keeps `key` where new keys go.
    fn set(&self, key: &StoreKey) -> Result<(), String>;
    /// Whether a key kept now (`set`) outlives the user's session; when
    /// not, why. A key that goes at logout would leave the data unreadable
    /// after it, so the data then stays in the clear, as without a secret
    /// store.
    fn persistent(&self) -> Result<(), String> {
        Ok(())
    }
    /// A keyring that is locked or closed, and so may hold the key out of
    /// sight: what it is.
    fn locked(&self) -> Option<String> {
        None
    }
    /// The store, as the settings name it.
    fn name(&self) -> String;
}

/// How the data on this device is kept, as the settings show it. Never the
/// key, nor anything from which it could be told.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Encryption {
    /// Not known yet: the backend has not started.
    Pending,
    /// Encrypted, with the key in `store`.
    Encrypted { store: String },
    /// Kept in the clear, for the reason given: no secret store keeps a
    /// key, or encrypting the data failed before it changed anything.
    #[serde(rename_all = "camelCase")]
    Plain {
        reason: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        conversion_failed: bool,
    },
    /// This build keeps no key (Android: the app's sandbox protects it).
    NotOffered,
    /// This build does not encrypt the data on this system yet
    /// (`ENCRYPTS_HERE`): it is kept in the clear, as before.
    NotYet,
}

/// Why the backend may not start on the data as it is.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    /// The data is encrypted with a key the secret store does not give.
    KeyLost(String),
    /// The data is encrypted and the secret store cannot be reached now.
    StoreUnreachable(String),
    /// Some of the data is encrypted and the rest could not be: it stays as
    /// it is until a start finishes it.
    NotConverted(String),
}

impl Refusal {
    /// What the page is told: a mark it tells apart, then plain words.
    pub(crate) fn message(&self) -> String {
        match self {
            Refusal::KeyLost(why) => format!("{KEY_LOST}{why}"),
            Refusal::StoreUnreachable(why) => format!("{STORE_UNREACHABLE}{why}"),
            Refusal::NotConverted(why) => format!("{NOT_CONVERTED}{why}"),
        }
    }
}

/// Decides how the data in `root` is opened, before the backend starts,
/// with the folder's lock held: the key it is encrypted with, after
/// encrypting what is still in the clear, or none, with what the settings
/// say.
pub(crate) fn prepare(
    root: &Path,
    secrets: &dyn SecretStore,
) -> Result<(Option<StoreKey>, Encryption), Refusal> {
    // A set-aside the user confirmed and that was cut short is finished
    // first: what is left of the data it moved belongs with the rest.
    if root.join(ASIDE_RECORD).exists() {
        move_aside(root, &mut |_| Ok(())).map_err(|why| {
            Refusal::KeyLost(format!(
                "Dirac couldn’t finish moving the unreadable data to a separate folder ({why}). \
                 Dirac’s data folder is {}.",
                root.display()
            ))
        })?;
    }
    let store = secrets.name();
    let marker = store_conversion::read_marker(root).map_err(Refusal::StoreUnreachable)?;
    let has_data = store_conversion::has_data(root);
    let keyed = has_data && marker.as_ref().is_some_and(|m| m.keyed);
    let encrypted = Encryption::Encrypted {
        store: store.clone(),
    };
    if keyed {
        let marker = marker.expect("keyed");
        // Where the data is, for the page that offers to set it aside.
        let lost = |why: String| {
            let why = why.trim_end_matches('.');
            Refusal::KeyLost(format!("{why}. Dirac's data folder is {}", root.display()))
        };
        // Data this version cannot read is no different, for the user, from
        // data whose key is gone: it may be set aside for a new sign-in.
        marker.check_scheme().map_err(lost)?;
        return match secrets.get() {
            Lookup::Found(kept) => {
                let entries = kept.len();
                // Of two copies of the key, the one that lasts: the other
                // would be copied where it lasts at every start.
                let (lasting, passing): (Vec<Kept>, Vec<Kept>) = kept
                    .into_iter()
                    .filter(|kept| marker.is_key(&kept.key))
                    .partition(|kept| kept.lasting.is_ok());
                let found = lasting.into_iter().chain(passing).next();
                let Some(Kept { key, lasting }) = found else {
                    return Err(lost(if entries > 1 {
                        format!(
                            "None of the keys in {store} match the one used to encrypt this \
                             device’s data."
                        )
                    } else {
                        format!(
                            "The key in {store} doesn’t match the one used to encrypt this \
                             device’s data."
                        )
                    }));
                };
                if let Err(why) = lasting {
                    keep_lasting(secrets, &key, &why);
                }
                if marker.converting
                    && let Some(why) = convert_or_stay_plain(root, &key)?
                {
                    return Ok((None, plain(root, None, why, true)));
                }
                Ok((Some(key), encrypted))
            }
            Lookup::Unusable(_) => Err(lost(format!(
                "The key in {store} doesn’t match the one used to encrypt this device’s data."
            ))),
            Lookup::Missing => match secrets.locked() {
                // The key may be in it: the page says to unlock it and try
                // again, and still offers a new sign-in, after a confirm,
                // for a keyring that cannot be unlocked.
                Some(locked) => Err(lost(format!(
                    "Dirac couldn’t find its key in {store}. Unlock {locked} and try again."
                ))),
                // Windows has only the one.
                None if cfg!(windows) => {
                    Err(lost(format!("No key for Dirac was found in {store}.")))
                }
                None => Err(lost(format!(
                    "No key for Dirac was found in {store}. If you use another keyring, start it \
                     and try again."
                ))),
            },
            Lookup::Unavailable(why) => Err(Refusal::StoreUnreachable(why)),
        };
    }
    let lasting_key = match secrets.get() {
        Lookup::Found(kept) => kept
            .into_iter()
            .find(|kept| kept.lasting.is_ok())
            .map(|kept| kept.key),
        Lookup::Missing => None,
        Lookup::Unusable(why) | Lookup::Unavailable(why) => {
            return Ok((None, plain(root, marker.as_ref(), why, false)));
        }
    };
    let key = match lasting_key {
        Some(key) => key,
        // A key for data in the clear is made only where it outlives the
        // session.
        None => match secrets.persistent().and_then(|()| make_key(secrets)) {
            Ok(key) => key,
            Err(why) => return Ok((None, plain(root, marker.as_ref(), why, false))),
        },
    };
    if has_data {
        if let Some(why) = convert_or_stay_plain(root, &key)? {
            return Ok((None, plain(root, None, why, true)));
        }
    } else {
        store_conversion::write_marker(root, &Marker::keyed(&key, false))
            .map_err(Refusal::NotConverted)?;
    }
    Ok((Some(key), encrypted))
}

/// The data stays in the clear, for `why`. A marker that says it is keyed,
/// left over data no longer there (a start cut short, a set-aside), says
/// it is not: what is written now is in the clear, and a later start that
/// finds a key must convert it rather than take it as encrypted.
fn plain(root: &Path, marker: Option<&Marker>, why: String, conversion_failed: bool) -> Encryption {
    tracing::warn!(%why, "the data stays unencrypted");
    if marker.is_some_and(|marker| marker.keyed)
        && let Err(error) = store_conversion::write_marker(root, &Marker::plain())
    {
        tracing::error!(%error, "could not record that the data is unencrypted");
    }
    Encryption::Plain {
        reason: why,
        conversion_failed,
    }
}

/// A new key, kept in the secret store, which must give it back as it was
/// kept, and where it lasts, before anything is encrypted with it.
fn make_key(secrets: &dyn SecretStore) -> Result<StoreKey, String> {
    let key = StoreKey::generate()?;
    secrets.set(&key)?;
    check_kept(secrets, &key)?;
    tracing::info!(store = %secrets.name(), "a new store key is kept in the secret store");
    Ok(key)
}

/// That `secrets` gives `key` back from a keyring that lasts.
fn check_kept(secrets: &dyn SecretStore, key: &StoreKey) -> Result<(), String> {
    let name = secrets.name();
    match secrets.get() {
        Lookup::Found(kept) => {
            let mut same = kept
                .iter()
                .filter(|kept| kept.key.check_value() == key.check_value());
            match same.find(|kept| kept.lasting.is_ok()) {
                Some(_) => Ok(()),
                None if kept
                    .iter()
                    .any(|kept| kept.key.check_value() == key.check_value()) =>
                {
                    Err(format!("{name} keeps the key only until logout"))
                }
                None => Err(format!("{name} kept another key than the one given")),
            }
        }
        Lookup::Unusable(_) => Err(format!("{name} kept another key than the one given")),
        Lookup::Missing => Err(format!("{name} did not keep the key")),
        Lookup::Unavailable(why) => Err(why),
    }
}

/// The key of encrypted data, found only in a keyring that goes at logout,
/// is kept where it lasts too, where there is such a place: else the data
/// would be unreadable after the next logout.
fn keep_lasting(secrets: &dyn SecretStore, key: &StoreKey, why: &str) {
    let kept = secrets
        .persistent()
        .and_then(|()| secrets.set(key))
        .and_then(|()| check_kept(secrets, key));
    match kept {
        Ok(()) => tracing::info!(
            from = %why,
            "the store key is kept where it outlives the session too"
        ),
        Err(error) => tracing::error!(
            from = %why,
            %error,
            "the store key is kept only until logout, and nowhere lasting"
        ),
    }
}

/// Encrypts what is in the clear in `root`. When that fails before any file
/// is encrypted, the folder is kept in the clear as it is, and why is
/// answered: the app opens on it, and the next start tries again. When it
/// fails after, only finishing opens the data, which is refused till then.
fn convert_or_stay_plain(root: &Path, key: &StoreKey) -> Result<Option<String>, Refusal> {
    let Err(refusal) = convert(root, key) else {
        return Ok(None);
    };
    match store_conversion::undo_if_untouched(root) {
        Ok(true) => match refusal {
            Refusal::NotConverted(why) => Ok(Some(why)),
            other => Err(other),
        },
        Ok(false) => Err(refusal),
        Err(why) => {
            tracing::error!(%why, "could not tell whether the conversion changed anything");
            Err(refusal)
        }
    }
}

fn convert(root: &Path, key: &StoreKey) -> Result<(), Refusal> {
    let started = std::time::Instant::now();
    match store_conversion::encrypt_folder(root, key) {
        Ok(converted) => {
            if converted.databases + converted.values > 0 {
                tracing::info!(
                    databases = converted.databases,
                    values = converted.values,
                    ms = started.elapsed().as_millis() as u64,
                    "the data kept unencrypted is encrypted now"
                );
            }
            for other in &converted.other {
                tracing::warn!(file = %other, "a file in the data folder is not encrypted");
            }
            Ok(())
        }
        Err(why) => {
            tracing::error!(%why, "the data could not be encrypted in full");
            Err(Refusal::NotConverted(format!(
                "Dirac couldn’t encrypt the data on this device ({why}). Nothing was lost. Dirac \
                 will try again the next time it starts."
            )))
        }
    }
}

/// What the folder data is set aside into is named in `root` before any of
/// it moves, so that a move cut short is finished into the same folder.
const ASIDE_RECORD: &str = "set-aside-to";

/// Moves the data the key no longer opens aside, out of the backend's way,
/// so that it starts afresh and a new sign-in can follow. Nothing is
/// deleted: the folder it goes to is answered, for the user to delete or
/// keep. Refused unless the data is encrypted with a key `secrets` does not
/// give. A move cut short (a file held open on Windows, the app closed)
/// is finished by the next one, into the same folder.
pub(crate) fn set_aside(root: &Path, secrets: &dyn SecretStore) -> Result<PathBuf, String> {
    set_aside_with(root, secrets, &mut |_| Ok(()))
}

/// `set_aside`, which calls `before` with each part before it moves: an
/// error there ends it as a failed move would.
fn set_aside_with(
    root: &Path,
    secrets: &dyn SecretStore,
    before: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<PathBuf, String> {
    // A move cut short is the user's confirmed choice still under way.
    if !root.join(ASIDE_RECORD).exists() {
        match prepare_check(root, secrets) {
            Some(Refusal::KeyLost(_)) => {}
            _ => return Err("the data on this device opens: nothing is set aside".to_owned()),
        }
    }
    move_aside(root, before)
}

/// Moves the data aside, into the folder a move cut short named, or a new
/// one: the user said so.
fn move_aside(
    root: &Path,
    before: &mut dyn FnMut(&str) -> Result<(), String>,
) -> Result<PathBuf, String> {
    let record = root.join(ASIDE_RECORD);
    let aside = match std::fs::read_to_string(&record) {
        Ok(text) if !text.trim().is_empty() => PathBuf::from(text.trim()),
        _ => {
            let aside = new_aside_folder(root)?;
            write_record(&record, &aside)?;
            aside
        }
    };
    std::fs::create_dir_all(&aside)
        .map_err(|e| format!("could not make {}: {e}", aside.display()))?;
    // The marker goes last: until it does, a start still finds the data
    // it belongs to, and nothing is ever opened without its key.
    for part in [
        "values",
        "stores",
        dirac_core::page_storage::DIR,
        store_conversion::MARKER,
    ] {
        let from = root.join(part);
        if from.exists() {
            before(part)?;
            store_conversion::rename_patiently(&from, &aside.join(part))
                .map_err(|e| format!("could not move {}: {e}", from.display()))?;
        }
    }
    let _ = std::fs::remove_file(&record);
    tracing::warn!(folder = %aside.display(), "the data no key opens is set aside");
    Ok(aside)
}

/// A folder beside `root` that does not exist yet, named for now.
fn new_aside_folder(root: &Path) -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or_default();
    let parent = root.parent().ok_or("the data folder has no parent")?;
    let name = root
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("backend");
    (0..1000)
        .map(|n| match n {
            0 => parent.join(format!("{name}-unreadable-{stamp}")),
            n => parent.join(format!("{name}-unreadable-{stamp}-{n}")),
        })
        .find(|folder| !folder.exists())
        .ok_or_else(|| "no name is left for the folder to set the data aside in".to_owned())
}

fn write_record(record: &Path, aside: &Path) -> Result<(), String> {
    let text = aside
        .to_str()
        .ok_or_else(|| format!("{} is not a path Dirac can record", aside.display()))?;
    store_conversion::replace_file(record, text.as_bytes())
        .map_err(|e| format!("could not write {}: {e}", record.display()))
}

/// The refusal a start would meet, without converting or keeping anything.
fn prepare_check(root: &Path, secrets: &dyn SecretStore) -> Option<Refusal> {
    let marker = store_conversion::read_marker(root).ok()??;
    if !(marker.keyed && store_conversion::has_data(root)) {
        return None;
    }
    if marker.check_scheme().is_err() {
        return Some(Refusal::KeyLost(String::new()));
    }
    match secrets.get() {
        Lookup::Found(kept) if kept.iter().any(|kept| marker.is_key(&kept.key)) => None,
        Lookup::Found(_) | Lookup::Unusable(_) | Lookup::Missing => {
            Some(Refusal::KeyLost(String::new()))
        }
        Lookup::Unavailable(why) => Some(Refusal::StoreUnreachable(why)),
    }
}

/// The system's secret store, under the app's identifier.
#[cfg(desktop)]
pub(crate) struct SystemSecretStore {
    service: String,
}

#[cfg(desktop)]
impl SystemSecretStore {
    pub(crate) fn for_app(identifier: &str) -> Arc<dyn SecretStore> {
        Arc::new(Self {
            service: identifier.to_owned(),
        })
    }
}

/// The key in an entry's text, or why it is none.
fn key_in(text: &str, store: &str) -> Result<StoreKey, String> {
    StoreKey::from_hex(text)
        .map_err(|_| format!("{store} holds an entry for Dirac that is not a key"))
}

#[cfg(all(desktop, not(target_os = "linux")))]
impl SystemSecretStore {
    fn entry(&self) -> Result<keyring_core::Entry, String> {
        keyring_core::Entry::new_in_store(&system_store()?, &self.service, ENTRY_USER)
            .map_err(|e| describe(&e))
    }
}

#[cfg(all(desktop, not(target_os = "linux")))]
impl SecretStore for SystemSecretStore {
    fn get(&self) -> Lookup {
        let entry = match self.entry() {
            Ok(entry) => entry,
            Err(why) => return Lookup::Unavailable(why),
        };
        let entries = match entry.get_password() {
            Ok(text) => return read_entries(vec![Ok(zeroize::Zeroizing::new(text))], &self.name()),
            Err(keyring_core::Error::Ambiguous(entries)) => entries,
            Err(keyring_core::Error::NoEntry) => return Lookup::Missing,
            Err(keyring_core::Error::BadEncoding(_)) => {
                return Lookup::Unusable(format!(
                    "{} holds an entry for Dirac that is not a key",
                    self.name()
                ));
            }
            Err(e) => return Lookup::Unavailable(describe(&e)),
        };
        let texts = entries
            .iter()
            .map(|entry| {
                entry
                    .get_password()
                    .map(zeroize::Zeroizing::new)
                    .map_err(|e| describe(&e))
            })
            .collect();
        read_entries(texts, &self.name())
    }

    fn set(&self, key: &StoreKey) -> Result<(), String> {
        self.entry()?
            .set_password(&key.to_hex())
            .map_err(|e| describe(&e))
    }

    fn name(&self) -> String {
        if cfg!(target_os = "macos") {
            "the macOS Keychain".to_owned()
        } else {
            "Windows Credential Manager".to_owned()
        }
    }
}

/// What entries read as `texts` hold: their keys, all kept for good here.
#[cfg(all(desktop, not(target_os = "linux")))]
fn read_entries(texts: Vec<Result<zeroize::Zeroizing<String>, String>>, store: &str) -> Lookup {
    let mut kept = Vec::new();
    let mut unusable = None;
    for text in texts {
        match text.and_then(|text| key_in(&text, store)) {
            Ok(key) => kept.push(Kept {
                key,
                lasting: Ok(()),
            }),
            Err(why) => unusable = Some(why),
        }
    }
    match unusable {
        Some(why) if kept.is_empty() => Lookup::Unusable(why),
        _ if kept.is_empty() => Lookup::Missing,
        _ => Lookup::Found(kept),
    }
}

/// The secret store of this system, made once.
#[cfg(all(desktop, not(target_os = "linux")))]
fn system_store() -> Result<Arc<keyring_core::CredentialStore>, String> {
    static STORE: std::sync::Mutex<Option<Arc<keyring_core::CredentialStore>>> =
        std::sync::Mutex::new(None);
    let mut store = STORE.lock().unwrap();
    if let Some(store) = &*store {
        return Ok(store.clone());
    }
    #[cfg(target_os = "macos")]
    let made: keyring_core::Result<Arc<keyring_core::CredentialStore>> =
        apple_native_keyring_store::keychain::Store::new().map(|s| s as _);
    #[cfg(windows)]
    let made: keyring_core::Result<Arc<keyring_core::CredentialStore>> =
        windows_native_keyring_store::Store::new().map(|s| s as _);
    #[cfg(not(any(target_os = "macos", windows)))]
    let made: keyring_core::Result<Arc<keyring_core::CredentialStore>> = Err(
        keyring_core::Error::NotSupportedByStore("no secret store on this system".to_owned()),
    );
    let made = made.map_err(|e| describe(&e))?;
    *store = Some(made.clone());
    Ok(made)
}

/// What a secret store's error says, for a log or the settings: the
/// store's own words carry no secret.
#[cfg(all(desktop, not(target_os = "linux")))]
fn describe(error: &keyring_core::Error) -> String {
    match error {
        keyring_core::Error::NoStorageAccess(e) => format!("the secret store refused access: {e}"),
        keyring_core::Error::PlatformFailure(e) => format!("no secret store could be used: {e}"),
        other => format!("the secret store failed: {other}"),
    }
}

/// The Secret Service, used directly: every entry it holds for the app, in
/// whichever keyring (collection), and whether that keyring outlives the
/// session. GNOME Keyring's `session` collection lives in memory until
/// logout; a key there would leave the data unreadable after it.
#[cfg(target_os = "linux")]
mod linux {
    use std::{collections::HashMap, time::Duration};

    use dbus_secret_service::{EncryptionType, Error, Item, SecretService};
    use dirac_core::store_key::StoreKey;

    use super::{ENTRY_LABEL, ENTRY_USER, Kept, Lookup, SecretStore, SystemSecretStore, key_in};

    /// A session bus that takes connections but never answers must not
    /// hold the start: it counts as no Secret Service.
    #[cfg(not(test))]
    const PATIENCE: Duration = Duration::from_secs(5);
    #[cfg(test)]
    const PATIENCE: Duration = Duration::from_millis(150);

    /// How long a prompt of the Secret Service (to unlock a keyring, or to
    /// allow Dirac in) may wait for the user before it is dismissed: the
    /// start waits for it, with the data folder locked, and a prompter that
    /// never shows must not hold it for good. Dismissed, it is as if the
    /// user had said no.
    #[cfg(not(test))]
    const PROMPT_PATIENCE_SECONDS: u64 = 180;
    #[cfg(test)]
    const PROMPT_PATIENCE_SECONDS: u64 = 1;

    /// Where GNOME Keyring keeps its session collection.
    const SESSION_PATH: &str = "/org/freedesktop/secrets/collection/session";

    fn connect() -> Result<SecretService, String> {
        SecretService::connect_with_timeouts(EncryptionType::Dh, PATIENCE, PROMPT_PATIENCE_SECONDS)
            .map_err(|e| format!("no secret store could be used: {e}"))
    }

    fn failed(error: Error) -> String {
        format!("the Secret Service failed: {error}")
    }

    /// The path of the session collection, if the service has one.
    fn session_path(service: &SecretService) -> String {
        service
            .get_collection_by_alias("session")
            .map(|collection| collection.path.to_string())
            .unwrap_or_else(|_| SESSION_PATH.to_owned())
    }

    /// Whether the collection or item at `path` is in the session
    /// collection, at `session`.
    pub(super) fn in_session(path: &str, session: &str) -> bool {
        let within = |collection: &str| {
            path == collection
                || path
                    .strip_prefix(collection)
                    .is_some_and(|rest| rest.starts_with('/'))
        };
        within(session) || within(SESSION_PATH)
    }

    /// Which program answers for the Secret Service on the session bus,
    /// as people know it, made once. Asked over the Secret Service's own
    /// connection, made with a time limit: a bus that never answers names
    /// none.
    fn provider() -> Option<&'static str> {
        static PROVIDER: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
        PROVIDER
            .get_or_init(|| {
                let service = connect().ok()?;
                let proxy = service.connection().with_proxy(
                    "org.freedesktop.DBus",
                    "/org/freedesktop/DBus",
                    Duration::from_secs(2),
                );
                let (pid,): (u32,) = proxy
                    .method_call(
                        "org.freedesktop.DBus",
                        "GetConnectionUnixProcessID",
                        ("org.freedesktop.secrets",),
                    )
                    .ok()?;
                let program = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
                Some(known_as(program.trim()))
            })
            .as_deref()
    }

    /// A program that may answer for the Secret Service, by the name people
    /// know it by.
    pub(super) fn known_as(program: &str) -> String {
        let known = [
            ("gnome-keyring", "GNOME Keyring"),
            ("kwalletd", "KWallet"),
            ("ksecretd", "KWallet"),
            ("keepassxc", "KeePassXC"),
            ("oo7", "oo7"),
        ];
        known
            .iter()
            .find(|(start, _)| program.starts_with(start))
            .map_or_else(|| program.to_owned(), |(_, name)| (*name).to_owned())
    }

    impl SystemSecretStore {
        fn attributes(&self) -> HashMap<&str, &str> {
            HashMap::from([("service", self.service.as_str()), ("username", ENTRY_USER)])
        }
    }

    impl SecretStore for SystemSecretStore {
        fn get(&self) -> Lookup {
            let name = self.name();
            let service = match connect() {
                Ok(service) => service,
                Err(why) => return Lookup::Unavailable(why),
            };
            let found = match service.search_items(self.attributes()) {
                Ok(found) => found,
                Err(error) => return Lookup::Unavailable(failed(error)),
            };
            if !found.locked.is_empty() {
                // Asks the user to unlock the keyring the key is in.
                let locked: Vec<&Item<'_>> = found.locked.iter().collect();
                if let Err(error) = service.unlock_all(&locked) {
                    return Lookup::Unavailable(format!(
                        "{name} keeps the key in a keyring that is locked: {error}"
                    ));
                }
            }
            let session = session_path(&service);
            let mut kept = Vec::new();
            let mut unusable = None;
            for item in found.unlocked.iter().chain(found.locked.iter()) {
                let secret = match item.get_secret() {
                    Ok(secret) => zeroize::Zeroizing::new(secret),
                    Err(error) => return Lookup::Unavailable(failed(error)),
                };
                let key = std::str::from_utf8(&secret)
                    .map_err(|_| format!("{name} holds an entry for Dirac that is not a key"))
                    .and_then(|text| key_in(text, &name));
                match key {
                    Ok(key) => kept.push(Kept {
                        key,
                        lasting: if in_session(&item.path, &session) {
                            Err(format!(
                                "{name} keeps the key in its session keyring, which lasts only \
                                 until logout"
                            ))
                        } else {
                            Ok(())
                        },
                    }),
                    Err(why) => unusable = Some(why),
                }
            }
            match unusable {
                Some(why) if kept.is_empty() => Lookup::Unusable(why),
                _ if kept.is_empty() => Lookup::Missing,
                _ => Lookup::Found(kept),
            }
        }

        fn set(&self, key: &StoreKey) -> Result<(), String> {
            let service = connect()?;
            let collection = service
                .get_default_collection()
                .map_err(|error| match error {
                    Error::NoResult => {
                        format!("{} has no default keyring to keep the key in", self.name())
                    }
                    error => failed(error),
                })?;
            collection.ensure_unlocked().map_err(failed)?;
            let text = key.to_hex();
            collection
                .create_item(
                    ENTRY_LABEL,
                    self.attributes(),
                    text.as_bytes(),
                    true,
                    "text/plain",
                )
                .map(drop)
                .map_err(failed)
        }

        /// The default collection, where a new key goes, must be one kept
        /// on disk: not GNOME Keyring's session collection, and not missing,
        /// when the store would make one of its own.
        fn persistent(&self) -> Result<(), String> {
            let service = connect()?;
            let default = match service.get_default_collection() {
                Ok(collection) => collection.path.to_string(),
                Err(Error::NoResult) => {
                    return Err(format!(
                        "{} has no default keyring to keep the key in",
                        self.name()
                    ));
                }
                Err(error) => return Err(failed(error)),
            };
            if in_session(&default, &session_path(&service)) {
                return Err(format!(
                    "{} keeps new keys only until logout: its default keyring is the session one",
                    self.name()
                ));
            }
            Ok(())
        }

        fn locked(&self) -> Option<String> {
            let service = connect().ok()?;
            let collections = service.get_all_collections().ok()?;
            let locked: Vec<String> = collections
                .iter()
                .filter(|collection| collection.is_locked().unwrap_or(false))
                .map(|collection| {
                    collection
                        .get_label()
                        .ok()
                        .filter(|label| !label.is_empty())
                        .unwrap_or_else(|| collection.path.to_string())
                })
                .collect();
            match locked.as_slice() {
                [] => None,
                [one] => Some(format!("a locked keyring (\"{one}\")")),
                many => Some(format!(
                    "locked keyrings ({})",
                    many.iter()
                        .map(|label| format!("\"{label}\""))
                        .collect::<Vec<_>>()
                        .join(", ")
                )),
            }
        }

        fn name(&self) -> String {
            match provider() {
                Some(provider) => format!("the Secret Service ({provider})"),
                None => "the Secret Service".to_owned(),
            }
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::sync::Mutex;

    use super::*;

    /// A secret store a test controls.
    #[derive(Default)]
    pub(crate) struct FakeStore {
        /// The keys it holds, each with why its keyring goes at logout,
        /// when it does.
        pub(crate) entries: Mutex<Vec<(StoreKey, Option<String>)>>,
        pub(crate) unavailable: Mutex<Option<String>>,
        /// Takes a key and gives back nothing, as a store that keeps no
        /// writes would.
        pub(crate) forgets: bool,
        pub(crate) sets: Mutex<usize>,
        /// New keys go where they last only until logout, for this reason.
        pub(crate) not_persistent: Mutex<Option<String>>,
        /// A keyring it has that is locked.
        pub(crate) locked: Mutex<Option<String>>,
    }

    impl FakeStore {
        /// The key it holds first.
        pub(crate) fn key(&self) -> Option<StoreKey> {
            self.entries
                .lock()
                .unwrap()
                .first()
                .map(|(key, _)| key.clone())
        }

        /// Holds `key` alone, where it lasts.
        pub(crate) fn hold(&self, key: StoreKey) {
            *self.entries.lock().unwrap() = vec![(key, None)];
        }
    }

    impl SecretStore for FakeStore {
        fn get(&self) -> Lookup {
            if let Some(why) = &*self.unavailable.lock().unwrap() {
                return Lookup::Unavailable(why.clone());
            }
            let entries = self.entries.lock().unwrap();
            if entries.is_empty() {
                return Lookup::Missing;
            }
            Lookup::Found(
                entries
                    .iter()
                    .map(|(key, session)| Kept {
                        key: key.clone(),
                        lasting: session.clone().map_or(Ok(()), Err),
                    })
                    .collect(),
            )
        }

        fn set(&self, key: &StoreKey) -> Result<(), String> {
            if let Some(why) = &*self.unavailable.lock().unwrap() {
                return Err(why.clone());
            }
            *self.sets.lock().unwrap() += 1;
            if !self.forgets {
                // Into the default keyring, replacing the entry there.
                let keyring = self.not_persistent.lock().unwrap().clone();
                let mut entries = self.entries.lock().unwrap();
                entries.retain(|(_, there)| *there != keyring);
                entries.push((key.clone(), keyring));
            }
            Ok(())
        }

        fn persistent(&self) -> Result<(), String> {
            match &*self.not_persistent.lock().unwrap() {
                Some(why) => Err(why.clone()),
                None => Ok(()),
            }
        }

        fn locked(&self) -> Option<String> {
            self.locked.lock().unwrap().clone()
        }

        fn name(&self) -> String {
            "the test store".to_owned()
        }
    }

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir()
            .join(format!(
                "dirac-store-key-{name}-{}",
                dirac_core::util::random_id()
            ))
            .join("backend");
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Data as an earlier version kept it: a saved value in the clear.
    fn plain_data(root: &Path) {
        std::fs::create_dir_all(root.join("values")).unwrap();
        std::fs::write(root.join("values").join("accounts.json"), "[\"slot\"]").unwrap();
    }

    fn unavailable(why: &str) -> FakeStore {
        let store = FakeStore::default();
        *store.unavailable.lock().unwrap() = Some(why.to_owned());
        store
    }

    #[test]
    fn a_first_start_makes_a_key_and_keeps_it_in_the_secret_store() {
        let root = folder("first");
        let secrets = FakeStore::default();
        let (key, encryption) = prepare(&root, &secrets).unwrap();
        let key = key.expect("a key");
        assert_eq!(
            encryption,
            Encryption::Encrypted {
                store: "the test store".to_owned()
            }
        );
        assert_eq!(secrets.key().unwrap().check_value(), key.check_value());
        // The marker tells the key apart without holding it.
        let marker = std::fs::read_to_string(root.join(store_conversion::MARKER)).unwrap();
        assert!(!marker.contains(&*key.to_hex()));
        // The next start uses the same key and makes none.
        let (again, _) = prepare(&root, &secrets).unwrap();
        assert_eq!(again.unwrap().check_value(), key.check_value());
        assert_eq!(*secrets.sets.lock().unwrap(), 1);
    }

    #[test]
    fn data_kept_in_the_clear_is_encrypted_once_there_is_a_key() {
        let root = folder("convert");
        plain_data(&root);
        let secrets = FakeStore::default();
        let (key, _) = prepare(&root, &secrets).unwrap();
        let file = std::fs::read(root.join("values").join("accounts.json")).unwrap();
        assert!(dirac_core::store_key::is_sealed(&file));
        assert!(
            store_conversion::read_marker(&root)
                .unwrap()
                .unwrap()
                .is_key(&key.unwrap())
        );
    }

    /// Without a secret store, the app goes on in the clear, says why,
    /// keeps no key anywhere, and encrypts on the first start that has one.
    #[test]
    fn without_a_secret_store_the_data_stays_as_it_is_until_one_comes() {
        let root = folder("none");
        plain_data(&root);
        let secrets = unavailable("no session bus");
        let (key, encryption) = prepare(&root, &secrets).unwrap();
        assert!(key.is_none());
        assert_eq!(
            encryption,
            Encryption::Plain {
                reason: "no session bus".to_owned(),
                conversion_failed: false,
            }
        );
        assert_eq!(
            std::fs::read(root.join("values").join("accounts.json")).unwrap(),
            b"[\"slot\"]"
        );
        assert!(!root.join(store_conversion::MARKER).exists());
        let mut files = Vec::new();
        list(root.parent().unwrap(), &mut files);
        assert_eq!(files.len(), 1, "no key was written anywhere: {files:?}");
        // The secret store comes.
        *secrets.unavailable.lock().unwrap() = None;
        let (key, _) = prepare(&root, &secrets).unwrap();
        assert!(key.is_some());
        assert!(dirac_core::store_key::is_sealed(
            &std::fs::read(root.join("values").join("accounts.json")).unwrap()
        ));
    }

    /// A secret store that keeps keys only until logout (GNOME Keyring's
    /// session collection as the default) is not trusted with one: the data
    /// would be unreadable after the next logout. It stays in the clear, as
    /// without a secret store, until one keeps keys on disk.
    #[test]
    fn a_secret_store_that_forgets_at_logout_gets_no_key() {
        let root = folder("session");
        plain_data(&root);
        let secrets = FakeStore::default();
        *secrets.not_persistent.lock().unwrap() = Some("only until logout".to_owned());
        let (key, encryption) = prepare(&root, &secrets).unwrap();
        assert!(key.is_none());
        assert_eq!(
            encryption,
            Encryption::Plain {
                reason: "only until logout".to_owned(),
                conversion_failed: false,
            }
        );
        assert_eq!(*secrets.sets.lock().unwrap(), 0, "no key was kept there");
        assert!(!root.join(store_conversion::MARKER).exists());
        assert_eq!(
            std::fs::read(root.join("values").join("accounts.json")).unwrap(),
            b"[\"slot\"]"
        );
        // A key found there is not taken for data in the clear either.
        let forgotten = StoreKey::generate().unwrap();
        *secrets.entries.lock().unwrap() =
            vec![(forgotten.clone(), Some("only until logout".to_owned()))];
        let (key, _) = prepare(&root, &secrets).unwrap();
        assert!(key.is_none());
        // A keyring kept on disk becomes the default: a new key goes there.
        *secrets.not_persistent.lock().unwrap() = None;
        let (key, encryption) = prepare(&root, &secrets).unwrap();
        let key = key.unwrap();
        assert_ne!(
            key.check_value(),
            forgotten.check_value(),
            "not the key that goes at logout"
        );
        assert_eq!(secrets.entries.lock().unwrap().len(), 2);
        assert!(matches!(encryption, Encryption::Encrypted { .. }));
        assert!(dirac_core::store_key::is_sealed(
            &std::fs::read(root.join("values").join("accounts.json")).unwrap()
        ));
    }

    fn list(dir: &Path, files: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_dir() {
                list(&entry.path(), files);
            } else {
                files.push(entry.path());
            }
        }
    }

    /// A secret store that takes the key and keeps nothing is not trusted
    /// with the data.
    #[test]
    fn a_key_the_secret_store_does_not_give_back_is_not_used() {
        let root = folder("forgets");
        plain_data(&root);
        let secrets = FakeStore {
            forgets: true,
            ..FakeStore::default()
        };
        let (key, encryption) = prepare(&root, &secrets).unwrap();
        assert!(key.is_none());
        assert!(matches!(encryption, Encryption::Plain { .. }));
        assert_eq!(
            std::fs::read(root.join("values").join("accounts.json")).unwrap(),
            b"[\"slot\"]"
        );
    }

    /// Encrypted data whose key is gone, or another, or out of reach, is
    /// neither opened nor touched; only setting it aside, asked for, moves
    /// it, and then a start begins afresh.
    #[test]
    fn data_whose_key_is_lost_is_refused_and_kept() {
        let root = folder("lost");
        plain_data(&root);
        let secrets = FakeStore::default();
        prepare(&root, &secrets).unwrap();
        let sealed = std::fs::read(root.join("values").join("accounts.json")).unwrap();
        // The page's storage is kept with the data, under its key.
        let key = secrets.key().unwrap();
        dirac_core::page_storage::PageStorage::open(&root, Some(&key.sdk_stores()))
            .unwrap()
            .write(false, &[("settings".into(), Some("{}".into()))])
            .unwrap();

        let out_of_reach = unavailable("the keyring is locked");
        out_of_reach.hold(key.clone());
        assert_eq!(
            prepare(&root, &out_of_reach).unwrap_err(),
            Refusal::StoreUnreachable("the keyring is locked".to_owned())
        );
        assert!(set_aside(&root, &out_of_reach).is_err(), "it may come back");

        let other = FakeStore::default();
        other.hold(StoreKey::generate().unwrap());
        assert!(matches!(
            prepare(&root, &other).unwrap_err(),
            Refusal::KeyLost(_)
        ));
        let gone = FakeStore::default();
        assert!(matches!(
            prepare(&root, &gone).unwrap_err(),
            Refusal::KeyLost(_)
        ));
        assert_eq!(
            *gone.sets.lock().unwrap(),
            0,
            "no key is made over the data"
        );
        assert_eq!(
            std::fs::read(root.join("values").join("accounts.json")).unwrap(),
            sealed,
            "refused data is left as it is"
        );
        assert!(set_aside(&root, &secrets).is_err(), "data that opens stays");

        let aside = set_aside(&root, &gone).unwrap();
        assert_eq!(
            std::fs::read(aside.join("values").join("accounts.json")).unwrap(),
            sealed,
            "set aside, not deleted"
        );
        assert!(aside.join(store_conversion::MARKER).exists());
        assert!(aside.join(dirac_core::page_storage::DIR).exists());
        assert!(!store_conversion::has_data(&root));
        let (key, encryption) = prepare(&root, &gone).unwrap();
        assert!(key.is_some());
        assert!(matches!(encryption, Encryption::Encrypted { .. }));
    }

    /// Data encrypted with a key, while the secret store holds two entries
    /// for the app (two keyrings, each with one): the one whose key the
    /// data's marker tells is taken; with neither, the key is lost.
    #[test]
    fn of_two_entries_the_data_s_own_key_is_taken() {
        let root = folder("two");
        plain_data(&root);
        let secrets = FakeStore::default();
        let (key, _) = prepare(&root, &secrets).unwrap();
        let key = key.unwrap();
        let other = StoreKey::generate().unwrap();
        *secrets.entries.lock().unwrap() = vec![(other.clone(), None), (key.clone(), None)];
        let (opened, encryption) = prepare(&root, &secrets).unwrap();
        assert_eq!(opened.unwrap().check_value(), key.check_value());
        assert!(matches!(encryption, Encryption::Encrypted { .. }));
        *secrets.entries.lock().unwrap() =
            vec![(other, None), (StoreKey::generate().unwrap(), None)];
        assert!(matches!(
            prepare(&root, &secrets).unwrap_err(),
            Refusal::KeyLost(_)
        ));
        assert_eq!(*secrets.sets.lock().unwrap(), 1, "no key is made over it");
    }

    /// Encrypted data whose key is found only in a keyring that goes at
    /// logout opens, and its key is kept where it lasts too: else the next
    /// logout would lose the data.
    #[test]
    fn the_key_of_encrypted_data_is_kept_where_it_lasts() {
        let root = folder("move");
        plain_data(&root);
        let secrets = FakeStore::default();
        let key = prepare(&root, &secrets).unwrap().0.unwrap();
        *secrets.entries.lock().unwrap() = vec![(key.clone(), Some("session".to_owned()))];
        let (opened, _) = prepare(&root, &secrets).unwrap();
        assert_eq!(opened.unwrap().check_value(), key.check_value());
        let entries = secrets.entries.lock().unwrap().clone();
        assert!(
            entries
                .iter()
                .any(|(kept, session)| kept.check_value() == key.check_value()
                    && session.is_none()),
            "kept where it lasts"
        );
        drop(entries);
        // Nowhere lasting: it still opens, and is left where it is.
        *secrets.entries.lock().unwrap() = vec![(key.clone(), Some("session".to_owned()))];
        *secrets.not_persistent.lock().unwrap() = Some("session".to_owned());
        assert!(prepare(&root, &secrets).unwrap().0.is_some());
    }

    /// A marker that says the data is encrypted over a folder with no data
    /// (a start cut short), met when the secret store is out of reach: the
    /// data written then is in the clear, and the marker says so, so that
    /// the next start with a key encrypts it rather than take it as
    /// encrypted.
    #[test]
    fn a_keyed_marker_over_no_data_says_plain_when_the_data_is_plain() {
        let root = folder("marker");
        let secrets = FakeStore::default();
        let key = prepare(&root, &secrets).unwrap().0.unwrap();
        assert!(!store_conversion::has_data(&root));
        let out_of_reach = unavailable("no session bus");
        let (none, encryption) = prepare(&root, &out_of_reach).unwrap();
        assert!(none.is_none());
        assert!(matches!(encryption, Encryption::Plain { .. }));
        assert_eq!(
            store_conversion::read_marker(&root).unwrap(),
            Some(Marker::plain())
        );
        plain_data(&root);
        let (opened, _) = prepare(&root, &secrets).unwrap();
        assert_eq!(opened.unwrap().check_value(), key.check_value());
        assert!(dirac_core::store_key::is_sealed(
            &std::fs::read(root.join("values").join("accounts.json")).unwrap()
        ));
    }

    /// No key found, while a keyring is locked that may hold it, is no lost
    /// key: the start waits for it to be unlocked, and the data cannot be
    /// set aside meanwhile.
    #[test]
    fn a_locked_keyring_may_hold_the_key() {
        let root = folder("locked");
        plain_data(&root);
        let secrets = FakeStore::default();
        prepare(&root, &secrets).unwrap();
        let locked = FakeStore::default();
        *locked.locked.lock().unwrap() = Some("a locked keyring (\"Passwords\")".to_owned());
        // The page says to unlock it and try again, and a new sign-in stays
        // open, after a confirm, for a keyring that cannot be unlocked.
        match prepare(&root, &locked).unwrap_err() {
            Refusal::KeyLost(why) => {
                assert!(
                    why.contains("Passwords") && why.contains("Unlock "),
                    "{why}"
                )
            }
            other => panic!("{other:?}"),
        }
        assert!(
            prepare(&root, &secrets).unwrap().0.is_some(),
            "unlocked, it opens"
        );
        let aside = set_aside(&root, &locked).unwrap();
        assert!(aside.join("values").join("accounts.json").exists());
    }

    /// Data lost as a start finds it: encrypted, with its key gone.
    fn lost_data(root: &Path) {
        plain_data(root);
        let secrets = FakeStore::default();
        prepare(root, &secrets).unwrap();
        dirac_core::page_storage::PageStorage::open(
            root,
            Some(&secrets.key().unwrap().sdk_stores()),
        )
        .unwrap();
    }

    /// A set-aside cut short before the marker moved is finished by the next
    /// start, before it decides anything: the marker goes with its data, and
    /// a later set-aside does not trip over what is left.
    #[test]
    fn a_set_aside_cut_short_is_finished_before_a_start() {
        let root = folder("aside-start");
        lost_data(&root);
        let gone = FakeStore::default();
        assert!(
            set_aside_with(
                &root,
                &gone,
                &mut |part| if part == store_conversion::MARKER {
                    Err("cut short".to_owned())
                } else {
                    Ok(())
                }
            )
            .is_err()
        );
        let aside = PathBuf::from(
            std::fs::read_to_string(root.join(ASIDE_RECORD))
                .unwrap()
                .trim(),
        );
        assert!(root.join(store_conversion::MARKER).exists());
        let old = store_conversion::read_marker(&root).unwrap().unwrap();
        let fresh = FakeStore::default();
        assert!(prepare(&root, &fresh).unwrap().0.is_some());
        assert_eq!(store_conversion::read_marker(&aside).unwrap(), Some(old));
        assert!(!root.join(ASIDE_RECORD).exists());
        // Data under the new key, which is gone in its turn.
        plain_data(&root);
        let again = set_aside(&root, &gone).unwrap();
        assert_ne!(again, aside);
        assert!(again.join(store_conversion::MARKER).exists());
    }

    /// Of two copies of the data's key, the one that lasts is taken: the
    /// other is not copied where it lasts again at every start.
    #[test]
    fn of_two_copies_of_the_key_the_lasting_one_is_taken() {
        let root = folder("two-copies");
        plain_data(&root);
        let secrets = FakeStore::default();
        let key = prepare(&root, &secrets).unwrap().0.unwrap();
        *secrets.entries.lock().unwrap() = vec![
            (key.clone(), Some("session".to_owned())),
            (key.clone(), None),
        ];
        *secrets.sets.lock().unwrap() = 0;
        assert!(prepare(&root, &secrets).unwrap().0.is_some());
        assert_eq!(*secrets.sets.lock().unwrap(), 0, "nothing is copied");
    }

    /// Data encrypted under a scheme this version cannot read is offered
    /// the same way out as data whose key is gone.
    #[test]
    fn data_under_a_scheme_this_version_cannot_read_may_be_set_aside() {
        let root = folder("scheme-aside");
        plain_data(&root);
        let secrets = FakeStore::default();
        let key = prepare(&root, &secrets).unwrap().0.unwrap();
        store_conversion::write_marker(
            &root,
            &Marker {
                scheme: 0,
                ..Marker::keyed(&key, false)
            },
        )
        .unwrap();
        match prepare(&root, &secrets).unwrap_err() {
            Refusal::KeyLost(why) => assert!(why.contains("another version"), "{why}"),
            other => panic!("{other:?}"),
        }
        let aside = set_aside(&root, &secrets).unwrap();
        assert!(aside.join("values").join("accounts.json").exists());
    }

    /// Data a conversion fails on before it changed anything (a database the
    /// export refuses) opens as it is, in the clear, with the file and the
    /// error in what the settings say; the next start tries again.
    #[test]
    fn data_that_cannot_be_encrypted_opens_as_it_is() {
        let root = folder("broken");
        plain_data(&root);
        let stores = root.join("stores").join("slot");
        std::fs::create_dir_all(&stores).unwrap();
        // A database that encrypts comes first: its copy must not take its
        // place before every copy is made.
        store_conversion::open_database(&stores.join("a-good.sqlite3"), None)
            .unwrap()
            .execute_batch("CREATE TABLE t (x); INSERT INTO t VALUES (1);")
            .unwrap();
        let good = std::fs::read(stores.join("a-good.sqlite3")).unwrap();
        let mut broken = b"SQLite format 3\0".to_vec();
        broken.extend(std::iter::repeat_n(0x5a, 4096));
        std::fs::write(stores.join("broken.sqlite3"), &broken).unwrap();
        let secrets = FakeStore::default();
        let (key, encryption) = prepare(&root, &secrets).unwrap();
        assert!(key.is_none());
        match encryption {
            Encryption::Plain {
                reason,
                conversion_failed: true,
            } => {
                assert!(reason.contains("broken.sqlite3"), "{reason}")
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(
            store_conversion::read_marker(&root).unwrap(),
            Some(Marker::plain())
        );
        assert_eq!(
            std::fs::read(root.join("values").join("accounts.json")).unwrap(),
            b"[\"slot\"]",
            "as it was"
        );
        assert_eq!(
            std::fs::read(stores.join("broken.sqlite3")).unwrap(),
            broken
        );
        assert_eq!(std::fs::read(stores.join("a-good.sqlite3")).unwrap(), good);
        // Once the file is gone, the next start encrypts the rest.
        std::fs::remove_file(stores.join("broken.sqlite3")).unwrap();
        let (key, _) = prepare(&root, &secrets).unwrap();
        assert!(key.is_some());
        assert!(dirac_core::store_key::is_sealed(
            &std::fs::read(root.join("values").join("accounts.json")).unwrap()
        ));
    }

    /// A set-aside cut short (a file held open) is finished by the next one
    /// into the same folder; two set-asides in a row each get a folder of
    /// their own.
    #[test]
    fn a_set_aside_cut_short_is_finished_into_the_same_folder() {
        let root = folder("aside");
        let lose = |root: &Path| {
            plain_data(root);
            let secrets = FakeStore::default();
            prepare(root, &secrets).unwrap();
            dirac_core::page_storage::PageStorage::open(
                root,
                Some(&secrets.key().unwrap().sdk_stores()),
            )
            .unwrap();
        };
        lose(&root);
        let gone = FakeStore::default();
        assert!(
            set_aside_with(&root, &gone, &mut |part| if part == "stores"
                || part == dirac_core::page_storage::DIR
            {
                Err("held open".to_owned())
            } else {
                Ok(())
            })
            .is_err()
        );
        assert!(!root.join("values").exists(), "the values moved");
        let aside = set_aside(&root, &gone).unwrap();
        assert!(aside.join("values").join("accounts.json").exists());
        assert!(aside.join(dirac_core::page_storage::DIR).exists());
        assert!(aside.join(store_conversion::MARKER).exists());
        assert!(!root.join(ASIDE_RECORD).exists());
        lose(&root);
        let again = set_aside(&root, &gone).unwrap();
        assert_ne!(again, aside);
        assert!(again.join("values").join("accounts.json").exists());
    }

    /// The system's own secret store keeps a key and gives it back, under
    /// a name of the test's own, which it then deletes. Needs a usable
    /// secret store: run by hand (`--ignored`) where there is one.
    #[cfg(desktop)]
    #[test]
    #[ignore = "needs the system's secret store"]
    fn the_system_secret_store_keeps_a_key() {
        let service = format!("chat.dirac.test-{}", dirac_core::util::random_id());
        let store = SystemSecretStore::for_app(&service);
        assert!(matches!(store.get(), Lookup::Missing), "{:?}", store.get());
        let key = StoreKey::generate().unwrap();
        store.set(&key).unwrap();
        match store.get() {
            Lookup::Found(kept) => {
                assert_eq!(kept.len(), 1);
                assert_eq!(kept[0].key.check_value(), key.check_value());
                assert!(kept[0].lasting.is_ok(), "{:?}", kept[0].lasting);
            }
            other => panic!("{other:?}"),
        }
        assert!(store.persistent().is_ok());
        delete_test_entry(&service);
        assert!(matches!(store.get(), Lookup::Missing));
    }

    #[cfg(all(desktop, not(target_os = "linux")))]
    fn delete_test_entry(service: &str) {
        keyring_core::Entry::new_in_store(&system_store().unwrap(), service, ENTRY_USER)
            .unwrap()
            .delete_credential()
            .unwrap();
    }

    #[cfg(target_os = "linux")]
    fn delete_test_entry(service: &str) {
        let ss =
            dbus_secret_service::SecretService::connect(dbus_secret_service::EncryptionType::Dh)
                .unwrap();
        let found = ss
            .search_items(std::collections::HashMap::from([
                ("service", service),
                ("username", ENTRY_USER),
            ]))
            .unwrap();
        for item in found.unlocked.iter().chain(found.locked.iter()) {
            item.delete().unwrap();
        }
    }

    /// The session collection is told by its path, whatever its alias
    /// answers, and the program that answers is named as people know it.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_session_keyring_is_told_by_its_path() {
        let session = "/org/freedesktop/secrets/collection/session";
        assert!(linux::in_session(session, session));
        assert!(linux::in_session(&format!("{session}/4"), session));
        assert!(linux::in_session(
            "/org/freedesktop/secrets/collection/session/1",
            "/org/freedesktop/secrets/collection/other"
        ));
        assert!(!linux::in_session(
            "/org/freedesktop/secrets/collection/login/4",
            session
        ));
        assert!(!linux::in_session(
            "/org/freedesktop/secrets/collection/sessions/4",
            session
        ));
        assert_eq!(linux::known_as("gnome-keyring-d"), "GNOME Keyring");
        assert_eq!(linux::known_as("kwalletd6"), "KWallet");
        assert_eq!(linux::known_as("keepassxc"), "KeePassXC");
        assert_eq!(linux::known_as("other"), "other");
    }

    /// The tests that point the session bus elsewhere, one at a time.
    #[cfg(target_os = "linux")]
    static SESSION_BUS: Mutex<()> = Mutex::new(());

    /// Runs `calls` on the app's Secret Service with the session bus at
    /// `address`, and answers what it gave, or None when it did not end
    /// within `limit`.
    #[cfg(target_os = "linux")]
    fn with_session_bus<T: Send + 'static>(
        address: &str,
        limit: std::time::Duration,
        calls: impl FnOnce(&dyn SecretStore) -> T + Send + 'static,
    ) -> Option<T> {
        // SAFETY: the tests that read or change it hold `SESSION_BUS`.
        unsafe { std::env::set_var("DBUS_SESSION_BUS_ADDRESS", address) };
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let store = SystemSecretStore::for_app("chat.dirac.test-bus");
            let _ = sender.send(calls(store.as_ref()));
        });
        receiver.recv_timeout(limit).ok()
    }

    /// A session bus that takes connections and never answers holds no
    /// keyring call for long, naming the store included: each counts as no
    /// Secret Service.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_session_bus_that_never_answers_holds_nothing() {
        let _bus = SESSION_BUS.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!(
            "dirac-silent-bus-{}",
            dirac_core::util::random_id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let socket = dir.join("bus");
        let listener = std::os::unix::net::UnixListener::bind(&socket).unwrap();
        std::thread::spawn(move || {
            let mut held = Vec::new();
            for connection in listener.incoming() {
                held.push(connection);
            }
        });
        let answered = with_session_bus(
            &format!("unix:path={}", socket.display()),
            std::time::Duration::from_secs(90),
            |store| {
                let name = store.name();
                let get = store.get();
                let locked = store.locked();
                let persistent = store.persistent();
                let set = store.set(&StoreKey::generate().unwrap());
                (name, get, locked, persistent, set)
            },
        );
        let (name, get, locked, persistent, set) =
            answered.expect("every keyring call ends on a bus that never answers");
        // Named as the provider an earlier test found, if one did.
        assert!(name.starts_with("the Secret Service"), "{name}");
        assert!(matches!(get, Lookup::Unavailable(_)), "{get:?}");
        assert!(locked.is_none());
        assert!(persistent.is_err());
        assert!(set.is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    /// A prompt to unlock the keyring the key is in, which nobody answers
    /// (a prompter that never shows), is dismissed after a while, and the
    /// key counts as out of reach: the start does not wait for it for good.
    /// Needs `dbus-daemon`; says so and passes where there is none.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_prompt_nobody_answers_ends() {
        let _bus = SESSION_BUS.lock().unwrap_or_else(|e| e.into_inner());
        let Some(bus) = fake_secret_service::start() else {
            eprintln!("no dbus-daemon here: the prompt's limit is not tried");
            return;
        };
        let started = std::time::Instant::now();
        let answered =
            with_session_bus(&bus.address, std::time::Duration::from_secs(60), |store| {
                store.get()
            });
        let get = answered.expect("a prompt nobody answers ends");
        assert!(
            matches!(&get, Lookup::Unavailable(why) if why.contains("locked")),
            "{get:?}"
        );
        assert!(bus.prompted(), "the keyring was asked to unlock");
        assert!(started.elapsed() < std::time::Duration::from_secs(30));
    }

    /// A Secret Service on a bus of its own whose one item is locked, and
    /// whose prompt to unlock it never completes.
    #[cfg(target_os = "linux")]
    mod fake_secret_service {
        use std::{
            io::BufRead as _,
            process::{Child, Command, Stdio},
            sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
            },
            time::Duration,
        };

        use dbus::{
            Message, Path,
            arg::Variant,
            blocking::Connection,
            channel::{Channel, MatchingReceiver as _},
            message::MatchRule,
        };

        pub(super) struct Bus {
            pub(super) address: String,
            daemon: Child,
            prompted: Arc<AtomicBool>,
            stop: Arc<AtomicBool>,
        }

        impl Bus {
            pub(super) fn prompted(&self) -> bool {
                self.prompted.load(Ordering::SeqCst)
            }
        }

        impl Drop for Bus {
            fn drop(&mut self) {
                self.stop.store(true, Ordering::SeqCst);
                let _ = self.daemon.kill();
                let _ = self.daemon.wait();
            }
        }

        const ITEM: &str = "/org/freedesktop/secrets/collection/login/1";
        const PROMPT: &str = "/org/freedesktop/secrets/prompt/p1";

        pub(super) fn start() -> Option<Bus> {
            let mut daemon = Command::new("dbus-daemon")
                .args(["--session", "--nofork", "--print-address"])
                .stdout(Stdio::piped())
                .spawn()
                .ok()?;
            let mut address = String::new();
            std::io::BufReader::new(daemon.stdout.take()?)
                .read_line(&mut address)
                .ok()?;
            let address = address.trim().to_owned();
            let prompted = Arc::new(AtomicBool::new(false));
            let stop = Arc::new(AtomicBool::new(false));
            let (ready, wait) = std::sync::mpsc::channel();
            {
                let address = address.clone();
                let prompted = prompted.clone();
                let stop = stop.clone();
                std::thread::spawn(move || {
                    let mut channel = Channel::open_private(&address).unwrap();
                    channel.register().unwrap();
                    let connection = Connection::from(channel);
                    connection
                        .request_name("org.freedesktop.secrets", false, true, true)
                        .unwrap();
                    connection.start_receive(
                        MatchRule::new_method_call(),
                        Box::new(move |call, connection| {
                            answer(&call, connection, &prompted);
                            true
                        }),
                    );
                    let _ = ready.send(());
                    while !stop.load(Ordering::SeqCst) {
                        let _ = connection.process(Duration::from_millis(100));
                    }
                });
            }
            wait.recv_timeout(Duration::from_secs(10)).ok()?;
            Some(Bus {
                address,
                daemon,
                prompted,
                stop,
            })
        }

        fn answer(call: &Message, connection: &Connection, prompted: &AtomicBool) {
            use dbus::channel::Sender as _;
            let member = call.member().map(|m| m.to_string()).unwrap_or_default();
            let reply = match member.as_str() {
                "OpenSession" => call.method_return().append2(
                    Variant(vec![7u8; 128]),
                    Path::from("/org/freedesktop/secrets/session/s1"),
                ),
                "SearchItems" => call
                    .method_return()
                    .append2(Vec::<Path>::new(), vec![Path::from(ITEM)]),
                "Unlock" => call
                    .method_return()
                    .append2(Vec::<Path>::new(), Path::from(PROMPT)),
                "Prompt" => {
                    prompted.store(true, Ordering::SeqCst);
                    call.method_return()
                }
                "Dismiss" | "Close" => call.method_return(),
                _ => Message::error(
                    call,
                    &"org.freedesktop.DBus.Error.UnknownMethod".into(),
                    &std::ffi::CString::new("not in this fake").unwrap(),
                ),
            };
            let _ = connection.send(reply);
        }
    }

    #[test]
    fn the_page_tells_the_refusals_apart_and_never_sees_a_key() {
        let key = StoreKey::generate().unwrap();
        for refusal in [
            Refusal::KeyLost("a".to_owned()),
            Refusal::StoreUnreachable("b".to_owned()),
            Refusal::NotConverted("c".to_owned()),
        ] {
            let message = refusal.message();
            assert!(message.starts_with("[dirac:"), "{message}");
        }
        let shown = serde_json::to_string(&Encryption::Encrypted {
            store: "the test store".to_owned(),
        })
        .unwrap();
        assert_eq!(shown, r#"{"state":"encrypted","store":"the test store"}"#);
        assert!(!format!("{key:?}").contains(&*key.to_hex()));
    }
}
