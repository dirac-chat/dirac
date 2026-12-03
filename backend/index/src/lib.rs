//! The message search index of the Dirac backend.
//!
//! [`model`] is what goes in and what is asked, [`text`] how text becomes
//! words, and [`store`] the index itself on SQLite. The backend runs the
//! store in its own process on native hosts; on the web it runs in a worker
//! of its own, which holds the browser's file handle, and the backend sends
//! it the same [`model::Op`]s.

pub mod model;
pub mod text;

/// In the error of opening an index a newer version of the app wrote, which
/// this one cannot read.
pub const NEWER: &str = "written by a newer version of the app";

#[cfg(feature = "store")]
pub mod store;

#[cfg(feature = "store")]
pub use store::{Index, Journal};
