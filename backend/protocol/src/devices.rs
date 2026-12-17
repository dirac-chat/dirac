//! The devices the account is logged in on.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

/// The account's devices and whether the homeserver's list is current.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DeviceList {
    pub devices: Vec<Device>,
    pub status: DeviceListStatus,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum DeviceListStatus {
    #[default]
    Checking,
    Ready,
    Error,
}

/// One device of the account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Device {
    pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub display_name: Option<String>,
    /// When the homeserver last heard from the device, in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub last_seen_ts: Option<u64>,
    /// Where from, as the homeserver recorded it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub last_seen_ip: Option<String>,
    /// The device this backend runs on.
    pub current: bool,
    /// Whether this device knows the other's encryption keys. A device
    /// without keys takes no part in encryption: it cannot be verified, and
    /// nothing it asks for is answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub has_keys: Option<bool>,
    /// Signed by the account's own identity, as this device holds it
    /// verified: the account vouches for it. Read from the homeserver's
    /// current answer, checked against the keys this device holds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub verified: Option<bool>,
    /// The device's Ed25519 key, unpadded base64, that `verified` is about:
    /// once it is known, and the same as the keys this device holds for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub ed25519_key: Option<String>,
    /// The latest key lookup failed. Unknown trust fields are omitted.
    #[serde(default)]
    pub verification_error: bool,
    /// The homeserver serves the device with another signing key than the
    /// one this device holds for it: it was signed out and signed in again
    /// under the same ID. Nobody verified its keys here since; verifying it
    /// (`crypto.requestDeviceVerification`) takes its new keys in first.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<bool>"))]
    pub keys_changed: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RenameDeviceParams {
    pub device_id: String,
    pub display_name: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct DeleteDevicesParams {
    pub device_ids: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountManagementParams {
    /// The devices whose removal page is wanted.
    #[serde(default)]
    pub device_ids: Vec<String>,
}

/// The pages of the account's identity provider for its devices and the
/// account itself, from the homeserver's account management metadata:
/// `https` addresses of the issuer, none when the homeserver names no
/// provider or one whose metadata does not validate.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountManagement {
    /// The page that lists the account's devices.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub devices: Option<String>,
    /// The page that removes each device asked for that the homeserver lists
    /// now, by device ID.
    #[serde(default)]
    pub remove: std::collections::BTreeMap<String, String>,
    /// The page where the account is closed for good
    /// (`org.matrix.account_deactivate`), when the provider lists that action
    /// among those it supports, or lists none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub deactivate: Option<String>,
    /// The provider's page of the account (`org.matrix.profile` when it
    /// lists that action), where whatever it offers is found.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub account: Option<String>,
    /// The homeserver could not be asked: whether it names a provider is not
    /// known.
    #[serde(default)]
    pub unreachable: bool,
}
