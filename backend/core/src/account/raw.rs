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

use super::{Active, auth::token_replaced};
use crate::error::{Context, Result};

/// The most read of one answer: several times the members of the largest
/// rooms there are.
#[cfg(not(test))]
const LARGEST_ANSWER: usize = 256 * 1024 * 1024;
#[cfg(test)]
const LARGEST_ANSWER: usize = 1024 * 1024;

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
    /// `v` and a number, or `api/v1`), and what it replaced, which Synapse
    /// still answers at a like cost: `initialSync`, of the account or of a
    /// room, and the waiting `events`.
    Classic,
    /// A sliding sync, `/_matrix/client/unstable/<feature>/sync`, as the
    /// SDK's own syncs are.
    Sliding,
}

/// The sync endpoint a request to `url` reaches, if any.
///
/// Only the endpoints themselves: the whole path is `/_matrix/client/`, then
/// one version (or `unstable` and a feature), then the endpoint. Other paths may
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
        .map(decoded_segment)
        .collect();
    let segments: Vec<&str> = decoded.iter().map(String::as_str).collect();
    let endpoint = match segments.as_slice() {
        ["_matrix", "client", "unstable", _, "sync"] => return Some(SyncRoute::Sliding),
        ["_matrix", "client", "api", "v1", endpoint @ ..] => endpoint,
        ["_matrix", "client", version, endpoint @ ..] if is_client_version(version) => endpoint,
        _ => return None,
    };
    matches!(
        endpoint,
        ["sync" | "initialSync" | "events"] | ["rooms", _, "initialSync"]
    )
    .then_some(SyncRoute::Classic)
}

/// Whether a request is a classic sync (`GET` on [`SyncRoute::Classic`]),
/// which `raw.request` never sends, and nothing else does
/// (`scripts/check-classic-sync.mjs` fails on any call site).
///
/// The SDK's sliding syncs read what the homeserver holds for this device:
/// the encryption sync takes the room keys and verification requests sent
/// to it. A classic sync without `since` hands the same to whoever asked,
/// and Continuwuity deletes them from the device's inbox once it answered,
/// so the room keys never reach the SDK and the messages they open stay
/// unreadable for good. It is an initial sync besides: the homeserver goes
/// through every room of the account, whatever the filter leaves out, and
/// goes on after the client gave up waiting. The sliding syncs are POSTs to
/// another path.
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
fn decoded_segment(segment: &str) -> String {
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
    /// Never a message either, and a room's encryption or a room created
    /// encrypted is recorded first ([`Self::raw_command`]).
    pub(crate) async fn page_raw_request(&self, params: RawRequestParams) -> Result<Json> {
        if is_sync(&self.client.homeserver(), &params.path) {
            return Err(BackendError::bad_request(
                "a sync cannot be requested: the device's own sync runs already",
            ));
        }
        self.raw_command(params).await
    }

    /// `raw.request` as the UI asks for it: never a message, a room's
    /// encryption or a room created encrypted, which have commands of their
    /// own that record what this device asked for before it is asked.
    async fn raw_command(&self, mut params: RawRequestParams) -> Result<Json> {
        // Classified and sent as the one route the homeserver will see.
        params.path = canonical_path(&params.path);
        let method = Method::from_bytes(params.method.to_ascii_uppercase().as_bytes())
            .map_err(|_| BackendError::bad_request(format!("unknown method {}", params.method)))?;
        // A message goes through the commands that decide whether it may go
        // in plaintext, never around them.
        if method == Method::PUT && sends_message(&params.path) {
            // The crate's live tests send events as they are to set up what
            // they check; a build without the test feature has no way past.
            if test_setup_send(&params.path, cfg!(feature = "test-hooks")) {
                return self.raw_request(params).await;
            }
            return Err(BackendError::bad_request(
                "messages are sent with the timeline commands",
            ));
        }
        // A room's encryption, or a room created encrypted, is recorded as
        // the ordinary commands record it, before it is asked for: the room
        // never gets plaintext from this device from then on.
        if method == Method::PUT
            && let Some(room_id) = writes_room_encryption(&params.path)
        {
            return self.raw_encryption_write(room_id, params).await;
        }
        if method == Method::POST && params.path.trim_end_matches('/').ends_with("/createRoom") {
            let encrypted = match &params.body {
                Some(body) => {
                    let readable = body.is_object()
                        && body.get("initial_state").is_none_or(|state| {
                            state
                                .as_array()
                                .is_some_and(|events| events.iter().all(Json::is_object))
                        });
                    if !readable {
                        return Err(BackendError::bad_request(
                            "the request body must be an object whose initial_state is a list of events",
                        ));
                    }
                    super::room::creates_encrypted(body)
                }
                None => false,
            };
            let answer = self.raw_request(params).await?;
            if let Some(room_id) = answer
                .get("room_id")
                .and_then(Json::as_str)
                .and_then(|id| matrix_sdk::ruma::RoomId::parse(id).ok())
            {
                self.record_created_room(&room_id, encrypted).await?;
            }
            return Ok(answer);
        }
        self.raw_request(params).await
    }

    /// Whether the room must never get plaintext, from what the store keeps
    /// of it and of the rooms it replaces.
    async fn must_never_get_plaintext(&self, room_id: &matrix_sdk::ruma::RoomId) -> Result<bool> {
        must_never_get_plaintext(&self.client, room_id).await
    }

    /// A write of a room's `m.room.encryption` state event through the raw
    /// command, recorded as `room.setState` records it: the requirement and
    /// the content are stored first, then the request goes once.
    async fn raw_encryption_write(
        &self,
        room_id: matrix_sdk::ruma::OwnedRoomId,
        params: RawRequestParams,
    ) -> Result<Json> {
        let content = params.body.clone().filter(Json::is_object).ok_or_else(|| {
            BackendError::bad_request("the content of m.room.encryption must be an object")
        })?;
        let writing = self
            .client
            .begin_encryption_write(&room_id, content)
            .await
            .context("recording the encryption write")?;
        match self.raw_request(params).await {
            Ok(answer) => {
                writing.succeeded().await;
                Ok(answer)
            }
            Err(error) => {
                let status = error.matrix.as_ref().map(|matrix| matrix.status);
                if status.is_some_and(|status| {
                    (400..500).contains(&status) && ![401, 408, 429].contains(&status)
                }) {
                    writing.refused().await;
                } else {
                    // It may have arrived: the journal finishes it.
                    drop(writing);
                    self.encryption_writes.notify_one();
                }
                Err(error)
            }
        }
    }

    pub(crate) async fn raw_request(&self, mut params: RawRequestParams) -> Result<Json> {
        params.path = canonical_path(&params.path);
        if !params.path.starts_with("/_matrix/") {
            return Err(BackendError::bad_request(
                "the path must start with /_matrix/",
            ));
        }
        let method = Method::from_bytes(params.method.to_ascii_uppercase().as_bytes())
            .map_err(|_| BackendError::bad_request(format!("unknown method {}", params.method)))?;
        // A link preview already fetched ahead is answered from the pre-fetch
        // store without asking the homeserver again.
        #[cfg(not(target_family = "wasm"))]
        if method == Method::GET
            && super::prefetch_links::is_preview_url_path(&params.path)
            && let Some(query) = params.query.as_deref()
            && let Some(url) = query
                .iter()
                .find(|(k, _)| k == "url")
                .map(|(_, v)| v.as_str())
            && let Some(ts) = query
                .iter()
                .find(|(k, _)| k == "ts")
                .and_then(|(_, v)| v.parse::<u64>().ok())
            && let Some(cached) = self.prefetched_url_preview(url, ts).await
        {
            return Ok(cached);
        }
        let upgraded = (method == Method::POST)
            .then(|| upgraded_room(&params.path))
            .flatten();
        // Whether the room being upgraded must be encrypted, from what the
        // store keeps of it too, read before the upgrade is asked for.
        let upgraded_protected = match &upgraded {
            Some(old) => self.must_never_get_plaintext(old).await?,
            None => false,
        };
        let read_room = (method == Method::GET)
            .then(|| room_read(&params.path))
            .flatten();
        let body = match &params.body {
            Some(body) => Some((
                "application/json",
                serde_json::to_vec(body)
                    .map_err(|e| BackendError::bad_request(format!("body: {e}")))?,
            )),
            None => None,
        };
        let answer = self
            .send_raw(method, &params.path, params.query.as_deref(), body)
            .await?;
        if let Some(old) = &upgraded {
            bind_upgrade_replacement(&self.client, old, upgraded_protected, &answer).await?;
        }
        // What an answer about a room says was redacted is written down for
        // the search index before the page sees it.
        if let Some((room_id, _)) = &read_room
            && let Some(room) = self.client.get_room(room_id)
        {
            let request = match &params.query {
                Some(query) => format!(
                    "{}?{}",
                    params.path,
                    url::form_urlencoded::Serializer::new(String::new())
                        .extend_pairs(query)
                        .finish()
                ),
                None => params.path.clone(),
            };
            self.search_saw_answer(&room, &request, &answer).await;
        }
        // A room's encryption event read here, in any answer about the
        // room, counts as one sync brought.
        if let Some((room_id, encryption_state)) = read_room
            && (encryption_state || encryption_event_in(&answer, &room_id))
            && let Err(error) = self.client.require_room_encryption(&room_id).await
        {
            tracing::warn!(room = %room_id, %error, "could not store that the room must be encrypted");
        }
        Ok(answer)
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
        let token = self.raw_token()?;
        let sent = self
            .send_raw_with(&token, method.clone(), path, query, body.clone())
            .await;
        match sent {
            Err(error) if token_replaced(&self.client, &token, &error).await => {
                let token = self.raw_token()?;
                self.send_raw_with(&token, method, path, query, body).await
            }
            sent => sent,
        }
    }

    fn raw_token(&self) -> Result<String> {
        self.client
            .access_token()
            .ok_or_else(|| BackendError::internal("no access token"))
    }

    async fn send_raw_with(
        &self,
        token: &str,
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

        let sends_body = body.is_some() || matches!(method, Method::POST | Method::PUT);
        let http = self.client.http_client();
        // A body goes over the client whose redirects never send it to
        // another origin.
        let client = if sends_body {
            http.raw_for_bodies()
        } else {
            http.raw()
        };
        let homeserver = url.clone();
        let verb = method.as_str().to_owned();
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

        // The homeserver's rate limit gate, shared with every request of the
        // SDK's.
        let sent = http.admitted(&verb, &homeserver).await;
        let response = crate::util::send_logged(request)
            .await
            .map_err(|e| crate::error::from_reqwest(&e))?;
        let status = response.status();
        let retry_after = response
            .headers()
            .get("retry-after")
            .map(|value| value.as_bytes().to_vec());
        let bytes = crate::util::read_capped(response.bytes_stream(), LARGEST_ANSWER).await?;
        http.answered(
            &homeserver,
            sent,
            status.as_u16(),
            retry_after.as_deref(),
            &bytes,
        );
        let body: Value = if bytes.is_empty() {
            Value::Null
        } else {
            crate::util::from_json_slice(&bytes).unwrap_or(Value::Null)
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

/// Whether the room must never get plaintext, from what the store keeps of
/// it and of the rooms it replaces.
async fn must_never_get_plaintext(
    client: &matrix_sdk::Client,
    room_id: &matrix_sdk::ruma::RoomId,
) -> Result<bool> {
    match client.get_room(room_id) {
        Some(room) => room.must_never_get_plaintext().await,
        None => client.room_requires_encryption(room_id).await,
    }
    .context("reading whether the room must be encrypted")
}

/// After an upgrade of `old` was answered: the replacement of a room that
/// must be encrypted must be encrypted too, from the moment its ID is known,
/// and the upgrade is reported only once the store keeps that (memory holds
/// it either way). Asked again after the answer, so that encryption turned on
/// in the old room while the upgrade was on its way counts too.
async fn bind_upgrade_replacement(
    client: &matrix_sdk::Client,
    old: &matrix_sdk::ruma::RoomId,
    protected_before: bool,
    answer: &Json,
) -> Result<()> {
    let Some(new) = answer
        .get("replacement_room")
        .and_then(Json::as_str)
        .and_then(|id| matrix_sdk::ruma::RoomId::parse(id).ok())
    else {
        return Ok(());
    };
    if !protected_before && !must_never_get_plaintext(client, old).await? {
        return Ok(());
    }
    client.require_room_encryption(&new).await.map_err(|error| {
        BackendError::new(
            ErrorCode::Storage,
            format!(
                "the room was upgraded, but this device could not record that its replacement \
                 must be encrypted: {error}"
            ),
        )
    })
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

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_answer_is_read_up_to_its_limit() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|received| {
            let size = match received.path.as_str() {
                "/_matrix/client/v3/large" => LARGEST_ANSWER / 2,
                "/_matrix/client/v3/too_large" => LARGEST_ANSWER,
                _ => return None,
            };
            Some((200, serde_json::json!({ "text": "a".repeat(size) })))
        })
        .await;
        let read = async |path: &str| active.send_raw(Method::GET, path, None, None).await;
        let large = read("/_matrix/client/v3/large").await.unwrap();
        assert_eq!(large["text"].as_str().unwrap().len(), LARGEST_ANSWER / 2);
        assert!(read("/_matrix/client/v3/too_large").await.is_err());
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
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
            "/_matrix/client/v3/initialSync",
            "/_matrix/client/r0/initialSync/",
            "/_matrix/client/api/v1/initialSync",
            "/_matrix/client/v3/rooms/!room:hs.example.org/initialSync",
            "/_matrix/client/r0/rooms/%21room%3Ahs.example.org/initial%53ync",
            "/_matrix/client/api/v1/rooms/!room:hs.example.org/initialSync",
            "/_matrix/client/v3/events",
            "/_matrix/client/r0/events",
            "/_matrix/client/api/v1/events",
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
            "/_matrix/client/v3/rooms/!room:hs.example.org/state/initialSync",
            "/_matrix/client/v3/rooms/!room:hs.example.org/state/org.example/initialSync",
            "/_matrix/client/v3/rooms/!room:hs.example.org/event/events",
            "/_matrix/client/v3/user/@me:hs.example.org/account_data/events",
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
            "/_matrix/client/v3/initialSync",
            "/_matrix/client/v3/rooms/!r:example.org/initialSync",
            "/_matrix/client/v3/events",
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

/// The prefix of a transaction ID that lets a live test's setup send go
/// through `raw.request`, in a build with the crate's test-only `test-hooks`
/// feature only (`scripts/check-test-hooks.mjs` fails if a shipped host has
/// it).
const TEST_SETUP_PREFIX: &str = "test-raw-";

/// Whether a raw send to `path` (`.../send/{type}/{txn}`) is a live test's
/// setup send that may go through: only with `test_hooks` (the feature) on.
fn test_setup_send(path: &str, test_hooks: bool) -> bool {
    test_hooks
        && path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .is_some_and(|txn| txn.starts_with(TEST_SETUP_PREFIX))
}

/// Whether `path` sends a message-like event to a room
/// (`/rooms/{roomId}/send/{eventType}/{txnId}`, in any version).
fn sends_message(path: &str) -> bool {
    let mut parts = path.split('/').filter(|part| !part.is_empty());
    while let Some(part) = parts.next() {
        if part == "rooms" {
            return parts.next().is_some() && parts.next() == Some("send");
        }
    }
    false
}

/// The room whose `m.room.encryption` state event with the empty state key
/// `path` writes, if it does.
fn writes_room_encryption(path: &str) -> Option<matrix_sdk::ruma::OwnedRoomId> {
    let rest = path.split("/rooms/").nth(1)?;
    let mut parts = rest.split('/');
    let room_id = matrix_sdk::ruma::RoomId::parse(percent_decoded(parts.next()?)?).ok()?;
    (parts.next() == Some("state")
        && parts.next().and_then(percent_decoded).as_deref() == Some("m.room.encryption")
        && parts.next().unwrap_or("").is_empty()
        && parts.next().is_none())
    .then_some(room_id)
}

/// The room a `GET` of `path` reads about (`/rooms/{roomId}/…`), and whether
/// it reads the room's encryption state event itself
/// (`/rooms/{roomId}/state/m.room.encryption/`).
fn room_read(path: &str) -> Option<(matrix_sdk::ruma::OwnedRoomId, bool)> {
    let rest = path.split("/rooms/").nth(1)?;
    let mut parts = rest.split('/');
    let room_id = matrix_sdk::ruma::RoomId::parse(percent_decoded(parts.next()?)?).ok()?;
    let encryption_state = parts.next() == Some("state")
        && parts.next().and_then(percent_decoded).as_deref() == Some("m.room.encryption")
        && parts.next().unwrap_or("").is_empty()
        && parts.next().is_none();
    Some((room_id, encryption_state))
}

/// Whether `answer` holds the room's `m.room.encryption` state event with the
/// empty state key: as the answer itself (a single event), or in its lists
/// (`state`, `chunk`, `events_before`, `events_after`, `event`, or the answer
/// as a list).
fn encryption_event_in(answer: &Json, room_id: &matrix_sdk::ruma::RoomId) -> bool {
    let is_encryption = |event: &Json| {
        event.get("type").and_then(Json::as_str) == Some("m.room.encryption")
            && event.get("state_key").and_then(Json::as_str) == Some("")
            && event
                .get("room_id")
                .and_then(Json::as_str)
                .is_none_or(|id| id == room_id.as_str())
    };
    let in_list = |list: Option<&Json>| {
        list.and_then(Json::as_array)
            .is_some_and(|events| events.iter().any(is_encryption))
    };
    is_encryption(answer)
        || in_list(Some(answer))
        || ["state", "chunk", "events_before", "events_after"]
            .iter()
            .any(|key| in_list(answer.get(*key)))
        || answer.get("event").is_some_and(is_encryption)
}

/// `path` as the homeserver will see it: parsed as a URL's path, which takes
/// out `.` and `..` segments, so that a route is classified as it is sent.
fn canonical_path(path: &str) -> String {
    let mut url = url::Url::parse("https://homeserver.invalid/").expect("a valid URL");
    url.set_path(path);
    url.path().to_owned()
}

/// The room that `path` upgrades (`/rooms/{roomId}/upgrade`), if it does.
fn upgraded_room(path: &str) -> Option<matrix_sdk::ruma::OwnedRoomId> {
    let rest = path.strip_suffix("/upgrade")?;
    let encoded = rest.rsplit('/').next()?;
    let (before, _) = rest.rsplit_once('/')?;
    if !before.ends_with("/rooms") {
        return None;
    }
    matrix_sdk::ruma::RoomId::parse(percent_decoded(encoded)?).ok()
}

/// `text` with its `%XX` escapes decoded.
fn percent_decoded(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

#[cfg(test)]
mod path_tests {
    use super::{
        canonical_path, encryption_event_in, room_read, sends_message, upgraded_room,
        writes_room_encryption,
    };

    #[test]
    fn a_test_setup_send_goes_through_only_with_the_test_feature() {
        let prefixed = "/_matrix/client/v3/rooms/!a:b.c/send/m.room.message/test-raw-1";
        // A shipped build (the feature off) refuses it like any raw send.
        assert!(!super::test_setup_send(prefixed, false));
        assert!(super::test_setup_send(prefixed, true));
        assert!(!super::test_setup_send(
            "/_matrix/client/v3/rooms/!a:b.c/send/m.room.message/t1",
            true
        ));
    }

    #[test]
    fn message_sends_and_upgrades_are_told_from_their_paths() {
        assert!(sends_message(
            "/_matrix/client/v3/rooms/!a:b.c/send/m.room.message/t1"
        ));
        assert!(sends_message(
            "/_matrix/client/r0/rooms/%21a%3Ab.c/send/m.reaction/t"
        ));
        assert!(!sends_message(
            "/_matrix/client/v3/rooms/!a:b.c/state/m.room.name/"
        ));
        assert!(!sends_message("/_matrix/client/v3/sendToDevice/m.x/t"));
        assert_eq!(
            upgraded_room("/_matrix/client/v3/rooms/%21old%3Ab.c/upgrade")
                .unwrap()
                .as_str(),
            "!old:b.c"
        );
        assert!(upgraded_room("/_matrix/client/v3/rooms/%21old%3Ab.c/state").is_none());
        assert_eq!(
            writes_room_encryption("/_matrix/client/v3/rooms/%21a%3Ab.c/state/m.room.encryption/")
                .map(|room| room.to_string()),
            Some("!a:b.c".to_owned())
        );
        assert!(
            writes_room_encryption("/_matrix/client/v3/rooms/!a:b.c/state/m.room.encryption")
                .is_some()
        );
        assert!(
            writes_room_encryption("/_matrix/client/v3/rooms/!a:b.c/state/m.room.encryption/x")
                .is_none()
        );
        assert!(
            writes_room_encryption("/_matrix/client/v3/rooms/!a:b.c/state/m.room.name/").is_none()
        );
        assert_eq!(
            room_read("/_matrix/client/v3/rooms/%21a%3Ab.c/state").map(|(r, e)| (r.to_string(), e)),
            Some(("!a:b.c".to_owned(), false))
        );
        assert_eq!(
            room_read("/_matrix/client/v3/rooms/!a:b.c/state/m.room.encryption/")
                .map(|(r, e)| (r.to_string(), e)),
            Some(("!a:b.c".to_owned(), true))
        );
        // A route spelled with `.` segments is classified as the homeserver
        // sees it.
        let spelled =
            canonical_path("/_matrix/client/v3/rooms/!a:b.c/./state/./m.room.encryption/");
        assert_eq!(
            spelled,
            "/_matrix/client/v3/rooms/!a:b.c/state/m.room.encryption/"
        );
        assert!(writes_room_encryption(&spelled).is_some());
        assert!(sends_message(&canonical_path(
            "/_matrix/client/v3/rooms/!a:b.c/x/../send/m.room.message/t"
        )));
    }

    #[test]
    fn an_encryption_event_is_found_in_any_answer_about_its_room() {
        use matrix_sdk::ruma::room_id;
        use serde_json::json;
        let room = room_id!("!a:b.c");
        let event = json!({ "type": "m.room.encryption", "state_key": "", "content": {} });
        assert!(encryption_event_in(&event, room));
        assert!(encryption_event_in(&json!([event]), room));
        assert!(encryption_event_in(
            &json!({ "state": [event], "events_before": [] }),
            room
        ));
        assert!(encryption_event_in(&json!({ "event": event }), room));
        assert!(encryption_event_in(&json!({ "chunk": [event] }), room));
        let other = json!({ "type": "m.room.encryption", "state_key": "", "room_id": "!o:b.c" });
        assert!(!encryption_event_in(&json!({ "state": [other] }), room));
        let keyed = json!({ "type": "m.room.encryption", "state_key": "x" });
        assert!(!encryption_event_in(&json!([keyed]), room));
    }
}

#[cfg(test)]
mod upgrade_tests {
    use matrix_sdk::{
        ruma::{device_id, room_id, user_id},
        test_utils::mocks::MatrixMockServer,
    };
    use serde_json::json;

    use super::bind_upgrade_replacement;

    #[tokio::test]
    async fn an_enable_made_while_the_upgrade_was_asked_for_binds_the_replacement() {
        let server = MatrixMockServer::new().await;
        let client = server
            .client_builder()
            .logged_in_with_token(
                "1234".to_owned(),
                user_id!("@alice:example.org").to_owned(),
                device_id!("THISDEVICE").to_owned(),
            )
            .build()
            .await;
        let old = room_id!("!old:example.org");
        crate::account::fake::sync_joined_room(&server, &client, old).await;

        // A plain room upgraded while it stays plain: its replacement is free.
        let first = room_id!("!first:example.org");
        bind_upgrade_replacement(&client, old, false, &json!({ "replacement_room": first }))
            .await
            .unwrap();
        assert!(!client.room_requires_encryption(first).await.unwrap());

        // Encryption turned on in the old room while the upgrade was on its
        // way: the upgrade started plain, but its replacement must be
        // encrypted all the same.
        client.require_room_encryption(old).await.unwrap();
        let second = room_id!("!second:example.org");
        bind_upgrade_replacement(&client, old, false, &json!({ "replacement_room": second }))
            .await
            .unwrap();
        assert!(client.room_requires_encryption(second).await.unwrap());
    }
}
