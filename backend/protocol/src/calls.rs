//! Calls: Element Call runs in the UI as a widget, and the backend's widget
//! driver does the Matrix side of it. The UI relays the widget's messages
//! both ways without reading them, apart from the actions it answers itself
//! (joining, muting, hanging up, closing, staying on screen).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{common::Json, rooms::CallIntent};

/// The parameters of the `call` stream.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CallParams {
    pub room_id: String,
    /// The `widgetId` in the widget's URL: the driver only takes messages
    /// that carry it.
    pub widget_id: String,
    /// The address the widget was loaded from.
    pub url: String,
}

/// What the `call` stream carries. Each snapshot is one delivery, not a
/// state: none may be skipped.
#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum CallUpdate {
    /// The driver runs: the widget's messages go to it with
    /// `call.fromWidget`, naming `callId`.
    #[serde(rename_all = "camelCase")]
    Started { call_id: String },
    /// A message for the widget, JSON as it is to be posted.
    #[serde(rename_all = "camelCase")]
    ToWidget { message: String },
}

/// A widget message can carry an OpenID token or a LiveKit token.
impl std::fmt::Debug for CallUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CallUpdate::Started { call_id } => {
                f.debug_struct("Started").field("call_id", call_id).finish()
            }
            CallUpdate::ToWidget { .. } => f.debug_struct("ToWidget").finish_non_exhaustive(),
        }
    }
}

/// The parameters of `call.fromWidget`.
#[derive(Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FromWidgetParams {
    /// The `callId` the `call` stream started with.
    pub call_id: String,
    /// The widget's message, JSON as the widget posted it.
    pub message: String,
}

impl std::fmt::Debug for FromWidgetParams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FromWidgetParams")
            .field("call_id", &self.call_id)
            .finish_non_exhaustive()
    }
}

/// The RTC transports a call of the account can use: the homeserver's
/// (MSC4143), or those its `.well-known` names when the homeserver has none
/// that works.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RtcTransports {
    /// The transports, as the homeserver or `.well-known` wrote them, with
    /// malformed LiveKit entries left out.
    pub transports: Vec<Json>,
    /// Whether one of them is a LiveKit transport Element Call can use.
    pub livekit: bool,
}

/// A call someone rings the account for: the `incomingCalls` stream carries
/// those that ring now.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct IncomingCall {
    pub room_id: String,
    /// The ring, as `call.decline` names it.
    pub event_id: String,
    /// Who rings.
    pub sender: String,
    /// What the caller means the call for, when they say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub intent: Option<CallIntent>,
    /// When it stops ringing, in milliseconds since the epoch.
    #[ts(type = "number")]
    pub expires_ts: u64,
}

/// The parameters of `call.decline`.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DeclineParams {
    pub room_id: String,
    /// The ring's event ID.
    pub event_id: String,
}

/// The call a request is about, by the `callId` its `call` stream started
/// with.
#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CallRefParams {
    pub call_id: String,
}

/// The devices in a room's call whose call server answers only the token
/// requests of older versions of Element Call (`/sfu/get`, not
/// `/get_token`): the version the app carries gets no media from them.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OldCallServers {
    pub members: Vec<OldCallServer>,
}

/// A device in a call, and the host of its call server.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct OldCallServer {
    pub user_id: String,
    pub device_id: String,
    pub host: String,
}
