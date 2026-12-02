//! The events of encrypted rooms as this device can read them, for whoever
//! keeps an index of them: the homeserver cannot search what it cannot read.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::Json;

/// What a sync brought for one encrypted room. The `roomEvents` stream
/// carries one of these at a time; a consumer that must not miss any takes
/// each snapshot as it comes.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoomEvents {
    pub room_id: String,
    /// The events, oldest first, each as the full decrypted event. One this
    /// device cannot decrypt (yet) is left out, and so is one sent before
    /// this device existed: that is the room's history.
    pub events: Vec<Json>,
    /// The sync skipped events before these: what came before the first of
    /// them is not what was last delivered.
    pub limited: bool,
    /// These were delivered earlier without being readable, and are now:
    /// their place in the room is where they were then, not at its end.
    pub late: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HistoryParams {
    pub room_id: String,
    /// Where to go on from: the `end` of the page before. Without it the
    /// page starts at the room's newest event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub from: Option<String>,
    /// How many events to ask the homeserver for, 100 at most.
    pub limit: u32,
}

/// A page of a room's history, going back in time.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct History {
    /// The events, newest first, each as the full event: decrypted where
    /// this device has the key, and as it was sent (`m.room.encrypted`)
    /// where it has not.
    pub events: Vec<Json>,
    /// Where the next page goes on from; absent at the start of the room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub end: Option<String>,
}
