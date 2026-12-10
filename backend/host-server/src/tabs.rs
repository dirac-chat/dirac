//! The desktop app's own browser tabs: the app's backend served to the
//! browser of the person at the computer, on loopback alone.
//!
//! Nobody signs in with a secret. The app opens the browser on an address
//! that carries a one-time token ([`Tabs::mint`]); the server takes it once,
//! within [`TOKEN_LIFE`], and gives that browser a session as a Dirac server
//! does, which ends only when the browser signs out or the app's browser
//! tabs are turned off. Every request must name this listener by a loopback
//! name in `Host` (no other name may resolve here, so a page of another site
//! that rebinds its name to 127.0.0.1 is refused), and every socket and
//! every request that changes something must come with this listener's
//! `Origin`.

use std::{
    sync::{
        Mutex,
        atomic::{AtomicU16, Ordering},
    },
    time::{Duration, Instant},
};

use crate::auth::{hash, random_token, same};

/// How long the token in an opening address may wait to be used. Only the
/// address expires, never a session.
pub const TOKEN_LIFE: Duration = Duration::from_secs(120);

pub struct Tabs {
    port: AtomicU16,
    /// The hash of the token the app last handed out, and when.
    token: Mutex<Option<([u8; 32], Instant)>>,
}

impl Tabs {
    pub fn new(port: u16) -> Self {
        Self {
            port: AtomicU16::new(port),
            token: Mutex::new(None),
        }
    }

    pub fn port(&self) -> u16 {
        self.port.load(Ordering::Relaxed)
    }

    /// Notes the port the listener now has.
    pub fn set_port(&self, port: u16) {
        self.port.store(port, Ordering::Relaxed);
    }

    /// A new one-time token for an opening address; the one before it is
    /// void.
    pub fn mint(&self) -> String {
        let token = random_token();
        *self.token.lock().unwrap() = Some((hash(&token), Instant::now()));
        token
    }

    /// Takes the token of an opening address: true once, for the token last
    /// minted, within its life.
    pub fn redeem(&self, token: &str) -> bool {
        let mut held = self.token.lock().unwrap();
        let Some((expected, at)) = *held else {
            return false;
        };
        if token.is_empty() || token.len() > 128 || !same(&hash(token), &expected) {
            return false;
        }
        *held = None;
        at.elapsed() < TOKEN_LIFE
    }

    /// The origin of a page of this listener, if `host` (a `Host` header)
    /// names it by a loopback name and its port.
    pub fn origin_of(&self, host: &str) -> Option<String> {
        let host = host.to_ascii_lowercase();
        let port = self.port();
        let named = ["127.0.0.1", "[::1]", "localhost"]
            .iter()
            .any(|name| host == format!("{name}:{port}"));
        named.then(|| format!("http://{host}"))
    }

    /// The session cookie's name: of this port, so that every Dirac on
    /// 127.0.0.1 has its own.
    pub fn cookie_name(&self) -> String {
        format!("dirac-desktop-{}", self.port())
    }

    /// The address the app opens in the browser for `token`.
    pub fn opening_address(&self, token: &str) -> String {
        format!("http://127.0.0.1:{}/_dirac/open?token={token}", self.port())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_is_taken_once_and_only_the_last() {
        let tabs = Tabs::new(43001);
        assert!(!tabs.redeem("anything"));
        let first = tabs.mint();
        let second = tabs.mint();
        assert!(
            !tabs.redeem(&first),
            "a token minted before the last is void"
        );
        assert!(!tabs.redeem(""));
        assert!(tabs.redeem(&second));
        assert!(!tabs.redeem(&second), "a token is taken once");
    }

    #[test]
    fn a_token_left_too_long_is_refused() {
        let tabs = Tabs::new(43001);
        let token = tabs.mint();
        let old = Instant::now().checked_sub(TOKEN_LIFE + Duration::from_secs(1));
        if let Some(old) = old {
            tabs.token.lock().unwrap().as_mut().unwrap().1 = old;
            assert!(!tabs.redeem(&token));
        }
    }

    #[test]
    fn only_loopback_names_of_this_port_are_its_origin() {
        let tabs = Tabs::new(43001);
        assert_eq!(
            tabs.origin_of("127.0.0.1:43001").as_deref(),
            Some("http://127.0.0.1:43001")
        );
        assert_eq!(
            tabs.origin_of("[::1]:43001").as_deref(),
            Some("http://[::1]:43001")
        );
        assert_eq!(
            tabs.origin_of("LOCALHOST:43001").as_deref(),
            Some("http://localhost:43001")
        );
        // A name rebound to 127.0.0.1, another port, no port.
        assert_eq!(tabs.origin_of("evil.example:43001"), None);
        assert_eq!(tabs.origin_of("127.0.0.1:43002"), None);
        assert_eq!(tabs.origin_of("127.0.0.1"), None);
        assert_eq!(tabs.origin_of("127.0.0.1.nip.io:43001"), None);
        assert!(
            tabs.opening_address("t")
                .starts_with("http://127.0.0.1:43001/_dirac/open?token=")
        );
    }
}
