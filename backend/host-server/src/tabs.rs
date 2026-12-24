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
//! to loopback by themselves (Chromium and Firefox) or have the system do it
//! (Safari, from macOS 26 on: before, it finds no such name) and keep a cookie for the name it was set on: on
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
//! Once the system trusts the certificate the app made itself ([`crate::https`]),
//! the same port answers HTTPS too, under a name of its own
//! ([`Tabs::offer`]). Tabs still open over HTTP, at a page that asks first
//! whether this browser takes the certificate, as the app's page there does
//! for a tab that came another way: only then does the tab move, with what the
//! browser kept for it ([`Tabs::depart`]). The browser gets a session of its
//! own there, whose cookie is `__Host-` and never sent over HTTP, and the one
//! it had over HTTP ends once no tab uses it ([`Tabs::left`]).
//!
//! A browser that runs while the system is told to trust the certificate
//! notices a moment later, so the page opened right after that asks until it
//! has ([`Tabs::just_trusted`]).
//!
//! Every connection must come from a program of the app's own user, as far as
//! the system tells ([`crate::https::Peer::own`]).
//!
//! Every request must name this listener by that name and its port in
//! `Host`, so that a page of another site that rebinds its name to
//! 127.0.0.1 is refused, and every socket and every request that changes
//! something must come with this listener's `Origin`.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    path::Path,
    pin::Pin,
    sync::{
        Mutex, OnceLock, RwLock,
        atomic::{AtomicU16, Ordering},
    },
    time::{Duration, Instant},
};

use crate::{
    auth::{Auth, came_after, hash, random_token, same, write_private},
    https::{Newcomers, Offer},
};

/// How long the token in an opening address may wait to be used. Only the
/// address expires, never a session.
pub const TOKEN_LIFE: Duration = Duration::from_secs(120);

/// How long a tab may take to arrive over HTTPS, and how many may be on
/// their way at once (a browser opening many again).
const DEPART_LIFE: Duration = Duration::from_secs(60);
const DEPARTED: usize = 64;

/// How long after the system came to trust the certificate a running browser
/// may not know it yet, with much room: Chrome on Windows takes a second.
const NOTICED_WITHIN: Duration = Duration::from_secs(60);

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
    /// What HTTPS is answered with, while the system trusts it.
    offer: RwLock<Option<Offer>>,
    /// When the system came to trust the certificate, if it just did.
    trusted: Mutex<Option<Instant>>,
    /// What is done before a page over HTTP asks for HTTPS.
    before_asking: OnceLock<BeforeAsking>,
    departed: Mutex<VecDeque<Departed>>,
    /// The new connections of its listeners, together.
    pub(crate) newcomers: Newcomers,
    /// The sessions of the tabs over HTTP that were used since the app
    /// started, by their keys.
    plain: Mutex<HashMap<String, Plain>>,
}

/// A session over HTTP. One whose browser went on to HTTPS ends once no tab
/// uses it ([`Tabs::left`]).
struct Plain {
    /// When a tab last asked for something with it.
    used: Instant,
    /// How many tabs have their socket open with it.
    sockets: usize,
    /// The keys of the sessions over HTTPS that came after it.
    after: HashSet<String>,
    ended: bool,
    /// Whether it ended because its browser signed out.
    signed_out: bool,
}

/// See [`Tabs::before_asking`].
pub type BeforeAsking = Box<dyn Fn() -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;
/// How long a page waits for it at most.
const BEFORE_ASKING: Duration = Duration::from_secs(2);

/// A tab on its way from HTTP to HTTPS.
struct Departed {
    /// The hash of its one-time token.
    token: [u8; 32],
    at: Instant,
    arrival: Arrival,
}

/// What a tab that moved to HTTPS brings.
pub struct Arrival {
    /// The session of its browser.
    pub session: String,
    /// What the browser kept for the page: an object of strings, as JSON.
    pub kept: String,
}

impl Tabs {
    pub fn new(name: String, port: u16) -> Self {
        Self {
            name,
            port: AtomicU16::new(port),
            token: Mutex::new(None),
            offer: RwLock::new(None),
            trusted: Mutex::new(None),
            before_asking: OnceLock::new(),
            departed: Mutex::new(VecDeque::new()),
            newcomers: Newcomers::default(),
            plain: Mutex::new(HashMap::new()),
        }
    }

    /// Changes what is known of the session over HTTP with the key `key`.
    fn plain<T>(&self, key: &str, change: impl FnOnce(&mut Plain) -> T) -> T {
        let mut plain = self.plain.lock().unwrap();
        change(plain.entry(key.to_owned()).or_insert_with(|| Plain {
            used: Instant::now(),
            sockets: 0,
            after: HashSet::new(),
            ended: false,
            signed_out: false,
        }))
    }

    /// Notes a request of a tab with the session `token`, over HTTPS or not.
    /// The first one over HTTPS after a start of the app says that its
    /// browser moved.
    pub(crate) fn used(&self, token: &str, https: bool) {
        let key = Auth::session_key(token);
        if !https {
            self.plain(&key, |session| session.used = Instant::now());
        } else if let Some(before) = came_after(token) {
            self.plain(before, |session| session.after.insert(key));
        }
    }

    /// Notes that a tab opened its socket over HTTP with the session `key`,
    /// or that it closed.
    pub(crate) fn socket(&self, key: &str, open: bool) {
        self.plain(key, |session| {
            session.used = Instant::now();
            session.sockets = if open {
                session.sockets + 1
            } else {
                session.sockets.saturating_sub(1)
            };
        });
    }

    /// The keys of the sessions over HTTP whose browser went on to HTTPS and
    /// has used them for nothing since `within` ago: they are over.
    pub(crate) fn left(&self, within: Duration) -> Vec<String> {
        let mut plain = self.plain.lock().unwrap();
        plain
            .iter_mut()
            .filter(|(_, session)| {
                !session.ended
                    && !session.after.is_empty()
                    && session.sockets == 0
                    && session.used.elapsed() >= within
            })
            .map(|(key, session)| {
                session.ended = true;
                key.clone()
            })
            .collect()
    }

    /// The keys of every session of the browser that has the session
    /// `token`, over HTTP and over HTTPS: they end together. `auth` has kept
    /// which came after which.
    pub(crate) fn of_one_browser(&self, token: &str, auth: &Auth) -> HashSet<String> {
        let key = Auth::session_key(token);
        let first = came_after(token).unwrap_or(&key).to_owned();
        let mut all = self.plain(&first, |session| {
            session.ended = true;
            session.signed_out = true;
            std::mem::take(&mut session.after)
        });
        all.extend(auth.sessions_after(&first));
        all.extend([key, first]);
        all
    }

    /// Whether the browser that has the session `token` over HTTPS signed out
    /// over HTTP before it used this one since the app started: it ends now.
    /// For one whose kept record does not say what it came after, as an
    /// earlier version of the app has written the sessions since.
    pub(crate) fn signed_out(&self, token: &str) -> bool {
        came_after(token).is_some_and(|before| {
            let plain = self.plain.lock().unwrap();
            plain.get(before).is_some_and(|session| session.signed_out)
        })
    }

    /// Answers HTTPS with `offer` from now on, or with `None` not at all.
    pub fn offer(&self, offer: Option<Offer>) {
        *self.offer.write().unwrap() = offer;
    }

    pub fn offered(&self) -> Option<Offer> {
        self.offer.read().unwrap().clone()
    }

    /// Notes that the system trusts the certificate since now: a browser that
    /// runs may still refuse it for a moment.
    pub fn just_trusted(&self) {
        *self.trusted.lock().unwrap() = Some(Instant::now());
    }

    /// Whether that was so short ago that a browser may not have noticed.
    pub(crate) fn may_go_unnoticed(&self) -> bool {
        let trusted = *self.trusted.lock().unwrap();
        trusted.is_some_and(|at| at.elapsed() < NOTICED_WITHIN)
    }

    /// Has every page over HTTP wait for `what` before it asks whether its
    /// browser takes the certificate. A browser remembers its no until it
    /// starts again, so this is the time to have it trusted by one that came
    /// since.
    pub fn before_asking(&self, what: BeforeAsking) {
        let _ = self.before_asking.set(what);
    }

    pub(crate) async fn ready_to_ask(&self) {
        if let Some(what) = self.before_asking.get() {
            let _ = tokio::time::timeout(BEFORE_ASKING, what()).await;
        }
    }

    /// The address a tab of `session` moves to HTTPS by, once, bringing what
    /// the browser `kept` for it; `None` without HTTPS.
    pub fn depart(&self, session: String, kept: String) -> Option<String> {
        let origin = self.secure_origin()?;
        let token = random_token();
        let mut departed = self.departed.lock().unwrap();
        departed.retain(|each| each.at.elapsed() < DEPART_LIFE);
        if departed.len() == DEPARTED {
            departed.pop_front();
        }
        departed.push_back(Departed {
            token: hash(&token),
            at: Instant::now(),
            arrival: Arrival { session, kept },
        });
        Some(format!("{origin}/_dirac/arrive?token={token}"))
    }

    /// Takes the token of such an address, once and within its life.
    pub fn arrive(&self, token: &str) -> Option<Arrival> {
        if token.is_empty() || token.len() > 128 {
            return None;
        }
        let token = hash(token);
        let mut departed = self.departed.lock().unwrap();
        let at = departed.iter().position(|each| same(&each.token, &token))?;
        let found = departed.remove(at)?;
        (found.at.elapsed() < DEPART_LIFE).then_some(found.arrival)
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

    /// The origin of the tabs' pages over HTTP: their name and port.
    pub fn origin(&self) -> String {
        format!("http://{}:{}", self.name, self.port())
    }

    /// The origin of their pages over HTTPS, while it is answered.
    pub fn secure_origin(&self) -> Option<String> {
        let offer = self.offered()?;
        Some(format!("https://{}:{}", offer.name(), self.port()))
    }

    /// The origin of a page of this listener, if `host` (a `Host` header)
    /// names it by the tabs' name there and port; never by 127.0.0.1 or
    /// `localhost`, whose cookies every port of this machine gets.
    pub fn origin_of(&self, host: &str, https: bool) -> Option<String> {
        let origin = if https {
            self.secure_origin()?
        } else {
            self.origin()
        };
        let (_, own) = origin.split_once("://")?;
        (host.to_ascii_lowercase() == own).then_some(origin)
    }

    /// The session cookie's name. Kept for the tabs' name alone, which
    /// every Dirac on this machine has its own of.
    pub fn cookie_name(&self, https: bool) -> &'static str {
        if https {
            "__Host-dirac-desktop"
        } else {
            "dirac-desktop"
        }
    }

    /// The address the app opens in the browser for `token`.
    pub fn opening_address(&self, token: &str) -> String {
        format!("{}/_dirac/open?token={token}", self.origin())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::https;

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
            tabs.origin_of(&format!("{NAME}:43001"), false).as_deref(),
            Some(origin.as_str())
        );
        assert_eq!(
            tabs.origin_of(&format!("{}:43001", NAME.to_ascii_uppercase()), false)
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
            assert_eq!(tabs.origin_of(host, false), None, "{host}");
            assert_eq!(tabs.origin_of(host, true), None, "{host}");
        }
        assert!(
            tabs.opening_address("t")
                .starts_with(&format!("http://{NAME}:43001/_dirac/open?token="))
        );
    }

    #[test]
    fn a_tab_moves_to_https_once_and_only_while_it_is_answered() {
        let tabs = Tabs::new(NAME.to_owned(), 43001);
        assert!(tabs.depart("session".to_owned(), "{}".to_owned()).is_none());
        assert!(tabs.origin_of(&format!("{NAME}:43001"), true).is_none());

        let site = https::new_site();
        let certificate = https::Certificate::new(&site, https::now() + 1000, None).unwrap();
        let name = https::new_name(&site);
        tabs.offer(Some(Offer::new(name.clone(), &certificate).unwrap()));
        // Each name is for its own scheme.
        let own = format!("https://{name}:43001");
        assert_eq!(
            tabs.origin_of(&format!("{name}:43001"), true).as_deref(),
            Some(own.as_str())
        );
        assert!(tabs.origin_of(&format!("{name}:43001"), false).is_none());
        assert!(tabs.origin_of(&format!("{NAME}:43001"), true).is_none());

        let mut tokens = Vec::new();
        for n in 0..=DEPARTED {
            let address = tabs
                .depart(format!("session {n}"), "{}".to_owned())
                .unwrap();
            let token = address
                .strip_prefix(&format!("{own}/_dirac/arrive?token="))
                .unwrap();
            tokens.push(token.to_owned());
        }
        assert!(tabs.arrive("").is_none() && tabs.arrive("forged").is_none());
        assert!(tabs.arrive(&tokens[0]).is_none(), "the oldest gave way");
        assert_eq!(tabs.arrive(&tokens[1]).unwrap().session, "session 1");
        assert!(tabs.arrive(&tokens[1]).is_none(), "a token is taken once");
        tabs.offer(None);
        assert!(tabs.secure_origin().is_none());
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
