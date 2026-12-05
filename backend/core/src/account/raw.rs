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

/// Whether `path`, set on the homeserver's address as `send_raw` sets it,
/// names a sync endpoint of the client-server API: `/_matrix/client/<version>/
/// sync` or `/_matrix/client/unstable/<feature>/sync`, after the address is
/// normalized and its segments decoded, so neither a dot segment, an encoded
/// letter, an empty segment nor a trailing slash gets one through.
fn is_sync(homeserver: &url::Url, path: &str) -> bool {
    let mut url = homeserver.clone();
    url.set_path(path);
    let Some(segments) = url.path_segments() else {
        return false;
    };
    let segments = segments
        .map(|segment| percent_encoding::percent_decode_str(segment).decode_utf8_lossy())
        .filter(|segment| !segment.is_empty())
        .collect::<Vec<_>>();
    let segments = segments.iter().map(|s| s.as_ref()).collect::<Vec<&str>>();
    match segments.as_slice() {
        ["_matrix", "client", "unstable", _, "sync"] => true,
        ["_matrix", "client", version, "sync"] => *version != "unstable",
        _ => false,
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

    /// `raw.request` as the UI sends it: anything but a sync. A sync of the
    /// page's own, classic or sliding, could take the device's to-device
    /// messages (room keys, verifications) away from its running sync on
    /// some homeservers, and the device's account data and state are read
    /// from its store instead (`account.listData`, `accountDataEvents`).
    pub(crate) async fn page_raw_request(&self, params: RawRequestParams) -> Result<Json> {
        if is_sync(&self.client.homeserver(), &params.path) {
            return Err(BackendError::bad_request(
                "a sync cannot be requested: the device's own sync runs already",
            ));
        }
        self.raw_request(params).await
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
    fn no_sync_endpoint_can_be_requested_by_the_page() {
        let homeserver = url::Url::parse("https://matrix.example.org").unwrap();
        for path in [
            "/_matrix/client/v3/sync",
            "/_matrix/client/r0/sync",
            "/_matrix/client/v3/sync/",
            "/_matrix/client/v3//sync",
            "/_matrix/client/v3/%73ync",
            "/_matrix/client/v3/joined_rooms/../sync",
            "/_matrix/client/v3/./sync",
            "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync",
            "/_matrix/client/unstable/org.matrix.msc3575/sync",
        ] {
            assert!(is_sync(&homeserver, path), "{path} is a sync");
        }
        for path in [
            "/_matrix/client/v3/joined_rooms",
            "/_matrix/client/v3/user/@a:example.org/account_data/sync",
            "/_matrix/client/v3/rooms/!r:example.org/state",
            "/_matrix/client/v3/user/@a:example.org/filter",
            "/_matrix/federation/v1/sync",
            "/_matrix/client/sync",
            "/_matrix/client/unstable/sync",
        ] {
            assert!(!is_sync(&homeserver, path), "{path} is not a sync");
        }
        // The path replaces a homeserver's own, as `send_raw` sets it.
        let prefixed = url::Url::parse("https://example.org/matrix/").unwrap();
        assert!(is_sync(&prefixed, "/_matrix/client/v3/sync"));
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
