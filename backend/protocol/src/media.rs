//! Media the account sends.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// A file the UI handed to the host. The bytes do not travel in the
/// protocol: each host has its own way to take them in, and gives the UI
/// this reference to name them in a command. A file is used once.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    /// The name the host gave the file when it took it in.
    pub id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UploadParams {
    pub file: FileRef,
    /// The media type the homeserver stores the file under.
    pub mime_type: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct Uploaded {
    /// The `mxc://` address of the file.
    pub url: String,
}
