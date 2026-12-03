//! How the native backend's HTTP clients reach a homeserver.
//!
//! On Android the app talks to a homeserver over https only, except on the
//! device itself (loopback), as the app did when its WebView made these
//! requests under Android's network security configuration: passwords and
//! access tokens never travel readable. The native client is not under that
//! configuration, so the backend holds the line itself: for the address the
//! user gives, for what discovery and `.well-known` return, for every
//! client's homeserver, and for redirects. The desktop app keeps what it has
//! always allowed (any homeserver its user names, `http` included).

use dirac_protocol::{BackendError, ErrorCode};
use matrix_sdk::{ClientBuilder, reqwest};
use url::Url;

use crate::error::Result;

/// Whether cleartext to a homeserver off the device is refused here.
pub(crate) const HTTPS_ONLY: bool = cfg!(target_os = "android");

/// What the user sees for a homeserver that would be reached in cleartext.
pub(crate) const NOT_SECURE: &str = "This server does not use a secure connection.";

/// A redirect to an address that is not secure ([`secure`]).
#[derive(Debug)]
pub(crate) struct InsecureRedirect;

impl std::fmt::Display for InsecureRedirect {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(NOT_SECURE)
    }
}

impl std::error::Error for InsecureRedirect {}

fn not_secure() -> BackendError {
    BackendError::new(ErrorCode::Insecure, NOT_SECURE)
}

/// Whether `url` may be reached: https, or http to this device itself.
pub(crate) fn secure(url: &Url) -> bool {
    match url.scheme() {
        "https" => true,
        "http" => match url.host() {
            Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
            Some(url::Host::Ipv4(address)) => address.is_loopback(),
            Some(url::Host::Ipv6(address)) => address.is_loopback(),
            None => false,
        },
        _ => false,
    }
}

/// Refuses `homeserver` (a URL, or a server name, which is reached over
/// https) where cleartext is refused and it is not [`secure`].
pub(crate) fn check(homeserver: &str) -> Result<()> {
    check_where(HTTPS_ONLY, homeserver)
}

fn check_where(https_only: bool, homeserver: &str) -> Result<()> {
    let homeserver = homeserver.trim();
    if !https_only || !homeserver.contains("://") {
        return Ok(());
    }
    match Url::parse(homeserver) {
        Ok(url) if secure(&url) => Ok(()),
        Ok(_) => Err(not_secure()),
        // Not a URL: discovery says what is wrong with it.
        Err(_) => Ok(()),
    }
}

/// Whether `error` comes down to a redirect that was refused as not secure.
pub(crate) fn refused_redirect(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut next = Some(error);
    while let Some(error) = next {
        if error.is::<InsecureRedirect>() {
            return true;
        }
        next = error.source();
    }
    false
}

/// Redirects as reqwest does by default (at most ten), but never to an
/// address that is not [`secure`].
fn redirects() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            attempt.error("too many redirects")
        } else if secure(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error(InsecureRedirect)
        }
    })
}

/// The HTTP client of a [`matrix_sdk::Client`], with `proxy` if there is
/// one. Where cleartext is refused the client is built here ([`client`]);
/// elsewhere it is the SDK's.
pub(crate) fn configure(builder: ClientBuilder, proxy: Option<String>) -> Result<ClientBuilder> {
    if !HTTPS_ONLY {
        return Ok(match proxy {
            Some(proxy) => builder.proxy(proxy),
            None => builder,
        });
    }
    Ok(builder.http_client(client(proxy)?))
}

/// An HTTP client as the SDK builds its own (`HttpSettings::make_client`:
/// the same agent, TLS floor, keep-alive and timeout), with `proxy` if there
/// is one, and where cleartext is refused, redirects kept [`secure`]. For
/// requests of the backend's own, such as asking why a homeserver cannot be
/// reached, it is what the SDK's client would meet.
pub(crate) fn client(proxy: Option<String>) -> Result<reqwest::Client> {
    let mut client = reqwest::Client::builder()
        .user_agent("matrix-rust-sdk")
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .http2_keep_alive_interval(std::time::Duration::from_secs(10))
        .http2_keep_alive_timeout(std::time::Duration::from_secs(5))
        .http2_keep_alive_while_idle(true)
        .timeout(std::time::Duration::from_secs(30));
    if HTTPS_ONLY {
        client = client.redirect(redirects());
    }
    if let Some(proxy) = proxy {
        let proxy = reqwest::Proxy::all(proxy.as_str())
            .map_err(|error| BackendError::internal(format!("the proxy: {error}")))?;
        client = client.proxy(proxy);
    }
    client
        .build()
        .map_err(|error| BackendError::internal(format!("the HTTP client: {error}")))
}

/// Why the homeserver at `base` (a base URL) cannot be reached, when it is
/// a reason the user can act on: its certificate was refused, or it would
/// be reached in cleartext. Asks it for its versions over `client`.
pub(crate) async fn why_unreachable(client: &reqwest::Client, base: &str) -> Option<BackendError> {
    if let Err(refused) = check(base) {
        return Some(refused);
    }
    let url = format!("{}/_matrix/client/versions", base.trim_end_matches('/'));
    let error = client.get(url).send().await.err()?;
    if let Some(why) = crate::error::certificate_problem(&error) {
        return Some(BackendError::new(ErrorCode::Certificate, why));
    }
    refused_redirect(&error).then(not_secure)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).unwrap()
    }

    #[test]
    fn https_and_this_device_are_secure_and_nothing_else_is() {
        for good in [
            "https://matrix.example.org",
            "https://192.168.77.5:8448",
            "http://localhost:8008",
            "http://LOCALHOST:8008",
            "http://127.0.0.1:18008",
            "http://127.0.0.2",
            "http://[::1]:8008",
        ] {
            assert!(secure(&url(good)), "{good}");
        }
        for bad in [
            "http://matrix.example.org",
            "http://192.168.77.5:8008",
            "http://10.0.2.2:18008",
            "http://localhost.example.org",
            "http://[fe80::1]:8008",
            "ftp://localhost",
        ] {
            assert!(!secure(&url(bad)), "{bad}");
        }
    }

    #[test]
    fn a_cleartext_homeserver_is_refused_where_https_is_required() {
        let refused = check_where(true, "http://matrix.example.org").unwrap_err();
        assert_eq!(refused.code, ErrorCode::Insecure);
        assert_eq!(refused.message, NOT_SECURE);
        check_where(true, " http://localhost:18008 ").unwrap();
        check_where(true, "https://matrix.example.org").unwrap();
        // A server name is reached over https.
        check_where(true, "example.org").unwrap();
        check_where(true, "example.org:8448").unwrap();
        // The desktop app allows what its user names.
        check_where(false, "http://matrix.example.org").unwrap();
    }

    #[test]
    fn a_refused_redirect_is_found_in_the_error_that_carries_it() {
        #[derive(Debug)]
        struct Outer(InsecureRedirect);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("redirect failed")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        assert!(refused_redirect(&Outer(InsecureRedirect)));
        assert!(!refused_redirect(&std::io::Error::other("refused")));
    }

    /// A homeserver at `localhost` that presents a self-signed certificate,
    /// made for the test, and the port it listens on.
    async fn untrusted_homeserver() -> u16 {
        use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
        use std::sync::Arc;
        let made = rcgen::generate_simple_self_signed(vec!["localhost".to_owned()]).unwrap();
        let certificate = CertificateDer::from(made.cert.der().to_vec());
        let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(made.key_pair.serialize_der()));
        let config = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::aws_lc_rs::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![certificate], key)
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let acceptor = acceptor.clone();
                tokio::spawn(async move {
                    let _ = acceptor.accept(socket).await;
                });
            }
        });
        port
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_refused_certificate_is_why_a_homeserver_cannot_be_reached() {
        let port = untrusted_homeserver().await;
        let why = why_unreachable(
            &client(None).unwrap(),
            &format!("https://localhost:{port}/"),
        )
        .await
        .expect("a reason");
        assert_eq!(why.code, ErrorCode::Certificate);
        assert_eq!(
            why.message,
            "this device does not trust the homeserver's certificate"
        );
        // Nothing to say about a homeserver that is simply not there.
        let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = gone.local_addr().unwrap();
        drop(gone);
        assert_eq!(
            why_unreachable(&client(None).unwrap(), &format!("http://{address}")).await,
            None
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_redirect_to_cleartext_is_not_followed() {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 1024];
                let _ = socket.read(&mut request).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 302 Found\r\nLocation: http://matrix.example.org/_matrix/client/versions\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });
        let client = reqwest::Client::builder()
            .redirect(redirects())
            .build()
            .unwrap();
        let error = client
            .get(format!("http://{address}/_matrix/client/versions"))
            .send()
            .await
            .unwrap_err();
        assert!(error.is_redirect());
        assert!(refused_redirect(&error));
    }
}
