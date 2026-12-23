//! The message envelope. One format serves every transport; only the framing
//! differs (structured clone on web, JSON over Tauri IPC and WebSocket).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::common::BackendError;

/// UI to backend. `Debug` leaves out the parameters of commands and the
/// answers to questions, which can carry passwords; see `redact`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum Up {
    /// A command. Without an account it is app-level.
    Req {
        id: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        /// The sign-in of the account the UI means (`AccountSummary::sign_in`):
        /// refused once that sign-in is over, never run on a later one.
        #[serde(default, rename = "signIn", skip_serializing_if = "Option::is_none")]
        sign_in: Option<String>,
        method: String,
        #[serde(default)]
        params: Value,
    },
    /// Open a stream. The backend answers with a snapshot, then diffs.
    Sub {
        id: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        /// The sign-in of the account the UI means (`AccountSummary::sign_in`):
        /// refused once that sign-in is over, never run on a later one.
        #[serde(default, rename = "signIn", skip_serializing_if = "Option::is_none")]
        sign_in: Option<String>,
        stream: String,
        #[serde(default)]
        params: Value,
    },
    /// Close a stream.
    Unsub { id: u32 },
    /// The reply to an `ask`: its answer, or `null` when the user gave up.
    Answer {
        id: u32,
        #[serde(default)]
        result: Value,
    },
}

impl Up {
    /// What answers a message from the UI that does not read as an [`Up`],
    /// from its `text`: a command fails and a stream ends, so that nothing
    /// there waits for an answer that never comes. None where the message
    /// waits for none, or does not say what it is.
    pub fn unreadable(text: &str) -> Option<Down> {
        // Everything else in it is skipped, whatever it holds.
        #[derive(Deserialize)]
        struct Head {
            t: String,
            id: u32,
        }
        let head: Head = serde_json::from_str(text).ok()?;
        let error = BackendError::bad_request("the backend could not read this message");
        match head.t.as_str() {
            "req" => Some(Down::err(head.id, error)),
            "sub" => Some(Down::End {
                sub: head.id,
                error,
            }),
            _ => None,
        }
    }
}

/// Backend to UI. `Debug` leaves out the results of commands, which can
/// carry a recovery key or a key export; see `redact`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
pub enum Down {
    /// The outcome of a command.
    Res {
        id: u32,
        ok: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<BackendError>,
    },
    /// The state of a stream. A complete snapshot replaces what the UI
    /// holds of the stream. A `partial` one holds what the backend knows
    /// now but not yet everything (a list the homeserver has still to
    /// answer): the UI adds and updates what it carries and removes
    /// nothing, and a complete snapshot follows once the backend knows the
    /// rest. A backend that never sends `partial` has every snapshot taken
    /// as complete, and a UI that does not read it takes each as complete.
    Snap {
        sub: u32,
        seq: u32,
        data: Value,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        partial: bool,
    },
    /// Changes to a stream since the previous message on it.
    Diff { sub: u32, seq: u32, ops: Vec<Value> },
    /// A stream ended because of an error. The UI may subscribe again.
    End { sub: u32, error: BackendError },
    /// The backend needs input from the user to finish the command `req`
    /// (see `ask.rs`).
    Ask {
        id: u32,
        req: u32,
        kind: AskKind,
        data: Value,
    },
    /// The backend no longer needs the answer to an `ask`.
    Unask { id: u32 },
    /// The command `id` is still at work: it got on since it began, or
    /// since the last `working` about it. Sent at most every few seconds
    /// (`WORKING_EVERY`), and only while the command gets on: a command
    /// that waits on nothing that moves sends none. The UI gives up on a
    /// command that is silent for longer than its bound.
    Working { id: u32 },
    /// A one-off signal.
    Event {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        account: Option<String>,
        kind: String,
        data: Value,
    },
}

impl Down {
    pub fn ok(id: u32, result: Value) -> Self {
        Down::Res {
            id,
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: u32, error: BackendError) -> Self {
        Down::Res {
            id,
            ok: false,
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AskKind {
    Uia,
    Approve,
}

/// The envelope as TypeScript. Written by hand because the command and stream
/// tables make it generic in a way a derive cannot express.
#[cfg(feature = "ts")]
pub(crate) const ENVELOPE_TS: &str = r#"export type Up =
  | { t: 'req'; id: number; account?: string; signIn?: string; method: string; params: unknown }
  | { t: 'sub'; id: number; account?: string; signIn?: string; stream: string; params: unknown }
  | { t: 'unsub'; id: number }
  | { t: 'answer'; id: number; result: unknown };

export type Down =
  | { t: 'res'; id: number; ok: true; result: unknown }
  | { t: 'res'; id: number; ok: false; error: BackendError }
  | { t: 'snap'; sub: number; seq: number; data: unknown; partial?: boolean }
  | { t: 'diff'; sub: number; seq: number; ops: unknown[] }
  | { t: 'end'; sub: number; error: BackendError }
  | { t: 'ask'; id: number; req: number; kind: AskKind; data: unknown }
  | { t: 'unask'; id: number }
  | { t: 'working'; id: number }
  | { t: 'event'; account?: string; kind: string; data: unknown };

export type AskKind = keyof Asks;
"#;
