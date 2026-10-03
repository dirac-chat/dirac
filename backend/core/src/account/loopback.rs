//! The loopback address single sign-on returns to in the desktop and mobile
//! apps. The homeserver sends the system's browser back to
//! `http://127.0.0.1:<port>/<secret>?loginToken=...`; this takes the token
//! from that one request and, once the app has tried it, answers the
//! browser with a page that says whether signing in worked.
//!
//! The secret is new for every sign-on and only the homeserver and the
//! browser see it. Without it, any program on the machine, or any web page
//! the browser has open, could send the app a login token of its own while
//! the app waits, and sign it into an account that is not the user's.

use std::time::Duration;

use dirac_protocol::BackendError;
use futures_util::{StreamExt, stream::FuturesUnordered};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

use crate::error::{Context, Result};

/// The most a request line and its headers may take.
const MAX_REQUEST: usize = 16 * 1024;

/// How long a connection has to send its request.
const READ_TIMEOUT: Duration = if cfg!(test) {
    Duration::from_secs(1)
} else {
    Duration::from_secs(10)
};

/// How many connections are answered at once; more wait to be accepted.
const MAX_CONNECTIONS: usize = 16;

const PAGE_START: &str = "<!doctype html><meta charset=utf-8><title>Dirac</title>\
<style>body{font:16px system-ui,sans-serif;margin:4em auto;max-width:28em;padding:0 1em}</style>";

const SIGNED_IN: &str = "<h1>Signed in</h1><p>You are signed in to Dirac. You can close this \
tab and go back to the app.</p>";

const NOT_SIGNED_IN: &str = "<h1>Not signed in</h1><p>Dirac could not sign you in with this. \
Go back to the app to see why and to try again.</p>";

/// The browser's request that brought the token, waiting for its answer.
pub(crate) struct Arrival {
    stream: TcpStream,
}

impl Arrival {
    /// Tells the browser whether signing in worked, and lets it go.
    pub async fn finish(self, signed_in: bool) {
        let body = if signed_in { SIGNED_IN } else { NOT_SIGNED_IN };
        respond(self.stream, "200 OK", &format!("{PAGE_START}{body}")).await;
    }
}

/// A listener on a free loopback port, and the address that reaches it.
pub(crate) struct Loopback {
    listener: TcpListener,
    secret: String,
    pub redirect_url: String,
}

/// 128 random bits, as hex.
fn new_secret() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|error| {
        BackendError::internal(format!("no randomness for single sign-on: {error}"))
    })?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

impl Loopback {
    pub async fn bind() -> Result<Self> {
        let listener = TcpListener::bind(("127.0.0.1", 0))
            .await
            .context("listening on a loopback address")?;
        let port = listener
            .local_addr()
            .context("reading the loopback address")?
            .port();
        let secret = new_secret()?;
        Ok(Self {
            listener,
            redirect_url: format!("http://127.0.0.1:{port}/{secret}"),
            secret,
        })
    }

    /// Waits for the browser to arrive with a login token at the secret
    /// path, and gives the token and the request to answer once the token
    /// has been tried. Every other request (a browser asking for an icon, a
    /// page probing ports, a connection that never says anything) is turned
    /// away without holding up the others.
    pub async fn token(self) -> Result<(String, Arrival)> {
        let mut answering = FuturesUnordered::new();
        loop {
            tokio::select! {
                accepted = self.listener.accept(), if answering.len() < MAX_CONNECTIONS => {
                    let (stream, _) = accepted.context("waiting for the browser")?;
                    answering.push(answer(stream, &self.secret));
                }
                Some(arrived) = answering.next(), if !answering.is_empty() => {
                    if let Some((token, stream)) = arrived {
                        return Ok((token, Arrival { stream }));
                    }
                }
            }
        }
    }
}

/// The login token in a request target such as `/<secret>?loginToken=abc`,
/// if the target has the secret path.
pub(crate) fn token_of(target: &str, secret: &str) -> Option<String> {
    let url = url::Url::parse("http://127.0.0.1")
        .ok()?
        .join(target)
        .ok()?;
    let path = url.path().strip_prefix('/')?;
    // Compared in full whatever differs, so the time taken does not tell.
    let same = path.len() == secret.len()
        && path
            .bytes()
            .zip(secret.bytes())
            .fold(true, |same, (a, b)| same & (a == b));
    if !same {
        return None;
    }
    url.query_pairs()
        .find(|(key, _)| key == "loginToken")
        .map(|(_, value)| value.into_owned())
        .filter(|token| !token.is_empty())
}

/// Reads the request line and headers, or gives up on a connection that
/// does not send them in time.
async fn read_request(stream: &mut TcpStream) -> Option<String> {
    let reading = async {
        let mut request = Vec::new();
        let mut buffer = [0u8; 2048];
        while !request.windows(4).any(|w| w == b"\r\n\r\n") {
            let read = match stream.read(&mut buffer).await {
                Ok(0) | Err(_) => return None,
                Ok(read) => read,
            };
            request.extend_from_slice(&buffer[..read]);
            if request.len() > MAX_REQUEST {
                return None;
            }
        }
        Some(String::from_utf8_lossy(&request).into_owned())
    };
    tokio::time::timeout(READ_TIMEOUT, reading)
        .await
        .ok()
        .flatten()
}

/// Reads one request. One with the token is kept for its answer; any other
/// is turned away.
async fn answer(mut stream: TcpStream, secret: &str) -> Option<(String, TcpStream)> {
    let request = read_request(&mut stream).await?;
    let line = request.lines().next().unwrap_or_default();
    let mut parts = line.split(' ');
    let token = match (parts.next(), parts.next()) {
        (Some("GET"), Some(target)) => token_of(target, secret),
        _ => None,
    };
    match token {
        Some(token) => Some((token, stream)),
        None => {
            respond(stream, "404 Not Found", "").await;
            None
        }
    }
}

async fn respond(mut stream: TcpStream, status: &str, body: &str) {
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    const SECRET: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn finds_the_token_only_where_it_belongs() {
        let at = |target: &str| token_of(target, SECRET);
        assert_eq!(
            at(&format!("/{SECRET}?loginToken=abc%2Bdef")).as_deref(),
            Some("abc+def")
        );
        assert_eq!(
            at(&format!("/{SECRET}?other=1&loginToken=xyz")).as_deref(),
            Some("xyz")
        );
        assert_eq!(at("/?loginToken=abc"), None, "no secret");
        assert_eq!(
            at("/0123456789abcdef0123456789abcdee?loginToken=abc"),
            None,
            "another secret"
        );
        assert_eq!(at(&format!("/{SECRET}x?loginToken=abc")), None);
        assert_eq!(at(&format!("/{SECRET}/?loginToken=abc")), None);
        assert_eq!(at("/favicon.ico"), None);
        assert_eq!(at(&format!("/{SECRET}?loginToken=")), None);
    }

    #[test]
    fn every_sign_on_has_its_own_secret() {
        let a = new_secret().unwrap();
        let b = new_secret().unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    async fn get(address: &str, target: &str) -> String {
        let mut stream = TcpStream::connect(address).await.unwrap();
        stream
            .write_all(format!("GET {target} HTTP/1.1\r\nHost: x\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        response
    }

    /// The address to connect to and the secret path.
    fn where_to(loopback: &Loopback) -> (String, String) {
        let url = url::Url::parse(&loopback.redirect_url).unwrap();
        assert_eq!(url.host_str(), Some("127.0.0.1"));
        (
            format!("127.0.0.1:{}", url.port().unwrap()),
            url.path().to_owned(),
        )
    }

    #[tokio::test]
    async fn hands_over_only_the_token_at_the_secret_path() {
        let loopback = Loopback::bind().await.unwrap();
        let (address, path) = where_to(&loopback);
        assert_eq!(path.len(), 33, "{path}");
        let waiting = tokio::spawn(loopback.token());

        // Someone who does not know the secret gets nowhere.
        let forged = get(&address, "/?loginToken=planted-token").await;
        assert!(forged.starts_with("HTTP/1.1 404"), "{forged}");
        assert!(
            get(&address, "/favicon.ico")
                .await
                .starts_with("HTTP/1.1 404")
        );
        // Connections that send nothing, or half a request, do not hold up
        // the browser.
        let _idle = TcpStream::connect(&address).await.unwrap();
        let mut slow = TcpStream::connect(&address).await.unwrap();
        slow.write_all(b"GET /").await.unwrap();
        assert!(!waiting.is_finished());

        let browser = tokio::spawn({
            let address = address.clone();
            async move { get(&address, &format!("{path}?loginToken=invented-token")).await }
        });
        let (token, arrival) = tokio::time::timeout(Duration::from_millis(500), waiting)
            .await
            .expect("the token comes back while the others still wait")
            .unwrap()
            .unwrap();
        assert_eq!(token, "invented-token");
        // The browser hears nothing until the token has been tried.
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(!browser.is_finished());
        arrival.finish(true).await;
        let page = browser.await.unwrap();
        assert!(page.starts_with("HTTP/1.1 200"), "{page}");
        assert!(page.contains("You are signed in"), "{page}");
    }

    #[tokio::test]
    async fn a_refused_token_is_not_called_a_success() {
        let loopback = Loopback::bind().await.unwrap();
        let (address, path) = where_to(&loopback);
        let waiting = tokio::spawn(loopback.token());
        let browser =
            tokio::spawn(async move { get(&address, &format!("{path}?loginToken=stale")).await });
        let (_, arrival) = waiting.await.unwrap().unwrap();
        arrival.finish(false).await;
        let page = browser.await.unwrap();
        assert!(page.contains("Not signed in"), "{page}");
        assert!(!page.contains("You are signed in"), "{page}");
    }

    #[tokio::test]
    async fn connections_that_say_nothing_are_let_go() {
        let loopback = Loopback::bind().await.unwrap();
        let (address, path) = where_to(&loopback);
        let waiting = tokio::spawn(loopback.token());
        // More silent connections than are answered at once.
        let mut idle = Vec::new();
        for _ in 0..MAX_CONNECTIONS + 4 {
            idle.push(TcpStream::connect(&address).await.unwrap());
        }
        let browser = tokio::spawn(async move {
            get(&address, &format!("{path}?loginToken=after-the-crowd")).await
        });
        let (token, arrival) = tokio::time::timeout(READ_TIMEOUT * 3, waiting)
            .await
            .expect("taken once the silent ones were let go")
            .unwrap()
            .unwrap();
        assert_eq!(token, "after-the-crowd");
        arrival.finish(true).await;
        assert!(browser.await.unwrap().starts_with("HTTP/1.1 200"));
    }
}
