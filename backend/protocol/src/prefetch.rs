//! The media pre-fetch, on hosts with `mediaPrefetch` (the desktop app and
//! the server): the pictures other people post are fetched as they arrive,
//! so that opening one does not wait. The settings are the host's, for all
//! its accounts; a room's own choice is the account's.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

const GB: u64 = 1024 * 1024 * 1024;
const MB: u64 = 1024 * 1024;

/// The period the network limit counts in, by the calendar of the machine
/// the backend runs on.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum PrefetchPeriod {
    Hour,
    Day,
    Week,
    #[default]
    Month,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase", default)]
pub struct PrefetchSettings {
    /// Off unless the user switches it on.
    pub enabled: bool,
    /// Bytes kept of pictures, their thumbnails included.
    pub picture_storage: u64,
    /// The largest picture fetched; none for any.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub picture_limit: Option<u64>,
    /// Whether videos are fetched too (their posters always are).
    pub videos: bool,
    /// The largest video fetched.
    pub video_limit: u64,
    /// Bytes kept of videos, apart from pictures.
    pub video_storage: u64,
    /// The most received in a period; none for no limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub network_limit: Option<u64>,
    pub network_period: PrefetchPeriod,
    /// Whether public rooms with many members are fetched from too.
    pub large_public_rooms: bool,
}

impl Default for PrefetchSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            picture_storage: 2 * GB,
            picture_limit: None,
            videos: false,
            video_limit: 50 * MB,
            video_storage: 2 * GB,
            network_limit: None,
            network_period: PrefetchPeriod::Month,
            large_public_rooms: false,
        }
    }
}

/// What one of the cache's pools holds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PrefetchPool {
    pub bytes: u64,
    /// How much it may hold.
    pub budget: u64,
    pub items: u64,
}

/// Why nothing is fetched now, when the feature is on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum PrefetchPause {
    /// The network limit is used up until `until` (milliseconds since the
    /// epoch).
    LimitReached { until: u64 },
    /// The connection is metered.
    Metered,
    /// The device runs on its battery.
    Battery,
}

/// `prefetch.state`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PrefetchState {
    pub settings: PrefetchSettings,
    /// Received in the current period of `settings.networkPeriod`.
    pub used: u64,
    /// Fetched thumbnails.
    pub thumbnails: PrefetchPool,
    /// Thumbnails made here.
    pub generated: PrefetchPool,
    /// Pictures and stickers.
    pub pictures: PrefetchPool,
    pub videos: PrefetchPool,
    /// Whether thumbnails of encrypted pictures sent without one are made
    /// here.
    #[serde(default)]
    pub makes_thumbnails: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub paused: Option<PrefetchPause>,
}

/// A room's own choice.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum RoomPrefetch {
    /// As the settings say: every joined room but muted and low-priority
    /// ones, and large public ones unless chosen.
    #[default]
    Default,
    /// Whatever its size or priority (never what is muted, an invitation,
    /// the user's own media or an ignored user's).
    Always,
    Never,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetRoomPrefetchParams {
    pub room_id: String,
    pub choice: RoomPrefetch,
}

/// What links an account's pre-fetch may ask the homeserver about, from the
/// user's link-preview and media auto-load settings. Everything stays off
/// until the UI tells the backend otherwise.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase", default)]
pub struct PrefetchLinkPreviews {
    /// Unencrypted rooms: true only when link previews and media auto-load are
    /// both on.
    pub plain: bool,
    /// Encrypted rooms: true only when the account explicitly switched
    /// encrypted link previews on and media auto-load is on.
    pub encrypted: bool,
    /// Rooms where per-room media auto-load is off: never ask about links or
    /// fetch their pictures before the user clicks.
    pub excluded_rooms: Vec<String>,
    /// Senders whose media is hidden by the per-user filter: never ask about
    /// their links or fetch their pictures before the user clicks.
    pub excluded_senders: Vec<String>,
}
