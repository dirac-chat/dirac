//! Verifying this device with another device of the account, or the account
//! with another user, by comparing what both sides show.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// How far a verification has come.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum VerificationPhase {
    /// Asked for, and not answered yet.
    Requested,
    /// Both devices are in; what to compare is being worked out.
    Ready,
    /// There is something to compare.
    Compare,
    /// This device said that it matches; the other has not yet.
    Confirmed,
    Done,
    Cancelled,
}

/// One of the seven emoji both devices show.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VerificationEmoji {
    pub symbol: String,
    /// What the emoji shows, in English: "Dog".
    pub description: String,
}

/// A verification between this device and another device of the account,
/// or between the account and another user. The `verification` stream
/// carries the one under way, or the last one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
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
    #[ts(optional)]
    pub room_id: Option<String>,
    /// The device on the other side, once it is known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub other_device_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub other_device_name: Option<String>,
    pub phase: VerificationPhase,
    /// What to compare, from the `compare` phase on: seven emoji when both
    /// devices can show them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub emojis: Option<Vec<VerificationEmoji>>,
    /// The same as three numbers, for a device that cannot show emoji.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub decimals: Option<Vec<u16>>,
    /// Why it was cancelled, in English.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cancel_reason: Option<String>,
    /// Whether it was this device that cancelled.
    #[serde(default)]
    pub cancelled_here: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct VerificationParams {
    pub flow_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CancelVerificationParams {
    pub flow_id: String,
    /// The two devices show different things: somebody may be listening in.
    #[serde(default)]
    pub mismatch: bool,
}

/// Whether the account vouches for a user's identity.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UserVerification {
    /// Whether the user has set encryption up; one without an identity
    /// cannot be verified.
    pub has_identity: bool,
    /// Whether the account verified the user's identity (for the account
    /// itself: whether this device trusts it).
    pub verified: bool,
}
