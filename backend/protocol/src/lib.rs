//! The protocol between the Dirac UI and its backend.
//!
//! The backend owns all Matrix state. The UI holds a replica of the part on
//! screen, fed by streams, and changes it only through commands. Everything
//! that crosses the boundary is defined here, and the TypeScript the UI
//! imports is generated from these definitions (`cargo run -p dirac-protocol
//! --bin gen-ts`).

pub mod accounts;
pub mod ask;
pub mod auth;
pub mod calls;
pub mod common;
pub mod crypto;
pub mod devices;
pub mod envelope;
pub mod media;
pub mod notifications;
pub mod prefetch;
pub mod presence;
pub mod profile;
pub mod push;
pub mod qr;
mod redact;
pub mod rooms;
pub mod search;
pub mod session;
pub mod settings;
pub mod storage;
pub mod table;
pub mod timeline;
#[cfg(feature = "ts")]
pub mod typescript;
pub mod verification;

pub use common::*;
pub use envelope::*;
pub use table::*;

/// Bumped on every incompatible change. Web and native bundle the UI and the
/// backend together; only a bouncer can differ, and it refuses a UI whose
/// major version is not its own.
pub const PROTOCOL_VERSION: u32 = 54;
