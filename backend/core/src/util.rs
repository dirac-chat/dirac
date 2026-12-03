//! Small helpers shared across the crate.

use std::{collections::HashMap, pin::Pin};

use dirac_protocol::KeyedOp;
use futures_util::Stream;
use matrix_sdk::SendOutsideWasm;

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

#[cfg(test)]
mod tests {
    use super::*;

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
}
