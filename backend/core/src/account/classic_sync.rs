//! Where this device may make a classic sync request (`GET /sync`), and the
//! only request that is one.
//!
//! The SDK's sliding syncs read what the homeserver holds for this device:
//! the encryption sync takes the room keys and verification steps sent to
//! it. A classic sync without `since` answers with the same to-device
//! messages. Synapse and Tuwunel keep them for the device's own sync
//! afterwards: such a request acknowledges nothing. Continuwuity deletes them
//! from the device's inbox once it answered, so the room keys never reach the
//! SDK and the messages they open stay unreadable for good.
//!
//! So a classic sync goes only to a homeserver known to keep them, told by
//! the one sign that sets those homeservers apart: it advertises threaded
//! receipts (`org.matrix.msc3771`). Synapse and Tuwunel do; Continuwuity does
//! not, and neither does a homeserver this device knows nothing about. The
//! sign says nothing about to-device messages itself: a homeserver that
//! advertises it and deletes them would need another rule here.
//!
//! The one classic sync this device makes, only where [`allowed`] says: the
//! unread counts' samples (`ledger::samples`). No other: the question about
//! the account's own membership goes without one (the SDK's
//! `Client::ask_own_membership`), `raw.request` refuses every classic sync
//! (`raw::is_classic_sync`), and `scripts/check-classic-sync.mjs` fails on any
//! other call site.

use matrix_sdk::Client;

/// Whether a classic sync request may go to the account's homeserver: it
/// advertises threaded receipts (`org.matrix.msc3771`). The SDK keeps the
/// homeserver's features once read.
pub(crate) async fn allowed(client: &Client) -> matrix_sdk::Result<bool> {
    Ok(client
        .unstable_features()
        .await?
        .iter()
        .any(|feature| feature.as_str() == "org.matrix.msc3771"))
}
