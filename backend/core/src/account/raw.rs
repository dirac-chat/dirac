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

    /// `raw.request` as the UI asks for it: never a message, a room's
    /// encryption or a room created encrypted, which have commands of their
    /// own that record what this device asked for before it is asked.
    pub(crate) async fn raw_command(&self, mut params: RawRequestParams) -> Result<Json> {
        // Classified and sent as the one route the homeserver will see.
        params.path = canonical_path(&params.path);
        let method = Method::from_bytes(params.method.to_ascii_uppercase().as_bytes())
            .map_err(|_| BackendError::bad_request(format!("unknown method {}", params.method)))?;
        // A message goes through the commands that decide whether it may go
        // in plaintext, never around them.
        if method == Method::PUT && sends_message(&params.path) {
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
        server.sync_joined_room(&client, old).await;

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
