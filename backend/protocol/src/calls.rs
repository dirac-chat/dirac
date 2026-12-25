//! Calls: Element Call runs in the UI as a widget, and the backend's widget
//! driver does the Matrix side of it. The UI relays the widget's messages
//! both ways without reading them, apart from the actions it answers itself
//! (joining, muting, hanging up, closing, staying on screen).

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::{common::Json, rooms::CallIntent};

/// The parameters of the `call` stream.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CallParams {
    pub room_id: String,
    /// The `widgetId` in the widget's URL: the driver only takes messages
    /// that carry it.
    pub widget_id: String,
    /// The address the widget was loaded from.
    pub url: String,
    /// The ring this call answers, if it answers one: the call is refused
    /// unless that ring still rings, or an earlier start of the same answer
    /// (`launch`), from the same window, answered it lately and the caller is
    /// still in the call it rang for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub answering: Option<RingRef>,
    /// The user's answer this start belongs to: the page names each press of
    /// Answer anew, and every start it makes for that press (its retries, a
    /// Reconnect) with the same name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub launch: Option<String>,
}

/// What the `call` stream carries. Each snapshot is one delivery, not a
/// state: none may be skipped.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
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
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct IncomingCall {
    pub room_id: String,
    /// Who rings.
    pub sender: String,
    /// Their name in the room, as a notification's `senderName`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_name: Option<String>,
    /// The address of their picture there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub sender_avatar_url: Option<String>,
    /// The caller's device, whose call rings.
    pub caller_device: String,
    /// When that device's membership in the call began, in milliseconds
    /// since the epoch: the device starting the call again makes another.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub generation: u64,
    /// The ring's notification event.
    pub notification: String,
    /// What the caller means the call for, when they say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub intent: Option<CallIntent>,
    /// When it stops ringing, in milliseconds since the epoch.
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub expires_ts: u64,
}

/// A ring, as answering or declining it names it: what `incomingCalls`
/// gave for it.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RingRef {
    pub room_id: String,
    pub caller: String,
    pub caller_device: String,
    #[cfg_attr(feature = "ts", ts(type = "number"))]
    pub generation: u64,
    pub notification: String,
}

/// The parameters of `call.decline`: refused unless the ring still rings.
pub type DeclineParams = RingRef;

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::{ParseError, Request};

    /// The backend never contacts an address a participant advertises: the
    /// command that asked participants' call servers is gone, and the
    /// backend refuses it by name.
    #[test]
    fn no_command_asks_a_participants_call_server() {
        let asked = Request::parse("call.oldServers", json!({ "callId": "call-1" }));
        assert!(matches!(asked, Err(ParseError::Unknown(name)) if name == "call.oldServers"));
    }
}
