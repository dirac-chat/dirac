//! `raw.request`: any client-server API request, so that rare features need
//! no protocol change.

use dirac_protocol::{BackendError, ErrorCode, Json, MatrixErrorInfo, RawRequestParams};
use matrix_sdk::reqwest::{Method, header::CONTENT_TYPE};
use serde_json::Value;

use super::Active;
use crate::error::Result;

impl Active {
    pub(crate) async fn raw_request(&self, params: RawRequestParams) -> Result<Json> {
        if !params.path.starts_with("/_matrix/") {
            return Err(BackendError::bad_request(
                "the path must start with /_matrix/",
            ));
        }
        let method = Method::from_bytes(params.method.to_ascii_uppercase().as_bytes())
            .map_err(|_| BackendError::bad_request(format!("unknown method {}", params.method)))?;

        let mut url = self.client.homeserver();
        url.set_path(&params.path);
        if let Some(query) = &params.query {
            url.query_pairs_mut().extend_pairs(query);
        }

        let token = self
            .client
            .access_token()
            .ok_or_else(|| BackendError::internal("no access token"))?;
        let mut request = self
            .client
            .http_client()
            .request(method, url)
            .bearer_auth(token);
        if let Some(body) = &params.body {
            let bytes = serde_json::to_vec(body)
                .map_err(|e| BackendError::bad_request(format!("body: {e}")))?;
            request = request.header(CONTENT_TYPE, "application/json").body(bytes);
        }

        let response = request
            .send()
            .await
            .map_err(|e| BackendError::new(ErrorCode::Network, e.to_string()))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|e| BackendError::new(ErrorCode::Network, e.to_string()))?;
        let body: Value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap_or(Value::Null)
        };

        if status.is_success() {
            return Ok(body);
        }
        let errcode = body
            .get("errcode")
            .and_then(Value::as_str)
            .unwrap_or("M_UNKNOWN")
            .to_owned();
        let message = body
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("the homeserver answered {status}"));
        let retry_after_ms = body
            .get("retry_after_ms")
            .and_then(Value::as_u64)
            .map(|ms| ms.min(u32::MAX as u64) as u32);
        Err(BackendError {
            code: ErrorCode::Matrix,
            message,
            matrix: Some(MatrixErrorInfo {
                errcode,
                status: status.as_u16(),
                retry_after_ms,
            }),
        })
    }
}
