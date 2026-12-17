//! HTTPS for the desktop app's browser tabs, on the port that also answers
//! plain HTTP.
//!
//! A browser loads six things at once from one address over plain HTTP, all
//! its tabs together, and as many as it likes over HTTP/2, which browsers
//! speak only over TLS. So the app makes itself a certificate that the
//! system is asked to trust. It can sign no other certificate, and stands for
//! names under one `.localhost` name made for this app alone: whoever got its
//! key could pass for no site, only for these tabs on this computer. The
//! name the tabs are then at is a label under that name which the
//! certificate, and with it the system's list of certificates, does not tell
//! ([`new_name`]).
//!
//! The first byte of a connection tells TLS from HTTP. TLS is answered only
//! while the app offers a certificate ([`crate::tabs::Tabs::offer`]), which
//! it does once the system trusts it, and only under the name it is for: a
//! browser is never shown one that it would warn about. The tabs open over
//! HTTP, and a page asks quietly whether this browser takes the certificate
//! before it moves to HTTPS (`tabs.js`).

use std::{
    net::SocketAddr,
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{extract::connect_info::Connected, serve::IncomingStream};
use tokio::{
    net::{TcpListener, TcpStream},
    sync::mpsc,
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        self, ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
        server::{ClientHello, ResolvesServerCert},
        sign::CertifiedKey,
    },
    server::TlsStream,
};
use tokio_util::either::Either;
use zeroize::Zeroizing;

/// How long a TLS handshake may take.
const HANDSHAKE_WITHIN: Duration = Duration::from_secs(10);
/// What the first byte of a TLS connection is: a handshake record.
const TLS_HANDSHAKE: u8 = 0x16;

/// A label of `length` random letters and digits.
fn random_label(length: usize) -> String {
    const LETTERS: &[u8] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut bytes = vec![0u8; length];
    getrandom::fill(&mut bytes).expect("the system gives random bytes");
    bytes
        .iter()
        .map(|b| LETTERS[usize::from(b & 31)] as char)
        .collect()
}

/// The name a certificate stands for the names under: `dirac-<random>` under
/// `.localhost`. Not secret: the system's list of certificates shows it.
pub fn new_site() -> String {
    format!("dirac-{}.localhost", random_label(10))
}

/// A name for the tabs under `site`, which no other program can guess (130
/// bits): as secret as their name over HTTP (`tabs`), for the same reason.
pub fn new_name(site: &str) -> String {
    format!("{}.{site}", random_label(26))
}

/// What the system's lists of certificates call the one for `site`.
pub fn label(site: &str) -> String {
    format!("Dirac browser tabs ({site})")
}

/// A certificate for the names under one `.localhost` name, and its key.
pub struct Certificate {
    /// The certificate (DER).
    pub certificate: Vec<u8>,
    /// Its private key (PKCS #8, DER).
    pub key: Zeroizing<Vec<u8>>,
}

impl Certificate {
    /// A new one for the names under `site`, good from yesterday, for a
    /// clock put back since, until `until` (seconds since 1970); with the
    /// `key` (PKCS #8, DER) of the one before it, if there is one.
    pub fn new(site: &str, until: u64, key: Option<&[u8]>) -> Result<Self, String> {
        use rcgen::{
            CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair, KeyUsagePurpose,
        };
        let moment = |seconds: u64| {
            time::OffsetDateTime::from_unix_timestamp(seconds as i64).map_err(|e| e.to_string())
        };
        let make = || -> Result<_, rcgen::Error> {
            let mut params = CertificateParams::new(vec![format!("*.{site}")])?;
            // What a person looking through the system's certificates reads.
            params
                .distinguished_name
                .push(DnType::CommonName, label(site));
            params.is_ca = IsCa::ExplicitNoCa;
            params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
            params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let key = match key {
                Some(key) => KeyPair::try_from(key)?,
                None => KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?,
            };
            Ok((params, key))
        };
        let (mut params, key) = make().map_err(|e| e.to_string())?;
        params.not_before = moment(now().saturating_sub(24 * 60 * 60))?;
        params.not_after = moment(until)?;
        let certificate = params.self_signed(&key).map_err(|e| e.to_string())?;
        Ok(Self {
            certificate: certificate.der().to_vec(),
            key: Zeroizing::new(key.serialize_der()),
        })
    }
}

/// Seconds since 1970.
pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// What the tabs answer TLS with, under one name.
#[derive(Clone)]
pub struct Offer {
    name: String,
    config: Arc<ServerConfig>,
}

impl Offer {
    /// `certificate` for the tabs' `name`.
    pub fn new(name: String, certificate: &Certificate) -> Result<Self, String> {
        let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
        let key = PrivateKeyDer::from(PrivatePkcs8KeyDer::from(certificate.key.as_slice()));
        let key = provider
            .key_provider
            .load_private_key(key.clone_key())
            .map_err(|e| e.to_string())?;
        let chain = vec![CertificateDer::from(certificate.certificate.clone())];
        let certified = CertifiedKey::new(chain, key);
        certified.keys_match().map_err(|e| e.to_string())?;
        let mut config = ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(OnlyFor {
                name: name.clone(),
                certified: Arc::new(certified),
            }));
        config.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        Ok(Self {
            name,
            config: Arc::new(config),
        })
    }

    pub fn name(&self) -> &str {
        &self.name
    }
}

/// The certificate, for a browser that asks for the tabs' name; none for any
/// other, whose handshake then fails.
#[derive(Debug)]
struct OnlyFor {
    name: String,
    certified: Arc<CertifiedKey>,
}

impl ResolvesServerCert for OnlyFor {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        hello
            .server_name()
            .is_some_and(|name| name.eq_ignore_ascii_case(&self.name))
            .then(|| self.certified.clone())
    }
}

/// Who is at the other end of a connection, and whether it is TLS here.
#[derive(Clone, Copy, Debug)]
pub struct Peer {
    pub address: SocketAddr,
    pub tls: bool,
}

impl Connected<IncomingStream<'_, TcpListener>> for Peer {
    fn connect_info(stream: IncomingStream<'_, TcpListener>) -> Self {
        Self {
            address: *stream.remote_addr(),
            tls: false,
        }
    }
}

impl Connected<IncomingStream<'_, BothListener>> for Peer {
    fn connect_info(stream: IncomingStream<'_, BothListener>) -> Self {
        *stream.remote_addr()
    }
}

type Stream = Either<TcpStream, Box<TlsStream<TcpStream>>>;

/// A listener whose connections are plain HTTP or TLS, as each begins.
pub struct BothListener {
    local: SocketAddr,
    ready: mpsc::Receiver<(Stream, Peer)>,
    accepting: tokio::task::JoinHandle<()>,
}

impl Drop for BothListener {
    fn drop(&mut self) {
        self.accepting.abort();
    }
}

impl BothListener {
    /// On `listener`, answering TLS with what `offer` gives for each
    /// connection: without an offer, TLS is not answered.
    pub fn new(
        mut listener: TcpListener,
        offer: impl Fn() -> Option<Offer> + Send + Sync + 'static,
    ) -> std::io::Result<Self> {
        let local = listener.local_addr()?;
        let (ready, taken) = mpsc::channel(16);
        let offer = Arc::new(offer);
        let accepting = tokio::spawn(async move {
            loop {
                // Axum's own, which waits out what keeps it from accepting.
                let (stream, address) = axum::serve::Listener::accept(&mut listener).await;
                let (ready, offer) = (ready.clone(), offer.clone());
                // On its own: a browser opens connections it may never use.
                tokio::spawn(async move {
                    let begun = tokio::select! {
                        begun = begin(stream, offer.as_ref()) => begun,
                        () = ready.closed() => None,
                    };
                    if let Some(stream) = begun {
                        let tls = matches!(stream, Either::Right(_));
                        let _ = ready.send((stream, Peer { address, tls })).await;
                    }
                });
            }
        });
        Ok(Self {
            local,
            ready: taken,
            accepting,
        })
    }
}

/// The connection once it is known what it speaks, and its handshake done.
async fn begin(stream: TcpStream, offer: &(impl Fn() -> Option<Offer> + ?Sized)) -> Option<Stream> {
    let _ = stream.set_nodelay(true);
    let mut first = [0u8; 1];
    if stream.peek(&mut first).await.ok()? == 0 {
        return None;
    }
    if first[0] != TLS_HANDSHAKE {
        return Some(Either::Left(stream));
    }
    let acceptor = TlsAcceptor::from(offer()?.config);
    match tokio::time::timeout(HANDSHAKE_WITHIN, acceptor.accept(stream)).await {
        Ok(Ok(stream)) => Some(Either::Right(Box::new(stream))),
        Ok(Err(error)) => {
            // Any browser that does not trust the certificate, as it should.
            tracing::debug!(%error, "a browser did not take HTTPS");
            None
        }
        Err(_) => None,
    }
}

impl axum::serve::Listener for BothListener {
    type Io = Stream;
    type Addr = Peer;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.ready.recv().await {
            Some(accepted) => accepted,
            // The accepting task ends only with this listener.
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> std::io::Result<Self::Addr> {
        Ok(Peer {
            address: self.local,
            tls: false,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_not_guessable_and_under_their_site() {
        let site = new_site();
        assert!(site.starts_with("dirac-") && site.ends_with(".localhost"));
        assert_ne!(site, new_site());
        let name = new_name(&site);
        assert_eq!(name.len(), 27 + site.len());
        assert!(name.ends_with(&format!(".{site}")));
        assert_ne!(name, new_name(&site));
    }

    #[test]
    fn a_certificate_is_offered_with_its_own_key_alone() {
        let site = new_site();
        let one = Certificate::new(&site, now() + 1000, None).unwrap();
        let two = Certificate::new(&site, now() + 1000, None).unwrap();
        assert!(Offer::new(new_name(&site), &one).is_ok());
        // Made anew, a certificate keeps its key.
        let next = Certificate::new(&site, now() + 2000, Some(&one.key)).unwrap();
        assert_eq!(next.key, one.key);
        assert_ne!(next.certificate, one.certificate);
        let mixed = Certificate {
            certificate: one.certificate,
            key: two.key,
        };
        assert!(Offer::new(new_name(&site), &mixed).is_err());
    }
}
