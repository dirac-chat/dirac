//! Signing in to the server itself: one secret, sessions in cookies, and a
//! limit on wrong guesses.
//!
//! The secret is 256 random bits, made at first start into a file only its
//! owner can read. A browser that gives it gets a session: a cookie of 256
//! random bits, of which the server keeps only a hash, on disk, so that a
//! restart signs nobody out. A session lasts [`IDLE`] from its last use.
//! Replacing the secret ends every session.

use std::{
    collections::HashMap,
    net::IpAddr,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// How long a session lasts after it was last used.
pub const IDLE: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// A session's last use is written to disk at most this often.
const TOUCH_EVERY: u64 = 60 * 60;
/// Wrong guesses from one address before it is locked out.
const FREE_FAILURES: u32 = 5;
/// The first lockout, doubled at every further wrong guess, up to [`MOST_LOCKOUT`].
const FIRST_LOCKOUT: Duration = Duration::from_secs(60);
const MOST_LOCKOUT: Duration = Duration::from_secs(60 * 60);
/// Wrong guesses from everyone together within [`GLOBAL_SPAN`] before no
/// guess is taken from anyone until the span has passed.
const GLOBAL_FAILURES: usize = 30;
const GLOBAL_SPAN: Duration = Duration::from_secs(60 * 60);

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

fn hash(text: &str) -> [u8; 32] {
    Sha256::digest(text.as_bytes()).into()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Compares two hashes in time that does not depend on where they differ.
fn same(a: &[u8; 32], b: &[u8; 32]) -> bool {
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Reads the secret from `path`, making it first if there is none. The
/// secret itself is never logged.
pub fn load_or_make_secret(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let secret = text.trim().to_owned();
            if secret.len() < 16 {
                return Err(format!(
                    "the sign-in secret in {} is shorter than 16 characters",
                    path.display()
                ));
            }
            Ok(secret)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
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

/// Writes a file that only its owner can read. With `new`, an existing
/// file is never replaced.
pub(crate) fn write_private(path: &Path, text: &str, new: bool) -> std::io::Result<()> {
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
    last_used: u64,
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
    /// Wrong guesses by address, and until when it is locked out.
    by_address: HashMap<IpAddr, (u32, Option<Instant>)>,
    /// When each recent wrong guess came, from anyone.
    recent: Vec<Instant>,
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
    secret_tag: String,
    file: PathBuf,
    sessions: Mutex<HashMap<String, Stored>>,
    guesses: Mutex<Guesses>,
}

impl Auth {
    /// The sign-in of the secret `secret`, with sessions kept in `file`.
    pub fn new(secret: &str, file: PathBuf) -> Self {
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
                    tracing::warn!(%error, "could not read the sessions; every browser signs in again");
                    HashMap::new()
                }
            },
            Err(_) => HashMap::new(),
        };
        let auth = Self {
            secret,
            secret_tag,
            file,
            sessions: Mutex::new(sessions),
            guesses: Mutex::new(Guesses::default()),
        };
        auth.drop_expired();
        auth
    }

    fn save(&self, sessions: &HashMap<String, Stored>) {
        let file = SessionsFile {
            secret: self.secret_tag.clone(),
            sessions: sessions.clone(),
        };
        let text = serde_json::to_string(&file).unwrap_or_default();
        let temp = self.file.with_extension("tmp");
        let written =
            write_private(&temp, &text, false).and_then(|()| std::fs::rename(&temp, &self.file));
        if let Err(error) = written {
            tracing::warn!(%error, "could not keep the sessions");
        }
    }

    fn drop_expired(&self) {
        let mut sessions = self.sessions.lock().unwrap();
        let oldest = now().saturating_sub(IDLE.as_secs());
        let before = sessions.len();
        sessions.retain(|_, s| s.last_used >= oldest);
        if sessions.len() != before {
            self.save(&sessions);
        }
    }

    /// Takes a guess at the secret from `from`: a new session's cookie
    /// value when it is right.
    pub fn sign_in(&self, from: IpAddr, guess: &str) -> Result<String, Refusal> {
        let at = Instant::now();
        {
            let mut guesses = self.guesses.lock().unwrap();
            guesses
                .recent
                .retain(|t| at.duration_since(*t) < GLOBAL_SPAN);
            if guesses.recent.len() >= GLOBAL_FAILURES {
                let first = guesses.recent[0];
                return Err(Refusal::Locked(
                    GLOBAL_SPAN.saturating_sub(at.duration_since(first)),
                ));
            }
            if let Some((_, Some(until))) = guesses.by_address.get(&from)
                && *until > at
            {
                return Err(Refusal::Locked(*until - at));
            }
            if !same(&hash(guess.trim()), &self.secret) {
                guesses.recent.push(at);
                let entry = guesses.by_address.entry(from).or_insert((0, None));
                entry.0 += 1;
                if entry.0 >= FREE_FAILURES {
                    let doublings = (entry.0 - FREE_FAILURES).min(10);
                    let lockout = (FIRST_LOCKOUT * 2u32.pow(doublings)).min(MOST_LOCKOUT);
                    entry.1 = Some(at + lockout);
                }
                tracing::warn!(%from, "a wrong sign-in secret");
                return Err(Refusal::Wrong);
            }
            guesses.by_address.remove(&from);
        }
        let token = random_token();
        let mut sessions = self.sessions.lock().unwrap();
        let time = now();
        sessions.insert(
            hex(&hash(&token)),
            Stored {
                created: time,
                last_used: time,
            },
        );
        self.save(&sessions);
        tracing::info!(%from, "a browser signed in");
        Ok(token)
    }

    /// Whether a cookie value is a live session; its use is noted.
    pub fn check(&self, token: &str) -> bool {
        if token.is_empty() || token.len() > 128 {
            return false;
        }
        let key = hex(&hash(token));
        let mut sessions = self.sessions.lock().unwrap();
        let time = now();
        let Some(session) = sessions.get_mut(&key) else {
            return false;
        };
        if session.last_used + IDLE.as_secs() < time {
            sessions.remove(&key);
            self.save(&sessions);
            return false;
        }
        if time >= session.last_used + TOUCH_EVERY {
            session.last_used = time;
            self.save(&sessions);
        }
        true
    }

    /// Ends the session of a cookie value.
    pub fn sign_out(&self, token: &str) {
        let mut sessions = self.sessions.lock().unwrap();
        if sessions.remove(&hex(&hash(token))).is_some() {
            self.save(&sessions);
        }
    }

    /// The key a session is known by, for what belongs to it (staged files).
    pub fn session_key(token: &str) -> String {
        hex(&hash(token))
    }
}

/// The session cookie's value in a `Cookie` header, by either name.
pub fn cookie_value(header: &str) -> Option<&str> {
    header.split(';').map(str::trim).find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        (name == SECURE_COOKIE || name == PLAIN_COOKIE).then_some(value)
    })
}

/// The `Set-Cookie` value that keeps a session, or with `None` ends it.
pub fn set_cookie(token: Option<&str>, secure: bool) -> String {
    let name = if secure { SECURE_COOKIE } else { PLAIN_COOKIE };
    let flags = if secure { "; Secure" } else { "" };
    match token {
        Some(token) => format!(
            "{name}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={}{flags}",
            IDLE.as_secs()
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
        again.sign_out(&token);
        assert!(!again.check(&token));
        let token = again.sign_in(ip, "first secret, long enough").unwrap();
        let replaced = Auth::new("another secret, long enough", file);
        assert!(!replaced.check(&token));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn wrong_guesses_lock_an_address_out() {
        let dir = dir();
        let auth = Auth::new("the right secret here", dir.join("s.json"));
        let ip: IpAddr = "192.0.2.7".parse().unwrap();
        let other: IpAddr = "192.0.2.8".parse().unwrap();
        for _ in 0..FREE_FAILURES {
            assert_eq!(auth.sign_in(ip, "nope"), Err(Refusal::Wrong));
        }
        // Even the right secret waits out the lockout.
        assert!(matches!(
            auth.sign_in(ip, "the right secret here"),
            Err(Refusal::Locked(_))
        ));
        // Another address is not held up by it.
        assert!(auth.sign_in(other, "the right secret here").is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn many_wrong_guesses_from_anywhere_stop_everyone() {
        let dir = dir();
        let auth = Auth::new("the right secret here", dir.join("s.json"));
        for i in 0..GLOBAL_FAILURES {
            let ip: IpAddr = format!("198.51.100.{i}").parse().unwrap();
            assert_eq!(auth.sign_in(ip, "nope"), Err(Refusal::Wrong));
        }
        let fresh: IpAddr = "203.0.113.1".parse().unwrap();
        assert!(matches!(
            auth.sign_in(fresh, "the right secret here"),
            Err(Refusal::Locked(_))
        ));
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
        assert!(set_cookie(Some("t"), true).starts_with("__Host-dirac-server=t; Path=/; HttpOnly"));
        assert!(set_cookie(None, false).contains("Max-Age=0"));
    }
}
