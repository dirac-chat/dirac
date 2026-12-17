//! Signing in a new device with a QR code that passes between it and a
//! device that is signed in: either shows the code, and the other scans it.
//! The new device ends up signed in and verified, with the account's
//! encryption keys.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

use crate::verification::QrCode;

/// How far a sign-in with a QR code has come, on either device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum QrLoginPhase {
    /// The code is being made, or the other device reached.
    Starting,
    /// `code` is there to be scanned with the other device. It is replaced
    /// by a new one before it runs out.
    ShowCode,
    /// The other device scanned the code and shows two digits: the user
    /// enters them here.
    EnterCheckCode,
    /// This device scanned the code: the user enters `checkCode` on the
    /// other one.
    ShowCheckCode,
    /// The user approves the new device with the homeserver, on the one that
    /// is signed in: there `approvalUrl` is the page to do it on. On the new
    /// device `userCode` is what that page may ask for.
    Approve,
    /// The keys pass from one device to the other.
    Finishing,
    Done,
    /// It ended without a sign-in, as `failure` says.
    Failed,
}

/// Why a sign-in with a QR code failed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum QrLoginFailure {
    /// Canceled on this device.
    Cancelled,
    /// Nobody scanned the code or approved the sign-in in time.
    Expired,
    /// The other device ended it, or was not heard of any more.
    Stopped,
    /// The user declined the sign-in on the homeserver's page.
    Declined,
    /// The digits entered are not the ones the other device shows.
    WrongCheckCode,
    /// What was scanned is not a code of a sign-in.
    NotACode,
    /// Both devices want to be signed in, or both are.
    SameSide,
    /// The homeserver does not offer this, or the account has another one.
    Unsupported,
    /// This device, which is signed in, does not hold the account's keys.
    KeysMissing,
    /// The homeserver could not be reached.
    Network,
    /// Anything else: `message` says what.
    Other,
}

/// A sign-in with a QR code, as one of its two devices sees it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct QrLogin {
    /// The attempt it is, as the command that started it named it.
    pub attempt: String,
    pub phase: QrLoginPhase,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub code: Option<QrCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub check_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub user_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub approval_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub failure: Option<QrLoginFailure>,
    /// The failure in words, in English.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub message: Option<String>,
}

/// What a sign-in with a QR code can do at a homeserver that offers it: this
/// device can always scan the code of the other.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct QrLoginSupport {
    /// Whether this device can show a code too. Some homeservers let only a
    /// device that is signed in do so.
    pub show: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LoginQrParams {
    /// Names the attempt: a random string.
    pub attempt: String,
    /// The server to log in to, as it was given to `auth.discover`, to show
    /// a code. A scanned code names its own.
    pub server: String,
    /// The code the other device shows, as the camera read it, byte by byte;
    /// none to show one here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub scanned: Option<Vec<u8>>,
    /// The device's display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_name: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct LinkDeviceParams {
    /// Names the attempt: a random string.
    pub attempt: String,
    /// The code the new device shows, as the camera read it, byte by byte;
    /// none to show one here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub scanned: Option<Vec<u8>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct QrCheckCodeParams {
    pub attempt: String,
    /// The two digits the other device shows.
    pub code: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct QrCancelParams {
    pub attempt: String,
}
