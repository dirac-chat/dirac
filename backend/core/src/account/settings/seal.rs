//! The form the private event has at the homeserver.
//!
//! It is encrypted with a key only this account's verified devices can
//! derive (`Key`), for one event type, form, account and identity: none of
//! these can be swapped for another without the event failing to open.

use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use dirac_protocol::settings::SettingsLock;
use matrix_sdk::{
    encryption::AppDataKey,
    ruma::{UserId, serde::Base64},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use zeroize::Zeroizing;

use super::doc::Kind;

/// The form, which fixes the cipher and what the text inside is; see `doc`
/// for that of the text.
pub(super) const VERSION: u64 = 1;
/// The text inside grows in steps of this many bytes, so that its length
/// does not tell how many keywords it holds.
const STEP: usize = 4096;
/// The longest text inside: as an event it is a third longer, and stays
/// below what any event of the settings may take (`doc::MAX_EVENT`).
pub(super) const MAX_TEXT: usize = 11 * STEP;

/// The key of the account's private event, with the identity it is of.
pub(super) struct Key {
    pub secret: Zeroizing<[u8; 32]>,
    /// The public self-signing key.
    pub identity: String,
}

impl From<AppDataKey> for Key {
    fn from(key: AppDataKey) -> Self {
        Self {
            secret: Zeroizing::new(*key.secret()),
            identity: key.identity().to_owned(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct Sealed {
    v: u64,
    key: String,
    nonce: Base64,
    data: Base64,
}

/// What the event is bound to, each part with its length before it.
fn bound_to(user: &UserId, identity: &str) -> Vec<u8> {
    let version = VERSION.to_string();
    let parts = [
        Kind::Private.event_type(),
        version.as_str(),
        user.as_str(),
        identity,
    ];
    let mut bytes = Vec::new();
    for part in parts {
        let length = u32::try_from(part.len()).expect("a short text");
        bytes.extend_from_slice(&length.to_be_bytes());
        bytes.extend_from_slice(part.as_bytes());
    }
    bytes
}

fn cipher(key: &Key) -> XChaCha20Poly1305 {
    <XChaCha20Poly1305 as KeyInit>::new_from_slice(&key.secret[..]).expect("a key of 32 bytes")
}

/// The event that holds `content`; `None` when it is too large, or when
/// this device has no random numbers to give.
pub(super) fn seal(content: &Value, user: &UserId, key: &Key) -> Option<Value> {
    let mut nonce = [0_u8; 24];
    getrandom::fill(&mut nonce).ok()?;
    seal_with(content, user, key, nonce)
}

fn seal_with(content: &Value, user: &UserId, key: &Key, nonce: [u8; 24]) -> Option<Value> {
    let text = Zeroizing::new(content.to_string().into_bytes());
    if text.len() > MAX_TEXT {
        return None;
    }
    // Spaces after it are part of no JSON.
    let length = text.len().next_multiple_of(STEP);
    let mut padded = Zeroizing::new(vec![b' '; length]);
    padded[..text.len()].copy_from_slice(&text);
    let aad = bound_to(user, &key.identity);
    let payload = Payload {
        msg: &padded,
        aad: &aad,
    };
    let data = cipher(key).encrypt(&XNonce::from(nonce), payload).ok()?;
    serde_json::to_value(Sealed {
        v: VERSION,
        key: key.identity.clone(),
        nonce: Base64::new(nonce.to_vec()),
        data: Base64::new(data),
    })
    .ok()
}

/// Whether there is anything in the event at all: an emptied one holds
/// nothing, and is no reason to keep to the careful side.
pub(super) fn is_empty(event: &str) -> bool {
    !matches!(
        serde_json::from_str::<Value>(event),
        Ok(Value::Object(content)) if !content.is_empty()
    )
}

/// The text inside an event that holds something.
pub(super) fn open(
    event: &str,
    user: &UserId,
    key: &Key,
) -> Result<Zeroizing<String>, SettingsLock> {
    #[derive(Deserialize)]
    struct Form {
        v: u64,
    }
    if event.len() > super::doc::MAX_EVENT {
        return Err(SettingsLock::TooLarge);
    }
    match serde_json::from_str::<Form>(event) {
        Ok(Form { v }) if v > VERSION => return Err(SettingsLock::NewerDirac),
        Ok(Form { v: VERSION }) => {}
        _ => return Err(SettingsLock::Damaged),
    }
    let sealed: Sealed = serde_json::from_str(event).map_err(|_| SettingsLock::Damaged)?;
    if sealed.key != key.identity {
        return Err(SettingsLock::OtherIdentity);
    }
    let nonce: [u8; 24] = sealed
        .nonce
        .as_bytes()
        .try_into()
        .map_err(|_| SettingsLock::Damaged)?;
    let payload = Payload {
        msg: sealed.data.as_bytes(),
        aad: &bound_to(user, &key.identity),
    };
    let text = cipher(key)
        .decrypt(&XNonce::from(nonce), payload)
        .map_err(|_| SettingsLock::Damaged)?;
    match String::from_utf8(text) {
        Ok(text) => Ok(Zeroizing::new(text)),
        Err(_) => Err(SettingsLock::Damaged),
    }
}

#[cfg(test)]
mod tests;
