//! Changed for Dirac: the nonces a server hands out, none of which it keeps.
//! A nonce says when it was made and carries a keyed hash of that, with a
//! key the server makes as it starts, so that the server knows its own again
//! and how old each is.

use ring::{hmac, rand};
use tokio::time::Instant;

use super::request::NONCE_LIFETIME;
use crate::error::*;

/// RFC 8489 section 9.2 explicitly encodes feature 0 as 80 00 00.
/// Erratum 6290 changes section 18.1's registry numbering but leaves
/// section 9.2 unchanged; retain its wire format (also used by rustun).
const PREFIX: &str = "obMatJos2gAAA";
/// The digits of the time, and of the hash: 16 bytes of it.
const TIME: usize = 16;
const HASH: usize = 32;

pub struct Nonces {
    key: hmac::Key,
    started: Instant,
    /// Seconds a test lets go by.
    #[cfg(test)]
    pub passed: std::sync::atomic::AtomicU64,
}

impl Nonces {
    pub fn new() -> Result<Self> {
        let key = hmac::Key::generate(hmac::HMAC_SHA256, &rand::SystemRandom::new())
            .map_err(|_| Error::Other("no randomness for the nonces".to_owned()))?;
        Ok(Self {
            key,
            started: Instant::now(),
            #[cfg(test)]
            passed: Default::default(),
        })
    }

    /// Seconds since the server started.
    fn now(&self) -> u64 {
        let now = self.started.elapsed().as_secs();
        #[cfg(test)]
        let now = now + self.passed.load(std::sync::atomic::Ordering::Relaxed);
        now
    }

    /// A nonce good from now on for [`NONCE_LIFETIME`].
    pub fn make(&self) -> String {
        self.made_at(self.now())
    }

    fn made_at(&self, seconds: u64) -> String {
        let time = format!("{seconds:0TIME$x}");
        let hash = hmac::sign(&self.key, time.as_bytes());
        let hash: String = hash.as_ref()[..HASH / 2]
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        format!("{PREFIX}{time}{hash}")
    }

    /// Whether `nonce` is one of these, and still good.
    pub fn good(&self, nonce: &str) -> bool {
        let time = nonce
            .strip_prefix(PREFIX)
            .and_then(|rest| rest.get(..TIME))
            .and_then(|time| u64::from_str_radix(time, 16).ok());
        let Some(time) = time else {
            return false;
        };
        let ours = self.made_at(time);
        let same = subtle::ConstantTimeEq::ct_eq(ours.as_bytes(), nonce.as_bytes());
        bool::from(same) && self.now().saturating_sub(time) < NONCE_LIFETIME.as_secs()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_knows_its_own_nonces_while_they_are_good() {
        let nonces = Nonces::new().unwrap();
        let nonce = nonces.make();
        assert!(nonces.good(&nonce));
        assert_eq!(nonce.len(), PREFIX.len() + TIME + HASH);
        for other in ["", PREFIX, "nonce", &nonce[..nonce.len() - 1]] {
            assert!(!nonces.good(other), "{other}");
        }
        // Another server's, and one whose time was changed.
        assert!(!nonces.good(&Nonces::new().unwrap().make()));
        assert!(!nonces.good(&nonce.replacen("AAA0", "AAA1", 1)));
        assert!(!nonces.good(&nonce.replacen("AAA0", "AAA+", 1)));
    }

    #[test]
    fn a_nonce_is_good_for_an_hour() {
        let nonces = Nonces::new().unwrap();
        let nonce = nonces.make();
        nonces
            .passed
            .store(NONCE_LIFETIME.as_secs(), std::sync::atomic::Ordering::Relaxed);
        assert!(!nonces.good(&nonce));
        assert!(nonces.good(&nonces.make()));
    }
}
