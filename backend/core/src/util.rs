//! Small helpers shared across the crate.

use std::{collections::HashMap, pin::Pin};

use dirac_protocol::{BackendError, ErrorCode, KeyedOp};
use futures_util::{Stream, StreamExt};
use matrix_sdk::{
    SendOutsideWasm,
    executor::{AbortOnDrop, spawn},
};

#[cfg(not(target_family = "wasm"))]
pub type BoxStream<T> = Pin<Box<dyn Stream<Item = T> + Send>>;
#[cfg(target_family = "wasm")]
pub type BoxStream<T> = Pin<Box<dyn Stream<Item = T>>>;

pub fn boxed<S>(stream: S) -> BoxStream<S::Item>
where
    S: Stream + SendOutsideWasm + 'static,
{
    Box::pin(stream)
}

/// Runs `work` in a task of its own, which ends with the returned future.
///
/// For work a loop keeps beside what it does itself (a set of fetches, say):
/// a future is only polled while the loop waits for it, and one that was
/// handed a lock (the state store's connection, say) while the loop waits for
/// something else keeps it. A sync that holds what the loop waits for and
/// waits for that lock then never ends, and the whole account stands still.
pub fn in_own_task<T>(
    work: impl Future<Output = T> + SendOutsideWasm + 'static,
) -> impl Future<Output = T> + SendOutsideWasm + 'static
where
    T: SendOutsideWasm + 'static,
{
    let task = AbortOnDrop::new(spawn(work));
    async move {
        match task.await {
            Ok(done) => done,
            // The runtime is shutting down.
            Err(error) if error.is_cancelled() => std::future::pending().await,
            Err(error) => panic!("work in a task of its own panicked: {error}"),
        }
    }
}

/// Parses JSON from UTF-8 bytes through `serde_json::from_str`, avoiding a
/// separate `SliceRead` monomorphization of `serde_json`'s deserializer.
pub(crate) fn from_json_slice<T: serde::de::DeserializeOwned>(
    bytes: &[u8],
) -> Result<T, serde_json::Error> {
    let text = std::str::from_utf8(bytes).map_err(serde::de::Error::custom)?;
    serde_json::from_str(text)
}

/// The most read of an answer that says one small thing: what a homeserver
/// offers, what it is, one user's presence.
pub(crate) const SMALL_ANSWER: usize = 1024 * 1024;

/// The whole of `body`, refused as soon as it is longer than `cap`: no more
/// than that is ever held. A body that stops coming is told in words: the
/// HTTP client's text of it names the address.
pub(crate) async fn read_capped<E: std::fmt::Display>(
    body: impl Stream<Item = Result<impl AsRef<[u8]>, E>>,
    cap: usize,
) -> Result<Vec<u8>, BackendError> {
    let mut body = std::pin::pin!(body);
    let mut read = Vec::new();
    while let Some(part) = body.next().await {
        let part = part.map_err(|e| {
            tracing::info!(error = %e, "a body stopped coming");
            BackendError::new(ErrorCode::Network, crate::error::CONNECTION_LOST)
        })?;
        let part = part.as_ref();
        if read.len() + part.len() > cap {
            return Err(BackendError::bad_request("the answer is too large"));
        }
        read.extend_from_slice(part);
    }
    Ok(read)
}

/// Current wall-clock time in milliseconds since the Unix epoch.
pub(crate) fn now_ms() -> u64 {
    matrix_sdk::ruma::MilliSecondsSinceUnixEpoch::now()
        .get()
        .into()
}

/// The event ID redacted by an `m.room.redaction` event, if `event` is one.
pub(crate) fn redacted_by(event: &serde_json::Value) -> Option<&str> {
    if event["type"] != "m.room.redaction" {
        return None;
    }
    redacts(
        event["redacts"].as_str(),
        event["content"]["redacts"].as_str(),
    )
}

/// The event a redaction removes, from what it names at its top level and in
/// its content: the one place counts up to room version 10, the other from 11
/// on, and homeservers fill in both alike. One that names two different
/// events removes neither here.
pub(crate) fn redacts<'a>(top: Option<&'a str>, content: Option<&'a str>) -> Option<&'a str> {
    match (top, content) {
        (Some(top), Some(content)) => (top == content).then_some(content),
        (named, None) | (None, named) => named,
    }
}

/// The JSON of a raw event or content.
pub fn raw_value<T>(raw: &matrix_sdk::ruma::serde::Raw<T>) -> Option<serde_json::Value> {
    serde_json::from_str(raw.json().get()).ok()
}

pub fn clamp_u32(value: impl TryInto<u32>) -> u32 {
    value.try_into().unwrap_or(u32::MAX)
}

/// Whether `id` is one `random_id` could have made.
pub fn is_random_id(id: &str) -> bool {
    (1..=16).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// A random identifier that is safe in file names and database names.
pub fn random_id() -> String {
    matrix_sdk::ruma::TransactionId::new()
        .as_str()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(16)
        .collect::<String>()
        .to_ascii_lowercase()
}

/// Turns successive full states of a keyed collection into the operations
/// that lead from one to the next.
pub struct KeyedDiffer<T> {
    sent: HashMap<String, T>,
}

impl<T: PartialEq + Clone> KeyedDiffer<T> {
    pub fn new() -> Self {
        Self {
            sent: HashMap::new(),
        }
    }

    /// Records the state sent as a snapshot.
    pub fn reset(&mut self, state: impl IntoIterator<Item = (String, T)>) {
        self.sent = state.into_iter().collect();
    }

    pub fn update(&mut self, state: impl IntoIterator<Item = (String, T)>) -> Vec<KeyedOp<T>> {
        let state: HashMap<String, T> = state.into_iter().collect();
        let mut ops = Vec::new();
        for key in self.sent.keys() {
            if !state.contains_key(key) {
                ops.push(KeyedOp::Remove { key: key.clone() });
            }
        }
        for (key, value) in &state {
            if self.sent.get(key) != Some(value) {
                ops.push(KeyedOp::Upsert {
                    value: value.clone(),
                });
            }
        }
        self.sent = state;
        ops
    }
}

impl<T: PartialEq + Clone> Default for KeyedDiffer<T> {
    fn default() -> Self {
        Self::new()
    }
}

/// The event cache of a room, and the handles that keep the event cache's
/// tasks running while it is in use. `None` if the client runs without an
/// event cache, which the backend never asks for, or if the cache cannot be
/// opened.
pub async fn room_event_cache(
    room: &matrix_sdk::Room,
) -> Option<(
    matrix_sdk::event_cache::RoomEventCache,
    std::sync::Arc<matrix_sdk::event_cache::EventCacheDropHandles>,
)> {
    room.client().event_cache()?.room(room.room_id()).await.ok()
}

/// Sends a request that does not go through the SDK, see [`execute_logged`].
pub(crate) async fn send_logged(
    request: matrix_sdk::reqwest::RequestBuilder,
) -> matrix_sdk::reqwest::Result<matrix_sdk::reqwest::Response> {
    let (client, request) = request.build_split();
    execute_logged(&client, request?).await
}

/// Sends a request to the homeserver that does not go through the SDK, with
/// a line in the log as the SDK writes one for each of its own.
pub(crate) async fn execute_logged(
    client: &matrix_sdk::reqwest::Client,
    request: matrix_sdk::reqwest::Request,
) -> matrix_sdk::reqwest::Result<matrix_sdk::reqwest::Response> {
    let method = request.method().clone();
    let path = request.url().path().to_owned();
    let sent = matrix_sdk::ruma::time::Instant::now();
    let answer = client.execute(request).await;
    tracing::debug!(
        %method,
        path,
        status = answer.as_ref().ok().map(|answer| answer.status().as_u16()),
        request_duration = ?sent.elapsed(),
        "request outside the SDK"
    );
    answer
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_redaction_removes_the_one_event_it_names() {
        let redaction = |top: Option<&str>, content: Option<&str>| {
            let event = serde_json::json!({
                "type": "m.room.redaction", "redacts": top, "content": { "redacts": content },
            });
            redacted_by(&event).map(str::to_owned)
        };
        let named = Some("$a".to_owned());
        assert_eq!(redaction(Some("$a"), None), named);
        assert_eq!(redaction(None, Some("$a")), named);
        assert_eq!(redaction(Some("$a"), Some("$a")), named);
        assert_eq!(redaction(Some("$a"), Some("$b")), None);
        assert_eq!(redaction(None, None), None);
    }

    #[test]
    fn differ_reports_only_what_changed() {
        let mut differ = KeyedDiffer::new();
        differ.reset([("a".to_owned(), 1), ("b".to_owned(), 2)]);
        let mut ops = differ.update([
            ("a".to_owned(), 1),
            ("b".to_owned(), 3),
            ("c".to_owned(), 4),
        ]);
        ops.sort_by_key(|op| match op {
            KeyedOp::Upsert { value } => *value,
            KeyedOp::Remove { .. } => 0,
        });
        assert_eq!(
            ops,
            vec![KeyedOp::Upsert { value: 3 }, KeyedOp::Upsert { value: 4 }]
        );
        assert_eq!(differ.update([("b".to_owned(), 3)]).len(), 2);
    }

    #[test]
    fn random_ids_are_plain_and_distinct() {
        let a = random_id();
        assert!(a.len() >= 8 && a.chars().all(|c| c.is_ascii_alphanumeric()));
        assert_ne!(a, random_id());
        assert!(is_random_id(&a));
        assert!(!is_random_id(""));
        assert!(!is_random_id("../x"));
        assert!(!is_random_id("ABC"));
        assert!(!is_random_id("abcdefghijklmnopq"));
    }

    /// A loop that keeps a fetch beside it waits for what a sync holds, while
    /// the sync waits for the lock the fetch is next in line for.
    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn work_in_its_own_task_goes_on_while_its_loop_waits() {
        use std::{sync::Arc, time::Duration};

        use futures_util::{StreamExt, stream::FuturesUnordered};
        use tokio::sync::Mutex;

        let connection = Arc::new(Mutex::new(()));
        let cache = Arc::new(Mutex::new(()));
        let first = connection.clone().lock_owned().await;

        let mut fetches = FuturesUnordered::new();
        let wanted = connection.clone();
        fetches.push(in_own_task(async move {
            let _connection = wanted.lock().await;
        }));
        // The loop looked at its fetch once, which now waits in line.
        tokio::time::timeout(Duration::from_millis(50), fetches.next())
            .await
            .expect_err("the connection is taken");

        let (held, (both, connection)) = (cache.clone(), (cache.clone(), connection.clone()));
        let holding = held.lock_owned().await;
        let sync = tokio::spawn(async move {
            let _cache = holding;
            let _connection = connection.lock().await;
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(first);

        let cache = tokio::time::timeout(Duration::from_secs(5), both.lock())
            .await
            .expect("the sync let go of the cache");
        drop(cache);
        sync.await.unwrap();
        fetches.next().await.unwrap();
    }

    #[cfg(not(target_family = "wasm"))]
    #[tokio::test]
    async fn work_in_its_own_task_ends_with_what_waits_for_it() {
        let (alive, mut ended) = tokio::sync::mpsc::channel::<()>(1);
        let work = in_own_task(async move {
            let _alive = alive;
            std::future::pending::<()>().await
        });
        tokio::task::yield_now().await;
        drop(work);
        tokio::time::timeout(std::time::Duration::from_secs(5), ended.recv())
            .await
            .expect("the task ended");
    }
}
