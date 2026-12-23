//! The key a native host may encrypt what it keeps on disk with: the SDK's
//! stores, the search index and the values it saves (`Host::store_key`).
//! One secret of 32 random bytes, from which each of those gets a key of
//! its own, so that none of them is ever used for two things.

use std::sync::Arc;

use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, Payload},
};
use hmac::Mac;
use sha2::Sha256;
use zeroize::Zeroizing;

/// The length of a store key, and of each key made from it.
pub const KEY_LEN: usize = 32;

/// What a sealed value starts with: no JSON does, so a value saved before
/// it was sealed is told from one that was.
const SEALED: &[u8] = b"\0dirac-sealed-1\0";
const NONCE_LEN: usize = 24;
/// How much longer what is sealed is than it was: what it starts with, its
/// nonce and its tag.
pub(crate) const SEAL_LEN: usize = SEALED.len() + NONCE_LEN + 16;

/// A store key. Its bytes are wiped when the last copy goes, and never
/// printed.
#[derive(Clone)]
pub struct StoreKey(Arc<Zeroizing<[u8; KEY_LEN]>>);

impl std::fmt::Debug for StoreKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StoreKey(..)")
    }
}

impl StoreKey {
    pub fn new(secret: [u8; KEY_LEN]) -> Self {
        Self(Arc::new(Zeroizing::new(secret)))
    }

    /// A new key of random bytes.
    pub fn generate() -> Result<Self, String> {
        let mut secret = Zeroizing::new([0u8; KEY_LEN]);
        getrandom::fill(&mut secret[..]).map_err(|e| e.to_string())?;
        Ok(Self::new(*secret))
    }

    /// The key that seals what is made of an encrypted picture where the host
    /// has no store key: made from `secret`, the picture's own key, so that
    /// whoever reads the data folder learns from the thumbnail what they learn
    /// from the encrypted picture kept beside it, and no more.
    pub fn of_a_picture(secret: &[u8]) -> Self {
        let mut mac =
            hmac::Hmac::<Sha256>::new_from_slice(secret).expect("HMAC takes a key of any length");
        mac.update(b"dirac: what is made of this picture");
        Self::new(mac.finalize().into_bytes().into())
    }

    /// The key as text, the way a key file holds it: hexadecimal.
    pub fn to_hex(&self) -> Zeroizing<String> {
        Zeroizing::new(hex(&self.0[..]))
    }

    /// Reads a key from the text of a key file: 64 hexadecimal digits,
    /// around which white space is let be.
    pub fn from_hex(text: &str) -> Result<Self, String> {
        let text = text.trim();
        if text.len() != KEY_LEN * 2 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("a store key is {} hexadecimal digits", KEY_LEN * 2));
        }
        let mut secret = Zeroizing::new([0u8; KEY_LEN]);
        for (i, byte) in secret.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&text[i * 2..i * 2 + 2], 16).map_err(|e| e.to_string())?;
        }
        Ok(Self::new(*secret))
    }

    /// The key made from this one for `purpose`, and for nothing else.
    fn derive(&self, purpose: &str) -> Zeroizing<[u8; KEY_LEN]> {
        let mut mac = hmac::Hmac::<Sha256>::new_from_slice(&self.0[..])
            .expect("HMAC takes a key of any length");
        mac.update(b"dirac store key: ");
        mac.update(purpose.as_bytes());
        let mut key = Zeroizing::new([0u8; KEY_LEN]);
        key.copy_from_slice(&mac.finalize().into_bytes());
        key
    }

    /// The key of the SDK's stores (`SqliteStoreConfig::key`).
    pub fn sdk_stores(&self) -> Zeroizing<[u8; KEY_LEN]> {
        self.derive("sdk stores")
    }

    /// The key of the search index (SQLCipher's).
    pub fn search_index(&self) -> Zeroizing<[u8; KEY_LEN]> {
        self.derive("search index")
    }

    /// The key of the media pre-fetch's bookkeeping database (SQLCipher's).
    pub fn prefetch_db(&self) -> Zeroizing<[u8; KEY_LEN]> {
        self.derive("media prefetch database")
    }

    /// What tells this key from another without giving either away: kept
    /// beside data made with the key, so that a start with another one is
    /// refused rather than reading nothing.
    pub fn check_value(&self) -> String {
        hex(&self.derive("check")[..])
    }

    /// Seals a value saved under `name`: it opens only with this key and
    /// under the same name.
    pub fn seal(&self, name: &str, value: &[u8]) -> Result<Vec<u8>, String> {
        seal_with(&self.value_cipher(), name, value)
    }

    /// Seals a file the media pre-fetch keeps under `name`, with a key of
    /// its own: it opens only with `open_media` and under the same name.
    pub fn seal_media(&self, name: &str, value: &[u8]) -> Result<Vec<u8>, String> {
        seal_with(&self.media_cipher(), name, value)
    }

    /// Opens a file `seal_media` made under `name`.
    pub fn open_media(&self, name: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        open_with(&self.media_cipher(), name, sealed)
    }

    /// Opens a value `seal` made under `name`.
    pub fn open(&self, name: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
        open_with(&self.value_cipher(), name, sealed)
    }

    fn value_cipher(&self) -> XChaCha20Poly1305 {
        let key = self.derive("values");
        <XChaCha20Poly1305 as KeyInit>::new_from_slice(&key[..]).expect("a key of 32 bytes")
    }

    fn media_cipher(&self) -> XChaCha20Poly1305 {
        let key = self.derive("media prefetch files");
        <XChaCha20Poly1305 as KeyInit>::new_from_slice(&key[..]).expect("a key of 32 bytes")
    }
}

fn seal_with(cipher: &XChaCha20Poly1305, name: &str, value: &[u8]) -> Result<Vec<u8>, String> {
    let mut nonce = [0u8; NONCE_LEN];
    getrandom::fill(&mut nonce).map_err(|e| e.to_string())?;
    let sealed = cipher
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: value,
                aad: name.as_bytes(),
            },
        )
        .map_err(|_| "a value could not be sealed".to_owned())?;
    let mut out = Vec::with_capacity(SEALED.len() + NONCE_LEN + sealed.len());
    out.extend_from_slice(SEALED);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    Ok(out)
}

fn open_with(
    cipher: &XChaCha20Poly1305,
    name: &str,
    sealed: &[u8],
) -> Result<Zeroizing<Vec<u8>>, String> {
    let Some(rest) = sealed.strip_prefix(SEALED) else {
        return Err(format!("the saved value {name} is not encrypted"));
    };
    if rest.len() < NONCE_LEN {
        return Err(format!("the saved value {name} is cut short"));
    }
    let (nonce, ciphertext) = rest.split_at(NONCE_LEN);
    let nonce: [u8; NONCE_LEN] = nonce.try_into().expect("split at its length");
    cipher
        .decrypt(
            &XNonce::from(nonce),
            Payload {
                msg: ciphertext,
                aad: name.as_bytes(),
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| format!("the saved value {name} does not open with this store key"))
}

/// Whether `bytes` is a value `StoreKey::seal` made.
pub fn is_sealed(bytes: &[u8]) -> bool {
    bytes.starts_with(SEALED)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_is_made_of_a_picture_opens_only_with_the_pictures_key() {
        let sealed = StoreKey::of_a_picture(b"its key")
            .seal("its address", b"thumbnail")
            .unwrap();
        assert!(!sealed.windows(9).any(|w| w == b"thumbnail"));
        let open = |secret: &[u8], name| StoreKey::of_a_picture(secret).open(name, &sealed);
        assert_eq!(&open(b"its key", "its address").unwrap()[..], b"thumbnail");
        assert!(open(b"its key", "another address").is_err());
        assert!(open(b"another key", "its address").is_err());
    }

    #[test]
    fn a_sealed_value_opens_only_with_its_key_and_name() {
        let key = StoreKey::generate().unwrap();
        let sealed = key.seal("session/slot", b"{\"token\":1}").unwrap();
        assert!(is_sealed(&sealed));
        assert!(!sealed.windows(5).any(|w| w == b"token"));
        assert_eq!(
            &key.open("session/slot", &sealed).unwrap()[..],
            b"{\"token\":1}"
        );
        assert!(key.open("session/other", &sealed).is_err());
        let other = StoreKey::generate().unwrap();
        assert!(other.open("session/slot", &sealed).is_err());
        assert!(key.open("session/slot", b"{\"token\":1}").is_err());
        assert!(key.open("session/slot", &sealed[..20]).is_err());
    }

    #[test]
    fn a_key_reads_back_from_its_text_and_its_keys_differ() {
        let key = StoreKey::generate().unwrap();
        let again = StoreKey::from_hex(&format!("  {}\n", *key.to_hex())).unwrap();
        assert_eq!(key.check_value(), again.check_value());
        assert_ne!(key.sdk_stores()[..], key.search_index()[..]);
        assert_ne!(key.prefetch_db()[..], key.search_index()[..]);
        let file = key.seal_media("f1", b"picture").unwrap();
        assert_eq!(&key.open_media("f1", &file).unwrap()[..], b"picture");
        assert!(key.open_media("f2", &file).is_err());
        assert!(
            key.open("f1", &file).is_err(),
            "media and values keys differ"
        );
        assert_ne!(hex(&key.sdk_stores()[..]), key.check_value());
        assert!(StoreKey::from_hex("abc").is_err());
        assert!(StoreKey::from_hex(&"g".repeat(64)).is_err());
        assert!(!format!("{key:?}").contains(&*key.to_hex()));
    }
}
