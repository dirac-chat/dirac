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

#[cold]
#[inline(never)]
fn with_context(mut error: BackendError, what: &str) -> BackendError {
    error.message = format!("{what}: {}", error.message);
    error
}

impl<T, E: IntoBackendError> Context<T> for std::result::Result<T, E> {
    fn context(self, what: &str) -> Result<T> {
        self.map_err(|e| with_context(e.into_backend_error(), what))
    }
}

pub trait IntoBackendError {
    fn into_backend_error(self) -> BackendError;
}

pub(crate) fn from_http(error: &HttpError) -> BackendError {
    use matrix_sdk::{
        RefreshTokenError,
        authentication::oauth::error::{HttpClientError, OAuthError, RequestTokenError},
    };
    match error {
        // A request that met an earlier request's failure, or a refused
        // access token whose renewal failed: told as that failure, whose
        // text names the address it went to.
        HttpError::Cached(inner)
        | HttpError::RefreshToken(RefreshTokenError::MatrixAuth(inner)) => {
            return from_http(inner);
        }
        HttpError::RefreshToken(RefreshTokenError::OAuth(oauth)) => {
            if let OAuthError::RefreshToken(RequestTokenError::Request(request)) = &**oauth {
                return match request {
                    HttpClientError::Reqwest(reqwest) => {
                        connection_error(&**reqwest, unanswered(reqwest))
                    }
                    _ => BackendError::new(ErrorCode::Network, CONNECTION_LOST.to_owned()),
                };
            }
        }
        _ => {}
    }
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
    if cannot_reach {
        CANNOT_REACH
    } else if error.is_timeout() {
        NO_ANSWER_IN_TIME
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

/// Whether the homeserver itself answered with `error`, and not something
/// before it with a web page: the network of a plane or a hotel answers every
/// address so until its user signed in there, and says nothing of the
/// homeserver with it.
pub(crate) fn by_homeserver(error: &matrix_sdk::ruma::api::error::Error) -> bool {
    !matches!(&error.body, ErrorBody::NotJson { bytes, .. } if is_page(bytes))
}

/// Whether a body is a web page.
pub(crate) fn is_page(body: &[u8]) -> bool {
    let start = body.trim_ascii_start();
    [&b"<!doctype html"[..], b"<html"]
        .iter()
        .any(|page| start.len() >= page.len() && start[..page.len()].eq_ignore_ascii_case(page))
}

/// Whether `error` is the homeserver's own refusal with one of these
/// statuses.
pub(crate) fn refused_with(
    error: Option<&matrix_sdk::ruma::api::error::Error>,
    statuses: &[u16],
) -> bool {
    error
        .is_some_and(|error| statuses.contains(&error.status_code.as_u16()) && by_homeserver(error))
}

/// Whether `error` is a request that went out and got no answer because its
/// connection failed, short of the homeserver's time running out: sending
/// it again, on a new connection, can be answered. A refused certificate or
/// redirect is not, nor anything the homeserver answered.
pub(crate) fn dropped(error: &HttpError) -> bool {
    match error {
        HttpError::Reqwest(reqwest) => dropped_reqwest(reqwest),
        // In Firefox (the SDK's `http_client/wasm.rs`).
        HttpError::Transport(what) => what == matrix_sdk::REQUEST_LOST,
        _ => false,
    }
}

/// [`dropped`], for a request of the backend's own.
pub(crate) fn dropped_reqwest(error: &matrix_sdk::reqwest::Error) -> bool {
    !error.is_timeout() && connection_error(error, String::new()).code == ErrorCode::Network
}

/// [`dropped`], for what the SDK says of a request.
pub(crate) fn dropped_sdk(error: &matrix_sdk::Error) -> bool {
    matches!(error, matrix_sdk::Error::Http(http) if dropped(http))
}

/// Whether `error` may be gone when the same is asked a moment later: the
/// connection dropped, or the homeserver, or what stands before it, failed.
pub(crate) fn passing_sdk(error: &matrix_sdk::Error) -> bool {
    dropped_sdk(error)
        || error
            .as_client_api_error()
            .is_some_and(|error| error.status_code.is_server_error())
}

/// A request to a homeserver on this device that closes each connection
/// before answering: the error the HTTP client gives for it.
#[cfg(all(test, not(target_family = "wasm")))]
pub(crate) async fn a_dropped_connection() -> matrix_sdk::reqwest::Error {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let mut request = [0u8; 4096];
            let _ = socket.read(&mut request).await;
        }
    });
    crate::transport::client(None)
        .unwrap()
        .get(format!(
            "http://{address}/_matrix/client/v3/rooms/!a:b.c/messages"
        ))
        .send()
        .await
        .unwrap_err()
}

/// When a request for something to read is sent again after its
/// connection dropped ([`dropped`]): at once, on a new connection, then a
/// second later; after that its failure stands. One that costs the homeserver
/// work waits longer ([`resend_pause`]).
#[cfg(not(test))]
pub(crate) const RESENDS: [std::time::Duration; 2] =
    [std::time::Duration::ZERO, std::time::Duration::from_secs(1)];
#[cfg(test)]
pub(crate) const RESENDS: [std::time::Duration; 2] = [
    std::time::Duration::ZERO,
    std::time::Duration::from_millis(20),
];

/// How long to wait before a request that dropped after `ran` is sent again,
/// where `pause` is the one of [`RESENDS`]: at least as long as it ran, as the
/// homeserver may still be at work on it.
pub(crate) fn resend_pause(
    pause: std::time::Duration,
    ran: std::time::Duration,
) -> std::time::Duration {
    pause.max(ran)
}

/// Whether what failed with `error` may work later with nothing changed but
/// the time or the connection: no answer came, for whatever reason, or the
/// homeserver was not up to it or limits its requests. Anything else the
/// homeserver answered is its answer.
pub(crate) fn passes(error: &BackendError) -> bool {
    match (error.code, &error.matrix) {
        (ErrorCode::Matrix, Some(matrix)) => {
            matches!(matrix.status, 408 | 429 | 500..=599) || matrix.errcode == "M_LIMIT_EXCEEDED"
        }
        (
            ErrorCode::Network
            | ErrorCode::Timeout
            | ErrorCode::Certificate
            | ErrorCode::Insecure
            | ErrorCode::Redirected,
            _,
        ) => true,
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
        from_sdk(&self)
    }
}

pub(crate) fn from_sdk(error: &matrix_sdk::Error) -> BackendError {
    match error {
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
            BackendError::new(ErrorCode::EncryptionPending, error.to_string())
        }
        other => BackendError::internal(other.to_string()),
    }
}

/// The SDK's error a timeline's error carries, when a request of the SDK's
/// failed: a page of the timeline that did not come.
pub(crate) fn timeline_sdk_error(
    error: &matrix_sdk_ui::timeline::Error,
) -> Option<&matrix_sdk::Error> {
    use matrix_sdk::paginators::PaginatorError;
    use matrix_sdk_ui::timeline::{Error, PaginationError};
    match error {
        Error::EventCacheError(error)
        | Error::PaginationError(PaginationError::EventCache(error)) => {
            event_cache_sdk_error(error)
        }
        Error::PaginationError(PaginationError::Pagination(PaginatorError::SdkError(error))) => {
            Some(error)
        }
        _ => None,
    }
}

/// The SDK's error an event cache's error carries, when a request of the
/// SDK's failed.
fn event_cache_sdk_error(
    error: &matrix_sdk::event_cache::EventCacheError,
) -> Option<&matrix_sdk::Error> {
    use matrix_sdk::{event_cache::EventCacheError, paginators::PaginatorError};
    match error {
        EventCacheError::PaginationError(error)
        | EventCacheError::InitialPaginationError(PaginatorError::SdkError(error)) => Some(error),
        _ => None,
    }
}

/// Whether the homeserver does not have the event a timeline is around, or
/// does not show it to the user. The SDK keeps no more of its answer (a 404).
fn event_is_missing(error: &matrix_sdk_ui::timeline::Error) -> bool {
    use matrix_sdk::{event_cache::EventCacheError, paginators::PaginatorError};
    use matrix_sdk_ui::timeline::{Error, PaginationError};
    let (Error::EventCacheError(EventCacheError::InitialPaginationError(error))
    | Error::PaginationError(
        PaginationError::EventCache(EventCacheError::InitialPaginationError(error))
        | PaginationError::Pagination(error),
    )) = error
    else {
        return false;
    };
    matches!(error, PaginatorError::EventNotFound(_))
}

/// A timeline's error says what the homeserver or the connection said, as
/// the request's own error would, rather than the SDK's text of it.
impl IntoBackendError for matrix_sdk_ui::timeline::Error {
    fn into_backend_error(self) -> BackendError {
        if event_is_missing(&self) {
            return BackendError {
                code: ErrorCode::Matrix,
                message: "the homeserver does not have the message".to_owned(),
                matrix: Some(MatrixErrorInfo {
                    errcode: "M_NOT_FOUND".to_owned(),
                    status: 404,
                    retry_after_ms: None,
                }),
            };
        }
        match timeline_sdk_error(&self) {
            Some(error) => from_history(error),
            None => BackendError::internal(self.to_string()),
        }
    }
}

/// The failure of a request for messages. Every homeserver knows these: a 404
/// without the error code a homeserver gives is from a proxy that does not
/// find the homeserver, as while that restarts.
fn from_history(error: &matrix_sdk::Error) -> BackendError {
    let nameless_404 = error.as_client_api_error().is_some_and(|answer| {
        answer.status_code.as_u16() == 404 && !matches!(answer.body, ErrorBody::Standard(_))
    });
    if nameless_404 {
        BackendError::new(ErrorCode::Network, CANNOT_REACH.to_owned())
    } else {
        from_sdk(error)
    }
}

/// What the user is told of the SDK's error: the homeserver's words or the
/// connection's, never the HTTP client's text, which names the address.
pub(crate) fn sdk_message(error: &matrix_sdk::Error) -> String {
    from_sdk(error).message
}

/// The SDK's error a room list's error carries, when a request failed.
fn room_list_sdk_error(
    error: &matrix_sdk_ui::room_list_service::Error,
) -> Option<&matrix_sdk::Error> {
    use matrix_sdk_ui::room_list_service::Error;
    match error {
        Error::SlidingSync(error) => Some(error),
        Error::EventCache(error) => event_cache_sdk_error(error),
        _ => None,
    }
}

/// The SDK's error a sync's error carries, when a request failed.
fn sync_sdk_error(error: &matrix_sdk_ui::sync_service::Error) -> Option<&matrix_sdk::Error> {
    use matrix_sdk_ui::{encryption_sync_service, sync_service::Error};
    match error {
        Error::RoomList(error) => room_list_sdk_error(error),
        Error::EncryptionSync(
            encryption_sync_service::Error::SlidingSync(error)
            | encryption_sync_service::Error::ClientError(error),
        ) => Some(error),
        _ => None,
    }
}

impl IntoBackendError for matrix_sdk_ui::sync_service::Error {
    fn into_backend_error(self) -> BackendError {
        match sync_sdk_error(&self) {
            Some(error) => from_sdk(error),
            None => BackendError::internal(self.to_string()),
        }
    }
}

impl IntoBackendError for matrix_sdk_ui::room_list_service::Error {
    fn into_backend_error(self) -> BackendError {
        match room_list_sdk_error(&self) {
            Some(error) => from_sdk(error),
            None => BackendError::internal(self.to_string()),
        }
    }
}

impl IntoBackendError for matrix_sdk::event_cache::EventCacheError {
    fn into_backend_error(self) -> BackendError {
        match event_cache_sdk_error(&self) {
            Some(error) => from_history(error),
            None => BackendError::internal(self.to_string()),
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
    matrix_sdk::IdParseError,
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

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_dropped_connection_is_said_in_words_and_may_be_asked_again() {
        let error = a_dropped_connection().await;
        assert!(dropped_reqwest(&error));
        let said = from_reqwest(&error);
        assert_eq!(said.code, ErrorCode::Network);
        assert_eq!(said.message, CONNECTION_LOST);
        assert!(dropped_sdk(&matrix_sdk::Error::Http(Box::new(
            HttpError::Reqwest(error)
        ))));
        // A homeserver not listening (restarting, perhaps) is asked again
        // too, and said to be out of reach.
        let gone = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let gone_at = gone.local_addr().unwrap();
        drop(gone);
        let refused = crate::transport::client(None)
            .unwrap()
            .get(format!("http://{gone_at}/"))
            .send()
            .await
            .unwrap_err();
        assert_eq!(from_reqwest(&refused).message, CANNOT_REACH);
        assert!(dropped_reqwest(&refused));
        assert!(!dropped(&HttpError::RefreshedNotReplayed));
    }

    #[test]
    fn a_message_the_homeserver_does_not_have_is_said_as_it_said_it() {
        use matrix_sdk::{
            event_cache::EventCacheError, paginators::PaginatorError, ruma::owned_event_id,
        };
        use matrix_sdk_ui::timeline::{Error, PaginationError};
        let missing = || PaginatorError::EventNotFound(owned_event_id!("$gone"));
        for error in [
            Error::EventCacheError(EventCacheError::InitialPaginationError(missing())),
            Error::PaginationError(PaginationError::EventCache(
                EventCacheError::InitialPaginationError(missing()),
            )),
            Error::PaginationError(PaginationError::Pagination(missing())),
        ] {
            let said = Err::<(), _>(error)
                .context("opening the timeline")
                .unwrap_err();
            assert_eq!(said.code, ErrorCode::Matrix);
            let matrix = said.matrix.unwrap();
            assert_eq!(
                (matrix.status, matrix.errcode.as_str()),
                (404, "M_NOT_FOUND")
            );
        }
    }

    #[test]
    fn a_proxy_that_does_not_find_the_homeserver_says_nothing_of_a_message() {
        use matrix_sdk::{
            RumaApiError,
            event_cache::EventCacheError,
            paginators::PaginatorError,
            ruma::api::{EndpointError, error::FromHttpResponseError},
        };
        use matrix_sdk_ui::timeline::Error;
        let answered = |body: &'static [u8]| {
            let response = matrix_sdk::ruma::exports::http::Response::builder()
                .status(404)
                .body(body)
                .unwrap();
            let error = FromHttpResponseError::Server(RumaApiError::from_http_response(response));
            std::sync::Arc::new(matrix_sdk::Error::Http(Box::new(HttpError::Api(Box::new(
                error,
            )))))
        };
        let said = |body: &'static [u8]| {
            Error::EventCacheError(EventCacheError::InitialPaginationError(
                PaginatorError::SdkError(answered(body)),
            ))
            .into_backend_error()
        };
        // As a gap in a room is filled.
        let filling = |body| EventCacheError::PaginationError(answered(body)).into_backend_error();
        for body in [
            &b""[..],
            b"404 page not found",
            b"<!DOCTYPE html><html>",
            b"{}",
        ] {
            for said in [said(body), filling(body)] {
                assert_eq!(
                    (said.code, said.message.as_str()),
                    (ErrorCode::Network, CANNOT_REACH)
                );
                assert!(passes(&said));
            }
        }
        // The homeserver's own answer stands.
        let own = said(br#"{"errcode":"M_UNRECOGNIZED","error":"no"}"#);
        assert_eq!(own.matrix.unwrap().errcode, "M_UNRECOGNIZED");
    }

    #[test]
    fn a_connection_lost_in_firefox_may_be_asked_again() {
        let dropped = |what: &str| dropped(&HttpError::Transport(what.to_owned()));
        assert!(dropped(matrix_sdk::REQUEST_LOST));
        assert!(!dropped("the request timed out"));
        assert!(!dropped("the client is being put away"));
    }

    /// A refused access token whose renewal got no answer, a request that
    /// met an earlier one's failure, and a sync that stopped on either are
    /// told in words a page can retry on: the HTTP client's own text names
    /// the homeserver's address.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_renewal_that_got_no_answer_is_said_in_words() {
        use matrix_sdk::{
            RefreshTokenError,
            authentication::oauth::error::{HttpClientError, OAuthError, RequestTokenError},
        };
        use matrix_sdk_ui::{room_list_service, sync_service};
        use std::sync::Arc;

        let renewal = HttpError::RefreshToken(RefreshTokenError::MatrixAuth(Arc::new(
            HttpError::Reqwest(a_dropped_connection().await),
        )));
        let cached = HttpError::Cached(Arc::new(HttpError::Reqwest(a_dropped_connection().await)));
        let oauth = HttpError::RefreshToken(RefreshTokenError::OAuth(Arc::new(
            OAuthError::RefreshToken(RequestTokenError::Request(HttpClientError::Reqwest(
                Box::new(a_dropped_connection().await),
            ))),
        )));
        for error in [renewal, cached, oauth] {
            let said = from_http(&error);
            assert_eq!(said.code, ErrorCode::Network, "{error}");
            assert_eq!(said.message, CONNECTION_LOST, "{error}");
        }

        let sync = sync_service::Error::RoomList(room_list_service::Error::SlidingSync(
            matrix_sdk::Error::Http(Box::new(HttpError::Reqwest(a_dropped_connection().await))),
        ));
        let said = sync.into_backend_error();
        assert_eq!(said.code, ErrorCode::Network);
        assert_eq!(said.message, CONNECTION_LOST);
    }

    #[test]
    fn a_web_page_is_not_the_homeservers_word() {
        for page in [
            "<!DOCTYPE html><html>",
            " \r\n<HTML lang=en>",
            "<!doctype HTML>",
        ] {
            assert!(is_page(page.as_bytes()), "{page}");
        }
        for other in ["", "<svg/>", "{}", "404 page not found", "<!doctype"] {
            assert!(!is_page(other.as_bytes()), "{other}");
        }
    }

    #[test]
    fn what_passes_is_told_from_the_homeservers_answer() {
        let answered = |status, errcode: &str| BackendError {
            code: ErrorCode::Matrix,
            message: String::new(),
            matrix: Some(MatrixErrorInfo {
                errcode: errcode.to_owned(),
                status,
                retry_after_ms: None,
            }),
        };
        for (status, errcode) in [
            (429, "M_LIMIT_EXCEEDED"),
            (400, "M_LIMIT_EXCEEDED"),
            (500, "M_UNKNOWN"),
            (502, "M_UNKNOWN"),
            (504, "M_UNKNOWN"),
        ] {
            assert!(passes(&answered(status, errcode)), "{status} {errcode}");
        }
        for (status, errcode) in [
            (400, "M_UNKNOWN"),
            (401, "M_UNKNOWN_TOKEN"),
            (403, "M_FORBIDDEN"),
            (404, "M_NOT_FOUND"),
        ] {
            assert!(!passes(&answered(status, errcode)), "{status} {errcode}");
        }
        assert!(passes(&BackendError::new(
            ErrorCode::Network,
            CONNECTION_LOST
        )));
        assert!(!passes(&BackendError::internal("the store")));
        assert!(!passes(&BackendError::not_found("no room")));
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
