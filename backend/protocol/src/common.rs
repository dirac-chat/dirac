//! Types shared by several streams and commands.

use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(feature = "ts")]
use ts_rs::TS;

/// Raw JSON, passed through untouched.
pub type Json = Value;

/// The parameters of a command or stream that takes none.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
pub struct Empty {}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct BackendError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub matrix: Option<MatrixErrorInfo>,
}

impl BackendError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            matrix: None,
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, message)
    }

    pub fn unsupported(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Unsupported, message)
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::BadRequest, message)
    }
}

impl std::fmt::Display for BackendError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}: {}", self.code, self.message)
    }
}

impl std::error::Error for BackendError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// The homeserver answered with an error; `matrix` has the details.
    Matrix,
    /// The request never got an answer.
    Network,
    /// The homeserver's certificate was refused: this device does not trust
    /// it, it is out of date, or it is for another name. The message says
    /// which.
    Certificate,
    /// The homeserver would be reached without encryption, which this host
    /// does not allow (the Android app, off the device itself).
    Insecure,
    /// A request carrying a password or a token was answered with a
    /// redirect, which is not followed.
    Redirected,
    NotFound,
    Cancelled,
    /// This host or homeserver cannot do it.
    Unsupported,
    /// The message itself was wrong: unknown method, bad parameters.
    BadRequest,
    /// It is in the way of something already there, such as a login of an
    /// account that is signed in on this device already.
    Conflict,
    /// This device could not store what the command needed: too large for
    /// its storage, or out of space.
    Storage,
    /// The command got nowhere for longer than its bound, and was given up
    /// (see `Down::Working`). One that changes something may or may not
    /// have done it.
    Timeout,
    Internal,
    /// Nothing was sent because the room's encryption is not settled yet:
    /// whether it is encrypted could not be asked, or it must be encrypted
    /// and its encryption is not known here yet. Trying again settles it.
    EncryptionPending,
    /// Not done: whether the account's homeserver deleted it is not known
    /// (its summary's `deletion`), and the command did not say that the
    /// user was told so (`RemoveParams::deletion_acknowledged`).
    DeletionUnresolved,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct MatrixErrorInfo {
    pub errcode: String,
    pub status: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub retry_after_ms: Option<u32>,
}

/// A user as shown next to something they did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct UserRef {
    pub user_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub avatar_url: Option<String>,
}

/// One change to a list stream. The operations are those of the SDK's
/// `VectorDiff`, so list streams are forwarded almost unchanged.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum ListOp<T> {
    Append { values: Vec<T> },
    Clear,
    PushFront { value: T },
    PushBack { value: T },
    PopFront,
    PopBack,
    Insert { index: u32, value: T },
    Set { index: u32, value: T },
    Remove { index: u32 },
    Truncate { length: u32 },
    Reset { values: Vec<T> },
}

impl<T> ListOp<T> {
    /// Applies the operation to a list, the way the UI's replica does.
    pub fn apply(self, list: &mut Vec<T>) {
        match self {
            ListOp::Append { values } => list.extend(values),
            ListOp::Clear => list.clear(),
            ListOp::PushFront { value } => list.insert(0, value),
            ListOp::PushBack { value } => list.push(value),
            ListOp::PopFront => {
                if !list.is_empty() {
                    list.remove(0);
                }
            }
            ListOp::PopBack => {
                list.pop();
            }
            ListOp::Insert { index, value } => list.insert(index as usize, value),
            ListOp::Set { index, value } => list[index as usize] = value,
            ListOp::Remove { index } => {
                list.remove(index as usize);
            }
            ListOp::Truncate { length } => list.truncate(length as usize),
            ListOp::Reset { values } => *list = values,
        }
    }
}

/// One change to a keyed stream. A value carries its own key, so `upsert`
/// replaces the whole object stored under it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum KeyedOp<T> {
    Upsert { value: T },
    Remove { key: String },
}

/// What kind of process the backend runs in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum HostKind {
    Web,
    Native,
    Bouncer,
}

/// What this host can do. The UI branches on these, never on the platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub enum Capability {
    LocalSearch,
    PushNotifications,
    MediaCache,
    ImageCompression,
    WidgetDriver,
    /// `auth.loginSso`: single sign-on in the system's browser, back to the
    /// backend on a loopback address.
    SsoLoopback,
    /// `prefetch.*`: the media pre-fetch.
    MediaPrefetch,
}

/// The result of `app.hello`, the first command a UI sends.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct Hello {
    pub protocol_version: u32,
    pub host: HostKind,
    pub capabilities: Vec<Capability>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct HelloParams {
    /// The protocol version the UI was built against.
    pub protocol_version: u32,
}

/// `homeserver.features`: what the account's homeserver offers, for the
/// features the UI shows only where they work.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct HomeserverFeatures {
    /// Rooms can be reported to the homeserver's admins (Matrix 1.13).
    pub report_room: bool,
    /// Only at the unstable endpoint of MSC4151, the proposal before 1.13:
    /// `/_matrix/client/unstable/org.matrix.msc4151/rooms/{roomId}/report`
    /// instead of `/_matrix/client/v3/rooms/{roomId}/report`.
    pub report_room_unstable: bool,
}

/// `raw.request`: any client-server API request, for the rare features that
/// do not deserve a command of their own.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(TS))]
#[serde(rename_all = "camelCase")]
pub struct RawRequestParams {
    /// `GET`, `POST`, `PUT` or `DELETE`.
    pub method: String,
    /// The path from `/_matrix/` on, e.g. `/_matrix/client/v3/joined_rooms`.
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub query: Option<Vec<(String, String)>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub body: Option<Json>,
}
