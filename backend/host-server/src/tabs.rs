//! The desktop app's own browser tabs: the app's backend served to the
//! browser of the person at the computer, on loopback alone.
//!
//! Nobody signs in with a secret. The app opens the browser on an address
//! that carries a one-time token ([`Tabs::mint`]); the server takes it once,
//! within [`TOKEN_LIFE`], and gives that browser a session as a Dirac server
//! does, which ends only when the browser signs out or the app's browser
//! tabs are turned off.
//!
//! The tabs have a name of their own, `dirac-<random>.localhost`, made once
//! for each time the tabs are turned on and kept beside their sessions
//! ([`load_or_make_name`]). Browsers resolve every name under `.localhost`
//! to loopback by themselves (Chromium, Firefox and WebKit, macOS's own
//! resolver too) and keep a cookie for the name it was set on: on
//! 127.0.0.1, by contrast, one cookie is sent to every port, so a program
//! listening on another port of this machine that the browser was sent to
//! would get it. Under the name, only a program that knows the name can be
//! sent the cookie, and the name is kept where only this user reads it.
//! The cookie cannot be `__Host-`: WebKit takes no `Secure` cookie over
//! http, even on loopback. Safari takes a cookie another `.localhost` name
//! sets for `Domain=localhost`, so a program on another port can send this
//! server cookies of this name: they are tried and never trusted, as every
//! cookie is (`Server::live_session`).
//!
//! Every request must name this listener by that name and its port in
//! `Host`, so that a page of another site that rebinds its name to
//! 127.0.0.1 is refused, and every socket and every request that changes
//! something must come with this listener's `Origin`.

use std::{
    path::Path,
    sync::{
        Mutex,
        atomic::{AtomicU16, Ordering},
    },
    time::{Duration, Instant},
};

use crate::auth::{hash, random_token, same, write_private};

/// How long the token in an opening address may wait to be used. Only the
/// address expires, never a session.
pub const TOKEN_LIFE: Duration = Duration::from_secs(120);

/// The tabs' name: `dirac-` and 26 random letters and digits (130 bits)
/// under `.localhost`, which no other program can guess.
const NAME_SUFFIX: &str = ".localhost";
const NAME_PREFIX: &str = "dirac-";
const NAME_RANDOM: usize = 26;

fn valid_name(name: &str) -> bool {
    name.strip_prefix(NAME_PREFIX)
        .and_then(|rest| rest.strip_suffix(NAME_SUFFIX))
        .is_some_and(|random| {
            random.len() == NAME_RANDOM
                && random
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn new_name() -> String {
    const LETTERS: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut bytes = [0u8; NAME_RANDOM];
    getrandom::fill(&mut bytes).expect("the system gives random bytes");
    let random: String = bytes
        .iter()
        .map(|b| LETTERS[usize::from(b & 31)] as char)
        .collect();
    format!("{NAME_PREFIX}{random}{NAME_SUFFIX}")
}

/// The tabs' name kept in `path`, or a new one written there (mode 600).
pub fn load_or_make_name(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(text) if valid_name(text.trim()) => Ok(text.trim().to_owned()),
        Ok(_) => Err(format!("{} does not hold a tabs' name", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let name = new_name();
            write_private(path, &format!("{name}\n"), true)
                .map_err(|e| format!("could not keep the tabs' name in {}: {e}", path.display()))?;
            Ok(name)
        }
        Err(error) => Err(format!("could not read {}: {error}", path.display())),
    }
}

pub struct Tabs {
    /// The name browsers reach the tabs by.
    name: String,
    port: AtomicU16,
    /// The hash of the token the app last handed out, and when.
    token: Mutex<Option<([u8; 32], Instant)>>,
}

impl Tabs {
    pub fn new(name: String, port: u16) -> Self {
        Self {
            name,
            port: AtomicU16::new(port),
            token: Mutex::new(None),
        }
    }

    pub fn name(&self) -> &str {
        &self.name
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

    /// The origin of the tabs' pages: their name and port.
    pub fn origin(&self) -> String {
        format!("http://{}:{}", self.name, self.port())
    }

    /// The origin of a page of this listener, if `host` (a `Host` header)
    /// names it by the tabs' name and port; never by 127.0.0.1 or
    /// `localhost`, whose cookies every port of this machine gets.
    pub fn origin_of(&self, host: &str) -> Option<String> {
        let origin = self.origin();
        (host.to_ascii_lowercase() == origin["http://".len()..]).then_some(origin)
    }

    /// The session cookie's name. Kept for the tabs' name alone, which
    /// every Dirac on this machine has its own of.
    pub fn cookie_name(&self) -> &'static str {
        "dirac-desktop"
    }

    /// The address the app opens in the browser for `token`.
    pub fn opening_address(&self, token: &str) -> String {
        format!("{}/_dirac/open?token={token}", self.origin())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NAME: &str = "dirac-abcdefghijklmnopqrstuvwxyz.localhost";

    #[test]
    fn a_token_is_taken_once_and_only_the_last() {
        let tabs = Tabs::new(NAME.to_owned(), 43001);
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
        let tabs = Tabs::new(NAME.to_owned(), 43001);
        let token = tabs.mint();
        let old = Instant::now().checked_sub(TOKEN_LIFE + Duration::from_secs(1));
        if let Some(old) = old {
            tabs.token.lock().unwrap().as_mut().unwrap().1 = old;
            assert!(!tabs.redeem(&token));
        }
    }

    #[test]
    fn only_the_tabs_name_and_port_are_its_origin() {
        let tabs = Tabs::new(NAME.to_owned(), 43001);
        let origin = format!("http://{NAME}:43001");
        assert_eq!(
            tabs.origin_of(&format!("{NAME}:43001")).as_deref(),
            Some(origin.as_str())
        );
        assert_eq!(
            tabs.origin_of(&format!("{}:43001", NAME.to_ascii_uppercase()))
                .as_deref(),
            Some(origin.as_str())
        );
        // Loopback by address or by `localhost`: every port shares their
        // cookies. A name rebound to 127.0.0.1, another `.localhost` name,
        // another port, no port.
        for host in [
            "127.0.0.1:43001",
            "[::1]:43001",
            "localhost:43001",
            "evil.example:43001",
            "dirac-other.localhost:43001",
            "abcdefghijklmnopqrstuvwxyz.localhost:43001",
            &format!("{NAME}:43002"),
            NAME,
            &format!("{NAME}.evil.example:43001"),
            &format!("x.{NAME}:43001"),
        ] {
            assert_eq!(tabs.origin_of(host), None, "{host}");
        }
        assert!(
            tabs.opening_address("t")
                .starts_with(&format!("http://{NAME}:43001/_dirac/open?token="))
        );
    }

    #[test]
    fn a_name_is_made_once_kept_private_and_not_guessable() {
        let dir = std::env::temp_dir().join(format!("dirac-tabs-name-{}", random_token()));
        let path = dir.join("name");
        let first = load_or_make_name(&path).unwrap();
        assert!(valid_name(&first), "{first}");
        assert_eq!(load_or_make_name(&path).unwrap(), first);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let other = load_or_make_name(&dir.join("other")).unwrap();
        assert_ne!(first, other);
        std::fs::write(&path, "localhost\n").unwrap();
        assert!(load_or_make_name(&path).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
