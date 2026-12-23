//! What the host keeps on its device for the accounts, by size.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

/// `storage.use`: how much room the accounts' stores take. What a host
/// cannot tell is left out, never 0: a browser keeps no sizes of its own.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct StorageUse {
    /// The accounts whose sizes the host knows.
    pub accounts: Vec<AccountUse>,
}

/// The stores of one account, those of its earlier sign-ins with them, in
/// bytes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct AccountUse {
    /// The account as `accounts` lists it.
    pub account: String,
    /// Its rooms, messages and encryption keys.
    pub rooms: u64,
    /// The media kept as it was shown.
    pub media: u64,
    /// The index encrypted rooms are searched in.
    pub index: u64,
}
