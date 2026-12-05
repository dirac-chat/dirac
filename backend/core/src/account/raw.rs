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

/// A sync endpoint of the client-server API, by the route a request's path
/// takes on the homeserver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SyncRoute {
    /// The classic sync, `/_matrix/client/<version>/sync` (`v3`, `r0`, any
    /// `v` and a number, or `api/v1`).
    Classic,
    /// A sliding sync, `/_matrix/client/unstable/<feature>/sync`, as the
    /// SDK's own syncs are.
    Sliding,
}

/// The sync endpoint a request to `url` reaches, if any.
///
/// Only the endpoints themselves: the whole path is `/_matrix/client/`, then
/// one version (or `unstable` and a feature), then `sync`. Other paths may
/// well end in `sync`: a room pack named `sync` is read at
/// `.../rooms/{room}/state/im.ponies.room_emotes/sync`. Segments are
/// compared percent-decoded, as the homeserver reads them, and an empty
/// segment (a trailing or doubled slash) is skipped, as homeservers that
/// normalize the path skip it; dot segments are gone already, since `url`
/// is normalized when its path is set.
pub(crate) fn sync_route(url: &matrix_sdk::reqwest::Url) -> Option<SyncRoute> {
    let decoded: Vec<String> = url
        .path_segments()
        .into_iter()
        .flatten()
        .filter(|segment| !segment.is_empty())
        .map(percent_decoded)
        .collect();
    let segments: Vec<&str> = decoded.iter().map(String::as_str).collect();
    match segments.as_slice() {
        ["_matrix", "client", version, "sync"] if is_client_version(version) => {
            Some(SyncRoute::Classic)
        }
        ["_matrix", "client", "api", "v1", "sync"] => Some(SyncRoute::Classic),
        ["_matrix", "client", "unstable", _, "sync"] => Some(SyncRoute::Sliding),
        _ => None,
    }
}

/// Whether a request is a classic sync (`GET` on [`SyncRoute::Classic`]),
/// which `raw.request` never sends: the device's only classic sync is the
/// one named in `classic_sync`, sent only where that allows one.
///
/// The SDK's sliding syncs read what the homeserver holds for this device:
/// the encryption sync takes the room keys and verification requests sent
/// to it. A classic sync without `since` hands the same to whoever asked,
/// and Continuwuity deletes them from the device's inbox once it answered,
/// so the room keys never reach the SDK and the messages they open stay
/// unreadable for good. The sliding syncs are POSTs to another path.
pub(crate) fn is_classic_sync(method: &Method, url: &matrix_sdk::reqwest::Url) -> bool {
    *method == Method::GET && sync_route(url) == Some(SyncRoute::Classic)
}

/// Whether `path`, set on the homeserver's address as `send_raw` sets it,
/// names a sync endpoint of any kind: what the page may never request.
fn is_sync(homeserver: &url::Url, path: &str) -> bool {
    let mut url = homeserver.clone();
    url.set_path(path);
    sync_route(&url).is_some()
}

/// Whether a path segment names a version of the client-server API: `r0`,
/// or `v` and a number.
fn is_client_version(segment: &str) -> bool {
    segment == "r0"
        || segment
            .strip_prefix('v')
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
}

/// A path segment with its `%XX` escapes decoded, as the homeserver reads
/// it.
fn percent_decoded(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let escaped = (bytes[at] == b'%')
            .then(|| segment.get(at + 1..at + 3))
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match escaped {
            Some(byte) => {
                decoded.push(byte);
                at += 3;
            }
            None => {
                decoded.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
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
        if is_classic_sync(&method, &url) {
            return Err(BackendError::bad_request(
                "a sync of its own would take what this device's sync is to read",
            ));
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
    fn a_classic_sync_is_never_sent() {
        let classic = |method: Method, path: &str| {
            let mut url = matrix_sdk::reqwest::Url::parse("https://hs.example.org").unwrap();
            url.set_path(path);
            is_classic_sync(&method, &url)
        };
        for path in [
            "/_matrix/client/v3/sync",
            "/_matrix/client/r0/sync",
            "/_matrix/client/api/v1/sync",
            "/_matrix/client/v1/sync",
            "/_matrix/client/v4/sync",
            "/_matrix/client/v3/sync/",
            "/_matrix/client/r0/sync/",
            "/_matrix/client/api/v1/sync/",
            "//_matrix/client/v3//sync",
            "/_matrix/client/v3/%73ync",
            "/_matrix/client/%76%33/sync",
            "/%5Fmatrix/client/r0/sync",
        ] {
            assert!(classic(Method::GET, path), "{path}");
        }
        // Other paths with `sync` in them: a room pack named `sync` is read
        // before it is edited or deleted.
        for path in [
            "/_matrix/client/v3/rooms/!room:hs.example.org/state/im.ponies.room_emotes/sync",
            "/_matrix/client/v3/rooms/%21room%3Ahs.example.org/state/im.ponies.room_emotes/sync",
            "/_matrix/client/v3/rooms/!room:hs.example.org/state/im.ponies.room_emotes/sync/",
            "/_matrix/client/v3/rooms/!room:hs.example.org/state/org.example.sync/",
            "/_matrix/client/v3/rooms/!room:hs.example.org/state/sync/sync",
            "/_matrix/client/v3/user/@me:hs.example.org/account_data/sync",
            "/_matrix/client/v3/directory/room/%23sync%3Ahs.example.org",
            "/_matrix/client/v3/directory/room/sync",
            "/_matrix/client/v1/media/download/hs.example.org/sync",
            "/_matrix/client/v1/media/thumbnail/hs.example.org/sync",
            "/_matrix/client/v3/sync_tokens",
            "/_matrix/client/unstable/sync",
            "/_matrix/client/vx/sync",
            "/_matrix/client/v/sync",
            "/_matrix/client/sync",
            "/_matrix/client/v3/%2Fsync",
        ] {
            assert!(!classic(Method::GET, path), "{path}");
        }
        // The SDK's sliding syncs, and other requests.
        let sliding = "/_matrix/client/unstable/org.matrix.simplified_msc3575/sync";
        assert!(!classic(Method::POST, sliding));
        assert!(!classic(Method::POST, "/_matrix/client/v3/sync"));
        assert!(!classic(Method::GET, "/_matrix/client/v3/devices"));
        assert!(!classic(Method::GET, "/_matrix/client/v3/sync/extra"));
        assert!(!classic(Method::GET, "/_matrix/media/v3/sync"));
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
