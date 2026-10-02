//! Verifying this device with another device of the account, by comparing
//! what both show.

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

/// A verification between this device and another device of the account.
/// The `verification` stream carries the one under way, or the last one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Verification {
    /// Names the verification in commands.
    pub flow_id: String,
    /// Whether the other device asked, and not this one.
    pub incoming: bool,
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
