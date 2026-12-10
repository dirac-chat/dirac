//! Turning SDK errors into the protocol's error.

use dirac_protocol::{BackendError, ErrorCode, MatrixErrorInfo};
use matrix_sdk::{
    HttpError,
    ruma::api::error::{ErrorBody, ErrorKind, RetryAfter},
};

pub type Result<T> = std::result::Result<T, BackendError>;

/// Maps any displayable error to an internal error, with what was being done.
pub trait Context<T> {
    fn context(self, what: &str) -> Result<T>;
}

impl<T, E: IntoBackendError> Context<T> for std::result::Result<T, E> {
    fn context(self, what: &str) -> Result<T> {
        self.map_err(|e| {
            let mut error = e.into_backend_error();
            error.message = format!("{what}: {}", error.message);
            error
        })
    }
}

pub trait IntoBackendError {
    fn into_backend_error(self) -> BackendError;
}

fn from_http(error: &HttpError) -> BackendError {
    let message = error.to_string();
    if let Some(api) = error.as_client_api_error() {
        let status = api.status_code.as_u16();
        let (errcode, retry_after_ms) = match &api.body {
            ErrorBody::Standard(standard) => {
                let retry = match &standard.kind {
                    ErrorKind::LimitExceeded(limit) => match limit.retry_after {
                        Some(RetryAfter::Delay(delay)) => {
                            Some(delay.as_millis().min(u32::MAX as u128) as u32)
                        }
                        // A `Retry-After` header with a date.
                        Some(RetryAfter::DateTime(when)) => Some(
                            when.duration_since(matrix_sdk::ruma::time::SystemTime::now())
                                .map_or(0, |delay| delay.as_millis().min(u32::MAX as u128) as u32),
                        ),
                        None => None,
                    },
                    _ => None,
                };
                (standard.kind.errcode().to_string(), retry)
            }
            _ => ("M_UNKNOWN".to_owned(), None),
        };
        let message = match &api.body {
            ErrorBody::Standard(standard) => standard.message.clone(),
            _ => message,
        };
        return BackendError {
            code: ErrorCode::Matrix,
            message,
            matrix: Some(MatrixErrorInfo {
                errcode,
                status,
                retry_after_ms,
            }),
        };
    }
    match error {
        HttpError::Reqwest(reqwest) => connection_error(error, unanswered(reqwest)),
        HttpError::Transport(_) => connection_error(error, CONNECTION_LOST.to_owned()),
        // The access token was refreshed and the request not sent again:
        // sending it anew can succeed, as after a lost connection.
        HttpError::RefreshedNotReplayed => BackendError::new(ErrorCode::Network, message),
        _ => BackendError::internal(message),
    }
}

/// What the user is told of a request whose connection to the homeserver
/// failed before the whole answer came.
pub(crate) const CONNECTION_LOST: &str = "The connection to the homeserver was lost.";

/// What the user is told of a request the homeserver did not answer within
/// its time.
pub(crate) const NO_ANSWER_IN_TIME: &str = "The homeserver did not answer in time.";

/// What the user is told of a request that found no connection to the
/// homeserver.
pub(crate) const CANNOT_REACH: &str = "The homeserver cannot be reached.";

/// What the user is told of a request the HTTP client gave up on, in words
/// rather than the client's own text, which names the address and hides the
/// reason in its causes; the whole chain goes to the log.
fn unanswered(error: &matrix_sdk::reqwest::Error) -> String {
    tracing::info!(error = %causes(error), "a request got no answer");
    #[cfg(not(target_family = "wasm"))]
    let cannot_reach = error.is_connect();
    // The browser does not say.
    #[cfg(target_family = "wasm")]
    let cannot_reach = false;
    if error.is_timeout() {
        NO_ANSWER_IN_TIME
    } else if cannot_reach {
        CANNOT_REACH
    } else {
        CONNECTION_LOST
    }
    .to_owned()
}

/// `error` with each of its causes, for the log.
fn causes(error: &(dyn std::error::Error + 'static)) -> String {
    let mut said = error.to_string();
    let mut next = error.source();
    while let Some(cause) = next {
        let part = cause.to_string();
        if !part.is_empty() && !said.ends_with(&part) {
            said.push_str(": ");
            said.push_str(&part);
        }
        next = cause.source();
    }
    said
}

/// Whether `error` is a request that went out and got no answer because its
/// connection failed, short of the homeserver's time running out: sending
/// it again, on a new connection, can be answered. A refused certificate or
/// redirect is not, nor anything the homeserver answered.
pub(crate) fn dropped(error: &HttpError) -> bool {
    match error {
        HttpError::Reqwest(reqwest) => {
            !reqwest.is_timeout()
                && connection_error(reqwest, String::new()).code == ErrorCode::Network
        }
        _ => false,
    }
}

/// A request that did not get an answer: why, when it is a reason the user
/// can act on (a refused certificate, a refused redirect), or a network
/// error saying `message`.
fn connection_error(error: &(dyn std::error::Error + 'static), message: String) -> BackendError {
    #[cfg(not(target_family = "wasm"))]
    {
        if let Some(why) = certificate_problem(error) {
            return BackendError::new(ErrorCode::Certificate, why);
        }
        if crate::transport::redirected_credentials(error) {
            return BackendError::new(ErrorCode::Redirected, crate::transport::REDIRECTED);
        }
        if crate::transport::refused_redirect(error) {
            return BackendError::new(ErrorCode::Insecure, crate::transport::NOT_SECURE);
        }
    }
    #[cfg(target_family = "wasm")]
    let _ = error;
    BackendError::new(ErrorCode::Network, message)
}

/// A request of the backend's own, sent over the HTTP client directly, that
/// did not get an answer ([`connection_error`]).
pub(crate) fn from_reqwest(error: &matrix_sdk::reqwest::Error) -> BackendError {
    connection_error(error, unanswered(error))
}

/// Why the homeserver's certificate was refused, when that is what `error`
/// comes down to.
#[cfg(not(target_family = "wasm"))]
pub(crate) fn certificate_problem(
    error: &(dyn std::error::Error + 'static),
) -> Option<&'static str> {
    use rustls::CertificateError as Why;
    let mut next = Some(error);
    while let Some(error) = next {
        if let Some(rustls::Error::InvalidCertificate(why)) = error.downcast_ref::<rustls::Error>()
        {
            return Some(match why {
                Why::Expired
                | Why::ExpiredContext { .. }
                | Why::NotValidYet
                | Why::NotValidYetContext { .. } => {
                    "the homeserver's certificate is not valid at this time"
                }
                Why::NotValidForName | Why::NotValidForNameContext { .. } => {
                    "the homeserver's certificate is for a different name"
                }
                // Android's verifier component reports any failure of its
                // own checks as revoked, so the word would often be wrong
                // there.
                Why::Revoked if !cfg!(target_os = "android") => {
                    "the homeserver's certificate has been revoked"
                }
                _ => "this device does not trust the homeserver's certificate",
            });
        }
        // TLS errors reach the HTTP client inside an `io::Error`, whose
        // `source` skips the error it carries.
        if let Some(inner) = error
            .downcast_ref::<std::io::Error>()
            .and_then(|io| io.get_ref())
            && let Some(why) = certificate_problem(inner)
        {
            return Some(why);
        }
        next = error.source();
    }
    None
}

impl IntoBackendError for HttpError {
    fn into_backend_error(self) -> BackendError {
        from_http(&self)
    }
}

impl IntoBackendError for matrix_sdk::Error {
    fn into_backend_error(self) -> BackendError {
        match &self {
            matrix_sdk::Error::Http(http) => from_http(http),
            // Larger than the homeserver says it takes: the SDK does not send
            // it. Told as the homeserver would refuse it.
            matrix_sdk::Error::Media(matrix_sdk::media::MediaError::MediaTooLargeToUpload {
                max,
                ..
            }) => BackendError {
                code: ErrorCode::Matrix,
                message: format!("the homeserver takes files up to {max} bytes"),
                matrix: Some(MatrixErrorInfo {
                    errcode: "M_TOO_LARGE".to_owned(),
                    status: 413,
                    retry_after_ms: None,
                }),
            },
            // Nothing was sent; trying again settles it.
            matrix_sdk::Error::EncryptionHeld(_) => {
                BackendError::new(ErrorCode::EncryptionPending, self.to_string())
            }
            other => BackendError::internal(other.to_string()),
        }
    }
}

impl IntoBackendError for BackendError {
    fn into_backend_error(self) -> BackendError {
        self
    }
}

macro_rules! internal_error {
    ($($ty:ty),* $(,)?) => {
        $(
            impl IntoBackendError for $ty {
                fn into_backend_error(self) -> BackendError {
                    BackendError::internal(self.to_string())
                }
            }
        )*
    };
}

internal_error!(
    String,
    serde_json::Error,
    matrix_sdk::ClientBuildError,
    matrix_sdk::StoreError,
    matrix_sdk::event_cache::EventCacheError,
    matrix_sdk::IdParseError,
    matrix_sdk_ui::sync_service::Error,
    matrix_sdk_ui::room_list_service::Error,
    matrix_sdk_ui::timeline::Error,
    url::ParseError,
    std::io::Error,
);

impl IntoBackendError for &str {
    fn into_backend_error(self) -> BackendError {
        BackendError::internal(self)
    }
}

#[cfg(all(test, not(target_family = "wasm")))]
mod tests {
    use super::*;
    use matrix_sdk::{media::MediaError, ruma::UInt};

    #[derive(Debug)]
    struct Outer(std::io::Error);

    impl std::fmt::Display for Outer {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("connection failed")
        }
    }

    impl std::error::Error for Outer {
        fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
            Some(&self.0)
        }
    }

    fn refused(why: rustls::CertificateError) -> Outer {
        let tls = rustls::Error::InvalidCertificate(why);
        Outer(std::io::Error::new(std::io::ErrorKind::InvalidData, tls))
    }

    #[test]
    fn a_refused_certificate_is_found_inside_the_io_error_that_carries_it() {
        assert_eq!(
            certificate_problem(&refused(rustls::CertificateError::UnknownIssuer)),
            Some("this device does not trust the homeserver's certificate")
        );
        assert_eq!(
            certificate_problem(&refused(rustls::CertificateError::Expired)),
            Some("the homeserver's certificate is not valid at this time")
        );
        assert_eq!(
            certificate_problem(&refused(rustls::CertificateError::NotValidForName)),
            Some("the homeserver's certificate is for a different name")
        );
        // Where the verifier tells a revocation apart from other failures.
        assert_eq!(
            certificate_problem(&refused(rustls::CertificateError::Revoked)),
            Some(if cfg!(target_os = "android") {
                "this device does not trust the homeserver's certificate"
            } else {
                "the homeserver's certificate has been revoked"
            })
        );
    }

    #[tokio::test]
    async fn a_refused_redirect_of_a_direct_request_says_why() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 1024];
                let _ = socket.read(&mut request).await;
                let _ = socket
                    .write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://127.0.0.1:9/elsewhere\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .await;
            }
        });
        // The client for requests with a body, as the SDK sends them.
        let client = crate::transport::client_where(false, None, true).unwrap();
        let error = client
            .post(format!(
                "http://{address}/_matrix/client/v3/account/password"
            ))
            .send()
            .await
            .unwrap_err();
        let said = from_reqwest(&error);
        assert_eq!(said.code, ErrorCode::Redirected);
        assert_eq!(said.message, crate::transport::REDIRECTED);
        // Anything else stays a network error.
        let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gone_at = gone.local_addr().unwrap();
        drop(gone);
        let error = client
            .get(format!("http://{gone_at}/"))
            .send()
            .await
            .unwrap_err();
        let said = from_reqwest(&error);
        assert_eq!(said.code, ErrorCode::Network);
        // In words, without the address the client names.
        assert_eq!(said.message, CANNOT_REACH);
    }

    #[test]
    fn other_connection_errors_are_not_certificate_problems() {
        let refused = std::io::Error::new(std::io::ErrorKind::ConnectionRefused, "refused");
        assert_eq!(certificate_problem(&Outer(refused)), None);
        let handshake = std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            rustls::Error::HandshakeNotComplete,
        );
        assert_eq!(certificate_problem(&Outer(handshake)), None);
    }

    #[test]
    fn a_file_over_the_advertised_limit_is_too_large() {
        let error = matrix_sdk::Error::Media(MediaError::MediaTooLargeToUpload {
            max: UInt::from(100u32),
            current: UInt::from(101u32),
        })
        .into_backend_error();
        assert_eq!(error.code, ErrorCode::Matrix);
        let matrix = error.matrix.expect("told as the homeserver's refusal");
        assert_eq!(matrix.errcode, "M_TOO_LARGE");
        assert_eq!(matrix.status, 413);
    }
}
