//! Media pre-fetch, for the desktop app and the self-hosted server: the
//! pictures other people post are fetched as they arrive, so that opening
//! one does not wait on the homeserver. Off unless the user switches it on,
//! and only on a host with a store key: everything it keeps is encrypted.
//!
//! - `evict`: which entries go when a pool is over its budget.
//! - `store`: the sealed files and their bookkeeping.

pub mod evict;
pub mod store;

pub use store::{Budgets, Cached, Format, Meta, Pool, PoolUsage, Put, Store};
