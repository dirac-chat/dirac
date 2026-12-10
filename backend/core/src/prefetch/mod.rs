//! Media pre-fetch, for the desktop app and the self-hosted server: the
//! pictures other people post are fetched as they arrive, so that opening
//! one does not wait on the homeserver. Off unless the user switches it on,
//! and only on a host with a store key: everything it keeps is encrypted.
//!
//! - `evict`: which entries go when a pool is over its budget.
//! - `store`: the sealed files and their bookkeeping.
//! - `gate`: how hard one homeserver may be asked.
//! - `meter`: the network limit's periods.
//! - `service`: one host's pre-fetch: settings, meter, homeservers.
//! - `thumbnail`: thumbnails made here, in a worker process.

pub mod evict;
pub mod gate;
pub mod meter;
pub mod service;
pub mod store;
pub mod thumbnail;

pub use service::{RoomChoice, Service, Settings};
pub use store::{Budgets, Cached, Format, Meta, Pool, PoolUsage, Put, Store};
