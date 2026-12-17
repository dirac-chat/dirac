//! Media the account sends.

use serde::{Deserialize, Serialize};
#[cfg(feature = "ts")]
use ts_rs::TS;

/// A file the UI handed to the host. The bytes do not travel in the
/// protocol: each host has its own way to take them in, and gives the UI
/// this reference to name them in a command. A file is used once.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    /// The name the host gave the file when it took it in.
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UploadParams {
    pub file: FileRef,
    /// The media type the homeserver stores the file under.
    pub mime_type: String,
    /// A name for this upload, to hear how far it got: while it runs, the
    /// connection that asked gets `uploadProgress` events
    /// ([`UploadProgress`]) that carry this name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub progress: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct CancelUploadParams {
    /// The `progress` name of the upload.
    pub progress: String,
}

/// The data of an `uploadProgress` event: how much of the file named
/// `progress` went to the homeserver.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UploadProgress {
    pub progress: String,
    pub current: u64,
    pub total: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Uploaded {
    /// The `mxc://` address of the file.
    pub url: String,
}
