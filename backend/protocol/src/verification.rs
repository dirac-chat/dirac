//! Verifying this device with another device of the account, or the account
//! with another user, by comparing what both sides show.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

/// How far a verification has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum VerificationPhase {
    /// Asked for, and not answered yet.
    Requested,
    /// Both devices are in; what to compare is being worked out.
    Ready,
    /// There is something to compare.
    Compare,
    /// This device said that it matches; the other has not yet. With
    /// another user, also while the backend reads back that the account
    /// signed their identity.
    Confirmed,
    /// Went through: with another user, the account vouches for them.
    Done,
    /// With another user: the account does not vouch for them. `deviceOnly`
    /// says why, and `deviceVerified` whether their device was verified all
    /// the same: a QR code verifies their identity alone, so then nothing
    /// was.
    DeviceOnly,
    Cancelled,
}

/// What another device of the account did with a request this device
/// showed, which ended it here.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum EndedElsewhere {
    /// It took the request up.
    Answered,
    /// It turned the request down or gave it up.
    Canceled,
    /// It went through the verification.
    Verified,
}

/// Why a verification with another user verified only their device.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum DeviceOnly {
    /// This device does not hold the account's key for vouching for other
    /// users: it has to be verified itself first, with another device of the
    /// account or the Recovery Key.
    NoUserSigningKey,
    /// The account's signature on their identity could not be found
    /// afterwards: their identity may have changed during the verification.
    NotSigned,
}

/// One of the seven emoji both devices show.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct VerificationEmoji {
    pub symbol: String,
    /// What the emoji shows, in English: "Dog".
    pub description: String,
}

/// A QR code, module by module. It holds the verification's shared secret:
/// its `Debug` is in `redact.rs`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct QrCode {
    /// The number of modules on each side.
    pub width: u32,
    /// The modules row by row, from the top left: `1` for a dark one and `0`
    /// for a light one. The code needs a light margin around it.
    pub modules: String,
}

/// Whose QR code was scanned, in a verification by QR code.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum QrScanned {
    /// The other side scanned the code this device shows.
    Ours,
    /// This device scanned the code the other side shows.
    Theirs,
}

/// A verification between this device and another device of the account,
/// or between the account and another user. The `verification` stream
/// carries the one under way, or the last one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    /// Names the verification in commands.
    pub flow_id: String,
    /// Whether the other side asked, and not this one.
    pub incoming: bool,
    /// Who is on the other side: the account itself when another of its
    /// devices is.
    pub other_user_id: String,
    /// The room the verification goes through, when it is not sent from
    /// device to device: a direct chat with the other user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub room_id: Option<String>,
    /// The device on the other side, once it is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub other_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub other_device_name: Option<String>,
    /// The Ed25519 key of the device on the other side, unpadded base64, as
    /// the verification compared it: a device that took its ID since has
    /// other keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub other_device_key: Option<String>,
    pub phase: VerificationPhase,
    /// In the `ready` phase: a code for the other side to scan, when it can.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub qr_code: Option<QrCode>,
    /// In the `ready` phase: whether the other side shows a code that this
    /// device can scan, with `verification.scan`.
    #[serde(default)]
    pub can_scan: bool,
    /// Set when a QR code was scanned, from the `compare` phase on. In the
    /// `compare` phase the other side scanned this device's code, and the
    /// user says whether it shows that it worked; there are no emoji.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub scanned: Option<QrScanned>,
    /// What to compare, from the `compare` phase on: seven emoji when both
    /// devices can show them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub emojis: Option<Vec<VerificationEmoji>>,
    /// The same as three numbers, for a device that cannot show emoji.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub decimals: Option<Vec<u16>>,
    /// Why it was canceled, in English, said from its code; none when the
    /// code adds nothing to the phase.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub cancel_reason: Option<String>,
    /// Whether it was this device that canceled.
    #[serde(default)]
    pub cancelled_here: bool,
    /// Whether it was canceled because the keys compared did not match what
    /// the devices know: someone may stand between the two sides.
    #[serde(default)]
    pub keys_mismatched: bool,
    /// In the `deviceOnly` phase: why the account does not vouch for the
    /// other user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub device_only: Option<DeviceOnly>,
    /// In the `deviceOnly` phase: whether the other user's device was
    /// verified.
    #[serde(default)]
    pub device_verified: bool,
    /// In the `cancelled` phase: another device of the account took up or
    /// ended the request, which this device had not answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub ended_elsewhere: Option<EndedElsewhere>,
    /// In the `cancelled` phase of a request this device sent: the answers
    /// crossed, as when two of the other side's devices answered at once,
    /// and another device may have answered first. Asking again starts over.
    #[serde(default)]
    pub crossed: bool,
    /// For a request this device sent to one device of the account, with
    /// `crypto.requestDeviceVerification`: that device, which asking again
    /// asks again, and no other.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub asked_device: Option<String>,
    /// In the `confirmed` phase of a code this device scanned: why the answer
    /// to it did not reach the other side. Every view of the verification
    /// offers to send it again (`verification.scan` once more).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub answer_failed: Option<String>,
    /// In the `cancelled` phase of a request another device of the account
    /// sent to this one: it ran out before it was answered, also while the
    /// app was not running, and `otherDeviceId` can be asked in turn with
    /// `crypto.requestDeviceVerification`, replacing this one. Shown until
    /// that, or until `verification.cancel`.
    #[serde(default)]
    pub expired: bool,
    /// When a request can no longer be answered, in milliseconds since the
    /// epoch, where its event says when it was sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional, type = "number"))]
    pub expires_at: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct VerificationParams {
    pub flow_id: String,
}

/// Asking the account's other devices to verify this one.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RequestVerificationParams {
    /// Whether the UI can scan a QR code with a camera.
    #[serde(default)]
    pub can_scan: bool,
    /// The verification the UI shows, which the new request replaces: it is
    /// canceled if it is still under way, and no other is. Fails
    /// `not_found`, asking nothing, when another one is under way.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub replaces: Option<String>,
}

/// Asking another user to verify the account with theirs.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RequestUserVerificationParams {
    pub user_id: String,
    /// Whether the UI can scan a QR code with a camera.
    #[serde(default)]
    pub can_scan: bool,
    /// See `RequestVerificationParams::replaces`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub replaces: Option<String>,
}

/// Asking one other device of the account to verify with this one.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RequestDeviceVerificationParams {
    pub device_id: String,
    /// Whether the UI can scan a QR code with a camera.
    #[serde(default)]
    pub can_scan: bool,
    /// See `RequestVerificationParams::replaces`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub replaces: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AcceptVerificationParams {
    pub flow_id: String,
    /// Whether the UI can scan a QR code with a camera.
    #[serde(default)]
    pub can_scan: bool,
}

/// The QR code the other side shows, as the camera read it. It holds the
/// verification's shared secret: its `Debug` is in `redact.rs`.
#[derive(Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct ScanVerificationParams {
    pub flow_id: String,
    /// The code's content, byte by byte.
    pub data: Vec<u8>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CancelVerificationParams {
    pub flow_id: String,
    /// The two devices show different things, or the other side does not
    /// show that it scanned this device's code: somebody may be listening
    /// in.
    #[serde(default)]
    pub mismatch: bool,
}

/// Whether the account vouches for a user's identity.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UserVerification {
    /// Whether the user has set encryption up; one without an identity
    /// cannot be verified.
    pub has_identity: bool,
    /// Whether the account verified the user's identity (for the account
    /// itself: whether this device trusts it).
    pub verified: bool,
}
