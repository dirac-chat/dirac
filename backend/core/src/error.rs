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
        HttpError::Reqwest(_) => BackendError::new(ErrorCode::Network, message),
        _ => BackendError::internal(message),
    }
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

/// What a command fails with while the homeserver wants the account's
/// password before it goes on: `M_FORBIDDEN` with status 401, as the
/// homeserver itself says it. The UI asks for the password and sends the
/// command again with it.
pub fn unauthorized(message: &str) -> BackendError {
    BackendError {
        code: ErrorCode::Matrix,
        message: message.to_owned(),
        matrix: Some(MatrixErrorInfo {
            errcode: "M_FORBIDDEN".to_owned(),
            status: 401,
            retry_after_ms: None,
        }),
    }
}
