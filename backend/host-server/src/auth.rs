//! Signing in to the server itself: one secret, sessions in cookies, and a
//! limit on wrong guesses.
//!
//! The secret is 256 random bits, made at first start into a file only its
//! owner can read. A browser that gives it gets a session: a cookie of 256
//! random bits, of which the server keeps only a hash, on disk, so that a
//! restart or an update signs nobody out. A session has no time limit: it
//! ends only when its browser signs out, or when the owner replaces the
//! secret, which ends every session. The cookie asks the browser to keep it
//! for [`COOKIE_LIFETIME`], the longest browsers accept, and is given again
//! at least every [`REFRESH_EVERY`] of use, so a browser in use never
//! reaches that cap.

use std::{
    collections::{HashMap, VecDeque},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// How long the browser is asked to keep the cookie: 400 days, the most
/// browsers keep any cookie. The session itself never ends by time.
pub const COOKIE_LIFETIME: Duration = Duration::from_secs(400 * 24 * 60 * 60);
/// A session in use gets its cookie again, and its last use written to
/// disk, at most this often.
pub const REFRESH_EVERY: u64 = 24 * 60 * 60;
/// Wrong guesses from one address before it is locked out.
const FREE_FAILURES: u32 = 5;
/// How often sessions the disk did not take are written again.
pub(crate) const SAVE_AGAIN_EVERY: Duration = Duration::from_secs(30);
/// The first lockout, doubled at every further wrong guess, up to [`MOST_LOCKOUT`].
const FIRST_LOCKOUT: Duration = Duration::from_secs(60);
const MOST_LOCKOUT: Duration = Duration::from_secs(60 * 60);
/// Wrong guesses from everyone together within [`GLOBAL_SPAN`] before an
/// address is locked out at its first wrong one.
const GLOBAL_FAILURES: usize = 30;
const GLOBAL_SPAN: Duration = Duration::from_secs(60 * 60);
/// A secret of this many characters, as the server makes them, cannot be
/// found by guessing: the right one is taken whoever else guessed wrong.
const BEYOND_GUESSING: usize = 32;

/// The cookie's name over HTTPS: the browser keeps a `__Host-` cookie to
/// this exact origin, sent only over HTTPS.
pub const SECURE_COOKIE: &str = "__Host-dirac-server";
/// The cookie's name over plain HTTP (loopback, or where allowed).
pub const PLAIN_COOKIE: &str = "dirac-server";

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// 32 random bytes, as base64url without padding.
pub fn random_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).expect("the system gives random bytes");
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn hash(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Compares two hashes in time that does not depend on where they differ.
pub(crate) fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Says so in the log when others than its owner may read the file at
/// `path`, which holds the server's `what`.
pub(crate) fn warn_if_shared(path: &Path, what: &str) {
    #[cfg(unix)]
    if let Ok(meta) = std::fs::metadata(path) {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            tracing::warn!(file = %path.display(), "the {what} file can be read by others than its owner");
        }
    }
    #[cfg(not(unix))]
    let _ = (path, what);
}

/// Reads the secret from `path`, making it first if there is none. The
/// secret itself is never logged.
pub fn load_or_make_secret(path: &Path) -> Result<String, String> {
    match read_made(path) {
        Ok(Some(text)) => {
            warn_if_shared(path, "sign-in secret");
            let secret = text.trim().to_owned();
            if secret.len() < 16 {
                return Err(format!(
                    "the sign-in secret in {} is shorter than 16 characters",
                    path.display()
                ));
            }
            Ok(secret)
        }
        Ok(None) => {
            let secret = random_token();
            write_private(path, &format!("{secret}\n"), true).map_err(|e| {
                format!(
                    "could not write the sign-in secret to {}: {e}",
                    path.display()
                )
            })?;
            tracing::info!(file = %path.display(), "made a sign-in secret; read it from the file");
            Ok(secret)
        }
        Err(error) => Err(format!(
            "could not read the sign-in secret from {}: {error}",
            path.display()
        )),
    }
}

/// Reads a file the server makes at its first start; None when it is to be
/// made. An empty one, whose making was cut off by a crash or a full disk,
/// is taken away first.
pub(crate) fn read_made(path: &Path) -> std::io::Result<Option<String>> {
    match std::fs::read_to_string(path) {
        Ok(text) if text.is_empty() => std::fs::remove_file(path).map(|()| None),
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Writes a file that only its owner can read. With `new`, an existing
/// file is never replaced.
pub fn write_private(path: &Path, text: &str, new: bool) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if new {
        options.create_new(true);
    } else {
        options.create(true).truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()
}

#[derive(Clone, Serialize, Deserialize)]
struct Stored {
    created: u64,
    /// For the owner's information only: nothing ends by it.
    last_used: u64,
    /// When the browser was last given the cookie.
    #[serde(default)]
    refreshed: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct SessionsFile {
    /// A hash of the secret the sessions were given under: sessions of
    /// another secret are not taken.
    secret: String,
    sessions: HashMap<String, Stored>,
}

#[derive(Default)]
struct Guesses {
    /// The wrong guesses of each address ([`counted_as`]).
    by_address: HashMap<IpAddr, Wrong>,
    /// When the latest wrong guesses came, from anyone, at most
    /// [`GLOBAL_FAILURES`] of them.
    recent: VecDeque<Instant>,
}

struct Wrong {
    count: u32,
    last: Instant,
    locked_until: Option<Instant>,
}

/// The address a guess from `from` counts for: one network has every IPv6
/// address of a /64.
pub(crate) fn counted_as(from: IpAddr) -> IpAddr {
    match from {
        IpAddr::V6(ip) => IpAddr::V6((u128::from(ip) & (u128::MAX << 64)).into()),
        v4 => v4,
    }
}

/// A live session, and whether its browser is due to get the cookie again.
#[derive(Debug, PartialEq, Eq)]
pub struct Live {
    pub refresh: bool,
}

/// Why a guess was not taken.
#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// Wrong secret.
    Wrong,
    /// Too many wrong guesses: try again after this long.
    Locked(Duration),
}

pub struct Auth {
    secret: [u8; 32],
    /// Whether the secret is short enough that the right one, too, must wait
    /// while its address is locked out.
    guessable: bool,
    secret_tag: String,
    file: PathBuf,
    sessions: Mutex<HashMap<String, Stored>>,
    /// Whether `file` is behind `sessions`: the last write failed.
    unsaved: AtomicBool,
    guesses: Mutex<Guesses>,
}

impl Auth {
    /// The sign-in of the secret `secret`, with sessions kept in `file`.
    pub fn new(secret: &str, file: PathBuf) -> Self {
        let guessable = secret.len() < BEYOND_GUESSING;
        let secret = hash(secret);
        let secret_tag = hex(&Sha256::digest(secret)[..8]);
        let sessions = match std::fs::read_to_string(&file) {
            Ok(text) => match serde_json::from_str::<SessionsFile>(&text) {
                Ok(stored) if stored.secret == secret_tag => stored.sessions,
                Ok(_) => {
                    tracing::info!("the sign-in secret changed: every browser signs in again");
                    HashMap::new()
                }
                Err(error) => {
                    // Kept aside rather than overwritten by the next save.
                    let aside = file.with_extension("unreadable");
                    let _ = std::fs::rename(&file, &aside);
                    tracing::warn!(%error, aside = %aside.display(), "could not read the sessions; every browser signs in again");
                    HashMap::new()
                }
            },
            Err(_) => HashMap::new(),
        };
        Self {
            secret,
            guessable,
            secret_tag,
            file,
            sessions: Mutex::new(sessions),
            unsaved: AtomicBool::new(false),
            guesses: Mutex::new(Guesses::default()),
        }
    }

    /// Writes the sessions down. What could not be written is tried again
    /// ([`Self::keep`]).
    fn save(&self, sessions: &HashMap<String, Stored>) -> std::io::Result<()> {
        let file = SessionsFile {
            secret: self.secret_tag.clone(),
            sessions: sessions.clone(),
        };
        let text = serde_json::to_string(&file).unwrap_or_default();
        let temp = self.file.with_extension("tmp");
        let written =
            write_private(&temp, &text, false).and_then(|()| std::fs::rename(&temp, &self.file));
        self.unsaved.store(written.is_err(), Ordering::SeqCst);
        written.inspect_err(|error| tracing::warn!(%error, "could not keep the sessions"))
    }

    /// Writes the sessions down if the last time failed.
    pub fn save_again(&self) {
        let sessions = self.sessions.lock().unwrap();
        if self.unsaved.load(Ordering::SeqCst) && self.save(&sessions).is_ok() {
            tracing::info!("the sessions are kept again");
        }
    }

    /// Writes down, looking `every` so often for as long as it is polled,
    /// what could not be written before.
    pub(crate) async fn keep(&self, every: Duration) -> ! {
        loop {
            tokio::time::sleep(every).await;
            self.save_again();
        }
    }

    /// Takes a guess at the secret from `from`: a new session's cookie
    /// value when it is right. Only wrong guesses count, and they hold up
    /// their own address alone.
    pub fn sign_in(&self, from: IpAddr, guess: &str) -> Result<String, Refusal> {
        let at = Instant::now();
        let right = same(&hash(guess.trim()), &self.secret);
        let address = counted_as(from);
        {
            let mut guesses = self.guesses.lock().unwrap();
            let Guesses { by_address, recent } = &mut *guesses;
            recent.retain(|t| at.duration_since(*t) < GLOBAL_SPAN);
            by_address.retain(|_, wrong| {
                at.duration_since(wrong.last) < GLOBAL_SPAN
                    || wrong.locked_until.is_some_and(|until| until > at)
            });
            if let Some(until) = by_address.get(&address).and_then(|w| w.locked_until)
                && until > at
                && (!right || self.guessable)
            {
                return Err(Refusal::Locked(until - at));
            }
            if !right {
                if recent.len() == GLOBAL_FAILURES {
                    recent.pop_front();
                }
                recent.push_back(at);
                let free = if recent.len() == GLOBAL_FAILURES {
                    1
                } else {
                    FREE_FAILURES
                };
                let wrong = by_address.entry(address).or_insert(Wrong {
                    count: 0,
                    last: at,
                    locked_until: None,
                });
                wrong.count += 1;
                wrong.last = at;
                if wrong.count >= free {
                    let doublings = (wrong.count - free).min(10);
                    let lockout = (FIRST_LOCKOUT * 2u32.pow(doublings)).min(MOST_LOCKOUT);
                    wrong.locked_until = Some(at + lockout);
                }
                tracing::warn!(%from, "a wrong sign-in secret");
                return Err(Refusal::Wrong);
            }
            by_address.remove(&address);
        }
        tracing::info!(%from, "a browser signed in");
        Ok(self.new_session())
    }

    /// A new session, for a browser the caller has let in: its cookie value.
    pub fn new_session(&self) -> String {
        let token = random_token();
        let mut sessions = self.sessions.lock().unwrap();
        let time = now();
        sessions.insert(
            hex(&hash(&token)),
            Stored {
                created: time,
                last_used: time,
                refreshed: time,
            },
        );
        // It stands, and is written again if need be.
        let _ = self.save(&sessions);
        token
    }

    /// Ends every session.
    pub fn sign_out_all(&self) {
        let mut sessions = self.sessions.lock().unwrap();
        sessions.clear();
        let _ = self.save(&sessions);
    }

    /// Whether a cookie value is a live session.
    pub fn check(&self, token: &str) -> bool {
        self.live(token).is_some()
    }

    /// A cookie value's live session, if it is one; its use is noted.
    /// However long ago it was last used, a session stands.
    pub fn live(&self, token: &str) -> Option<Live> {
        self.live_at(token, now())
    }

    fn live_at(&self, token: &str, time: u64) -> Option<Live> {
        if token.is_empty() || token.len() > 128 {
            return None;
        }
        let key = hex(&hash(token));
        let mut sessions = self.sessions.lock().unwrap();
        let session = sessions.get_mut(&key)?;
        let refresh = time >= session.refreshed.saturating_add(REFRESH_EVERY);
        if time >= session.last_used.saturating_add(REFRESH_EVERY) {
            session.last_used = time;
            let _ = self.save(&sessions);
        }
        Some(Live { refresh })
    }

    /// Notes that a session's browser was given its cookie again.
    pub fn refreshed(&self, token: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        if let Some(session) = sessions.get_mut(&hex(&hash(token))) {
            session.refreshed = now();
            let _ = self.save(&sessions);
        }
    }

    /// Ends the session of a cookie value, at once. An error says that the
    /// disk did not take it yet: a server that starts again before it did
    /// knows the session still.
    pub fn sign_out(&self, token: &str) -> std::io::Result<()> {
        let mut sessions = self.sessions.lock().unwrap();
        match sessions.remove(&hex(&hash(token))) {
            Some(_) => self.save(&sessions),
            None => Ok(()),
        }
    }

    /// The key a session is known by, for what belongs to it (staged files).
    pub fn session_key(token: &str) -> String {
        hex(&hash(token))
    }
}

/// The session cookie's value in a `Cookie` header, by either name.
pub fn cookie_value(header: &str) -> Option<&str> {
    named_cookie_value(header, &[SECURE_COOKIE, PLAIN_COOKIE])
}

/// The value of the first cookie in a `Cookie` header with one of `names`.
pub fn named_cookie_value<'a>(header: &'a str, names: &[&str]) -> Option<&'a str> {
    named_cookie_values(header, names).next()
}

/// Every value `header` gives a cookie of one of `names`, in order.
pub fn named_cookie_values<'a>(header: &'a str, names: &[&str]) -> impl Iterator<Item = &'a str> {
    let names: Vec<String> = names.iter().map(|name| (*name).to_owned()).collect();
    header.split(';').map(str::trim).filter_map(move |pair| {
        let (name, value) = pair.split_once('=')?;
        names.iter().any(|n| n == name).then_some(value)
    })
}

/// The `Set-Cookie` value that keeps a session, or with `None` ends it.
pub fn set_cookie(token: Option<&str>, secure: bool) -> String {
    let name = if secure { SECURE_COOKIE } else { PLAIN_COOKIE };
    set_named_cookie(name, token, secure)
}

/// [`set_cookie`] for a cookie named `name`.
pub fn set_named_cookie(name: &str, token: Option<&str>, secure: bool) -> String {
    let flags = if secure { "; Secure" } else { "" };
    match token {
        Some(token) => format!(
            "{name}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{flags}",
            COOKIE_LIFETIME.as_secs()
        ),
        None => format!("{name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{flags}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("dirac-server-auth-{}", random_token()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_secret_is_made_once_and_kept_private() {
        let dir = dir();
        let path = dir.join("secret");
        let first = load_or_make_secret(&path).unwrap();
        assert_eq!(load_or_make_secret(&path).unwrap(), first);
        assert_eq!(first.len(), 43);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A disk that was full, or a crash, as the secret was made: the next
    /// start makes it, instead of refusing to start for good.
    #[test]
    fn a_secret_whose_making_was_cut_off_is_made_again() {
        let dir = dir();
        let path = dir.join("secret");
        std::fs::write(&path, "").unwrap();
        let made = load_or_make_secret(&path).unwrap();
        assert_eq!(made.len(), 43);
        assert_eq!(load_or_make_secret(&path).unwrap(), made);
        // One the owner chose is never replaced.
        std::fs::write(&path, "too short\n").unwrap();
        assert!(load_or_make_secret(&path).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "too short\n");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn sessions_survive_a_restart_but_not_a_new_secret() {
        let dir = dir();
        let file = dir.join("sessions.json");
        let ip: IpAddr = "192.0.2.1".parse().unwrap();
        let auth = Auth::new("first secret, long enough", file.clone());
        let token = auth.sign_in(ip, "first secret, long enough").unwrap();
        assert!(auth.check(&token));
        assert!(!auth.check("forged"));
        let again = Auth::new("first secret, long enough", file.clone());
        assert!(again.check(&token));
        again.sign_out(&token).unwrap();
        assert!(!again.check(&token));
        let token = again.sign_in(ip, "first secret, long enough").unwrap();
        let replaced = Auth::new("another secret, long enough", file);
        assert!(!replaced.check(&token));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Whatever the disk did not take, a sign-in as well as a sign-out, is
    /// written once it does, while the server runs.
    #[tokio::test]
    async fn sessions_the_disk_did_not_take_are_written_later() {
        let dir = dir();
        let file = dir.join("sessions.json");
        let secret = "a secret, long enough here";
        let auth = Auth::new(secret, file.clone());
        let leaves = auth.new_session();
        let in_the_way = dir.join("sessions.tmp");
        std::fs::create_dir(&in_the_way).unwrap();
        assert!(auth.sign_out(&leaves).is_err());
        assert!(!auth.check(&leaves), "it is out at once");
        let comes = auth.new_session();
        let look = async || {
            let keeping = auth.keep(Duration::from_millis(5));
            let _ = tokio::time::timeout(Duration::from_millis(200), keeping).await;
        };
        look().await;
        assert!(Auth::new(secret, file.clone()).check(&leaves), "not yet");
        std::fs::remove_dir(&in_the_way).unwrap();
        look().await;
        let restarted = Auth::new(secret, file);
        assert!(!restarted.check(&leaves));
        assert!(restarted.check(&comes));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_session_unused_for_a_year_still_stands() {
        let dir = dir();
        let file = dir.join("sessions.json");
        let ip: IpAddr = "192.0.2.3".parse().unwrap();
        let auth = Auth::new("a secret, long enough here", file.clone());
        let token = auth.sign_in(ip, "a secret, long enough here").unwrap();
        // A fresh session needs no new cookie yet.
        assert_eq!(auth.live(&token), Some(Live { refresh: false }));
        // Set its last use and cookie two years back, on disk, then start
        // again as after a restart or an update.
        let mut stored: SessionsFile =
            serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
        let long_ago = now() - 2 * 365 * 24 * 60 * 60;
        for session in stored.sessions.values_mut() {
            session.created = long_ago;
            session.last_used = long_ago;
            session.refreshed = long_ago;
        }
        std::fs::write(&file, serde_json::to_string(&stored).unwrap()).unwrap();
        let restarted = Auth::new("a secret, long enough here", file.clone());
        assert_eq!(restarted.live(&token), Some(Live { refresh: true }));
        restarted.refreshed(&token);
        assert_eq!(restarted.live(&token), Some(Live { refresh: false }));
        // A year later still, with no use in between.
        let year = 365 * 24 * 60 * 60;
        assert_eq!(
            restarted.live_at(&token, now() + year),
            Some(Live { refresh: true })
        );
        // A sessions file from before `refreshed` existed is read too.
        let old = format!(
            r#"{{"secret":"{}","sessions":{{"{}":{{"created":1,"last_used":1}}}}}}"#,
            restarted.secret_tag,
            Auth::session_key(&token)
        );
        std::fs::write(&file, old).unwrap();
        let older = Auth::new("a secret, long enough here", file);
        assert!(older.check(&token));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_unreadable_sessions_file_is_kept_aside() {
        let dir = dir();
        let file = dir.join("sessions.json");
        std::fs::write(&file, "not json").unwrap();
        let auth = Auth::new("a secret, long enough here", file.clone());
        assert!(!auth.check("anything"));
        assert_eq!(
            std::fs::read_to_string(dir.join("sessions.unreadable")).unwrap(),
            "not json"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A secret of the owner's own, short enough to be guessed at.
    const CHOSEN: &str = "the right secret here";

    #[test]
    fn wrong_guesses_lock_an_address_out() {
        let dir = dir();
        let auth = Auth::new(CHOSEN, dir.join("s.json"));
        let ip: IpAddr = "192.0.2.7".parse().unwrap();
        let other: IpAddr = "192.0.2.8".parse().unwrap();
        for _ in 0..FREE_FAILURES {
            assert_eq!(auth.sign_in(ip, "nope"), Err(Refusal::Wrong));
        }
        // Even the right secret waits out the lockout, when it is one that
        // could be guessed.
        assert!(matches!(auth.sign_in(ip, CHOSEN), Err(Refusal::Locked(_))));
        // Another address is not held up by it.
        assert!(auth.sign_in(other, CHOSEN).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_secret_the_server_makes_is_always_taken() {
        let dir = dir();
        let secret = random_token();
        let auth = Auth::new(&secret, dir.join("s.json"));
        let ip: IpAddr = "192.0.2.7".parse().unwrap();
        for _ in 0..FREE_FAILURES {
            assert_eq!(auth.sign_in(ip, "nope"), Err(Refusal::Wrong));
        }
        // A wrong one still waits, and does not count while it does.
        assert!(matches!(auth.sign_in(ip, "nope"), Err(Refusal::Locked(_))));
        assert!(auth.sign_in(ip, &secret).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wrong_guesses_from_everywhere_hold_up_nobody_else() {
        let dir = dir();
        let auth = Auth::new(CHOSEN, dir.join("s.json"));
        for i in 0..GLOBAL_FAILURES + 20 {
            let ip: IpAddr = format!("198.51.100.{i}").parse().unwrap();
            assert_eq!(auth.sign_in(ip, "nope"), Err(Refusal::Wrong));
        }
        let owner: IpAddr = "203.0.113.1".parse().unwrap();
        assert!(auth.sign_in(owner, CHOSEN).is_ok());
        // Meanwhile one wrong guess is enough to have to wait.
        assert_eq!(auth.sign_in(owner, "nope"), Err(Refusal::Wrong));
        assert!(matches!(
            auth.sign_in(owner, CHOSEN),
            Err(Refusal::Locked(_))
        ));
        assert_eq!(auth.guesses.lock().unwrap().recent.len(), GLOBAL_FAILURES);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn one_network_has_the_tries_of_one_address() {
        let dir = dir();
        let auth = Auth::new(CHOSEN, dir.join("s.json"));
        let from = |ip: &str| ip.parse::<IpAddr>().unwrap();
        for i in 0..FREE_FAILURES {
            let ip = from(&format!("2001:db8:0:1::{i}"));
            assert_eq!(auth.sign_in(ip, "nope"), Err(Refusal::Wrong));
        }
        assert!(matches!(
            auth.sign_in(from("2001:db8:0:1:ffff::"), "nope"),
            Err(Refusal::Locked(_))
        ));
        assert!(auth.sign_in(from("2001:db8:0:2::1"), CHOSEN).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_cookie_is_found_by_either_name() {
        assert_eq!(
            cookie_value("a=b; __Host-dirac-server=xyz; c=d"),
            Some("xyz")
        );
        assert_eq!(cookie_value("dirac-server=abc"), Some("abc"));
        assert_eq!(cookie_value("other=1"), None);
        assert_eq!(
            named_cookie_values(
                "x=1; dirac-desktop=a; y=2; dirac-desktop=b",
                &["dirac-desktop"]
            )
            .collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert!(set_cookie(Some("t"), true).starts_with("__Host-dirac-server=t; Path=/; HttpOnly"));
        assert!(set_cookie(None, false).contains("Max-Age=0"));
        assert!(set_cookie(Some("t"), false).contains("Max-Age=34560000"));
    }
}
