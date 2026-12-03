//! `raw.request`: any client-server API request, so that rare features need
//! no protocol change; and `homeserver.features`, so that the UI offers them
//! only where the homeserver has them.

use dirac_protocol::{
    BackendError, ErrorCode, HomeserverFeatures, Json, MatrixErrorInfo, RawRequestParams,
};
use matrix_sdk::{
    reqwest::{Method, header::CONTENT_TYPE},
    ruma::api::{MatrixVersion, SupportedVersions},
};
use serde_json::Value;

use super::Active;
use crate::error::{Context, Result};

/// What a homeserver with these versions and features offers.
fn features_of(supported: &SupportedVersions) -> HomeserverFeatures {
    let since = |version: MatrixVersion| supported.versions.iter().any(|v| *v >= version);
    let unstable = |flag: &str| supported.features.iter().any(|f| f.as_str() == flag);
    let stable = since(MatrixVersion::V1_13);
    let proposed = unstable("org.matrix.msc4151");
    HomeserverFeatures {
        report_room: stable || proposed,
        report_room_unstable: !stable && proposed,
    }
}

impl Active {
    /// The SDK keeps the homeserver's `/versions` answer, so this asks the
    /// homeserver at most once.
    pub(crate) async fn homeserver_features(&self) -> Result<HomeserverFeatures> {
        let supported = self
            .client
            .supported_versions()
            .await
            .context("asking the homeserver for its versions")?;
        Ok(features_of(&supported))
    }

    pub(crate) async fn raw_request(&self, params: RawRequestParams) -> Result<Json> {
        if !params.path.starts_with("/_matrix/") {
            return Err(BackendError::bad_request(
                "the path must start with /_matrix/",
            ));
        }
        let method = Method::from_bytes(params.method.to_ascii_uppercase().as_bytes())
            .map_err(|_| BackendError::bad_request(format!("unknown method {}", params.method)))?;
        let body = match &params.body {
            Some(body) => Some((
                "application/json",
                serde_json::to_vec(body)
                    .map_err(|e| BackendError::bad_request(format!("body: {e}")))?,
            )),
            None => None,
        };
        self.send_raw(method, &params.path, params.query.as_deref(), body)
            .await
    }

    /// Sends a request to the homeserver as the account, with a body of the
    /// given media type, and reads the answer as JSON.
    pub(super) async fn send_raw(
        &self,
        method: Method,
        path: &str,
        query: Option<&[(String, String)]>,
        body: Option<(&str, Vec<u8>)>,
    ) -> Result<Json> {
        let mut url = self.client.homeserver();
        url.set_path(path);
        if let Some(query) = query {
            url.query_pairs_mut().extend_pairs(query);
        }

        let token = self
            .client
            .access_token()
            .ok_or_else(|| BackendError::internal("no access token"))?;
        let sends_body = body.is_some() || matches!(method, Method::POST | Method::PUT);
        let http = self.client.http_client();
        // A body goes over the client whose redirects never send it to
        // another origin.
        let client = if sends_body {
            http.raw_for_bodies()
        } else {
            http.raw()
        };
        let mut request = client.request(method, url).bearer_auth(token);
        let length = body.as_ref().map_or(0, |(_, bytes)| bytes.len());
        if let Some((content_type, bytes)) = body {
            request = request.header(CONTENT_TYPE, content_type).body(bytes);
        }
        // The native HTTP client leaves the length out when the body is
        // empty, and Synapse refuses an upload without one. In a browser,
        // fetch states it on its own and will not take it from a page.
        #[cfg(not(target_family = "wasm"))]
        if sends_body {
            request = request.header(matrix_sdk::reqwest::header::CONTENT_LENGTH, length);
        }
        #[cfg(target_family = "wasm")]
        let _ = (sends_body, length);

        let response = request
            .send()
            .await
            .map_err(|e| crate::error::from_reqwest(&e))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|e| crate::error::from_reqwest(&e))?;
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

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::api::FeatureFlag;

    use super::*;

    fn supported(versions: &[MatrixVersion], features: &[&str]) -> SupportedVersions {
        SupportedVersions {
            versions: versions.iter().copied().collect(),
            features: features.iter().map(|f| FeatureFlag::from(*f)).collect(),
        }
    }

    #[test]
    fn rooms_can_be_reported_from_matrix_1_13_or_with_the_unstable_flag() {
        let report = |versions: &[MatrixVersion], features: &[&str]| {
            features_of(&supported(versions, features)).report_room
        };
        assert!(!report(&[MatrixVersion::V1_11, MatrixVersion::V1_12], &[]));
        assert!(report(&[MatrixVersion::V1_12, MatrixVersion::V1_13], &[]));
        // A homeserver that lists only newer versions still has it.
        assert!(report(&[MatrixVersion::V1_14], &[]));
        assert!(report(&[MatrixVersion::V1_12], &["org.matrix.msc4151"]));
        assert!(!report(&[MatrixVersion::V1_12], &["org.matrix.msc4150"]));
        // Before 1.13 only the proposal's own endpoint is there.
        let unstable = |versions: &[MatrixVersion], features: &[&str]| {
            features_of(&supported(versions, features)).report_room_unstable
        };
        assert!(unstable(&[MatrixVersion::V1_12], &["org.matrix.msc4151"]));
        assert!(!unstable(&[MatrixVersion::V1_13], &["org.matrix.msc4151"]));
        assert!(!unstable(&[MatrixVersion::V1_12], &[]));
    }
}
