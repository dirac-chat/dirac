//! Push: this device's push token, the pusher each account keeps on its
//! homeserver with it, and what a push changed.

use std::fmt;

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::BackendError;

/// The service that delivers pushes to this device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum PushPlatform {
    /// Firebase Cloud Messaging, through Dirac's push gateway.
    Fcm,
    /// Apple's push service, through Dirac's push gateway.
    Apns,
}

/// This device's push token, for `push.setToken`. It is the same for every
/// account on the device: each account keeps a pusher of its own with it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct SetPushTokenParams {
    pub platform: PushPlatform,
    /// The application ID the pushers name (the pusher's `app_id`): the
    /// app's own ID, which differs between the app and its test builds.
    pub app_id: String,
    /// The token the platform gave this install (the pusher's `pushkey`);
    /// `null` when there is none, or none any more: every account's pusher
    /// is deleted.
    pub token: Option<String>,
    /// The gateway's notify URL, for a test build that pushes through a
    /// gateway of its own; Dirac's gateway when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub gateway: Option<String>,
    /// Apple's push service: the token is of its sandbox, which an app
    /// signed for development has, and not of the one for everyone.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub sandbox: bool,
    /// Apple's push service, which shows a push before the app hears of it:
    /// notifications make no sound on this device.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub silent: bool,
    /// The accounts (their Matrix IDs) that have no pusher, as they stay
    /// quiet on this device. On Android they keep theirs: the app itself
    /// decides there what shows.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub quiet: Vec<String>,
}

impl fmt::Debug for SetPushTokenParams {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SetPushTokenParams")
            .field("platform", &self.platform)
            .field("app_id", &self.app_id)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("gateway", &self.gateway)
            .field("sandbox", &self.sandbox)
            .field("silent", &self.silent)
            .field("quiet", &self.quiet.len())
            .finish()
    }
}

/// Where the account's pusher stands, for Settings.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum PusherState {
    /// This device has no push token: nothing pushes to it.
    NoToken,
    /// The pusher is being set or deleted on the homeserver.
    Setting,
    /// The homeserver took the pusher: it pushes this account's
    /// notifications to this device.
    Set,
    /// The homeserver did not take the pusher (it refused it, or could not
    /// be reached): `error` says why. It is set again at the next start,
    /// and whenever the token changes.
    Failed,
}

/// The account's push on this device: the `push` stream.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct PushState {
    pub pusher: PusherState,
    /// Why the pusher is not set, when it `failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub error: Option<BackendError>,
    /// When the pusher was last set or failed, in milliseconds since the
    /// epoch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub changed_at: Option<u64>,
    /// When a push for the account last reached this device, in
    /// milliseconds since the epoch, in this run of the app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub last_push_at: Option<u64>,
}

/// Notifications of the account to take down: read elsewhere, as a push
/// said, or told without what the event says and found, once it could be
/// read, not to notify. The `readElsewhere` stream. Every new value is
/// news; the value a subscription starts with is `null`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ReadElsewhere {
    /// The room read; absent when the account had nothing unread anywhere,
    /// so that every notification of the account goes but those of
    /// `unreadRooms`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
    /// The one event whose notification goes, with its `roomId`: one told
    /// without its content (`m.room.encrypted`) that, read now, does not
    /// notify.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub event_id: Option<String>,
    /// With neither `roomId` nor `eventId`: the rooms whose notifications
    /// stay, as something they tell of is still unread. A count of zero
    /// can come after a message that arrived since was told.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub unread_rooms: Vec<String>,
    /// Without an `eventId`: the highest `Notification::seq` sent when this
    /// was decided. A notification numbered higher was told since and is not
    /// part of it, whichever of the two streams comes first: its room's
    /// notification stays.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub through: Option<u64>,
    /// Counts up with every value, so that two alike are still two.
    pub seq: u64,
}
