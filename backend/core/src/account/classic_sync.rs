//! The app sends no classic sync request (`GET /sync`), to any homeserver.
//!
//! One without `since` is an initial sync: the homeserver goes through every
//! room of the account, whatever the filter then leaves out, and goes on
//! after the client gave up waiting. It also answers with the to-device
//! messages the SDK's encryption sync is to read; Continuwuity deletes them
//! once it answered, so the messages those room keys open stay unreadable
//! for good.
//!
//! `raw.request` refuses every classic sync (`raw::is_classic_sync`), and
//! `scripts/check-classic-sync.mjs` fails on any call site.

/// Whether the homeserver counts threads apart: it advertises threaded
/// receipts (`org.matrix.msc3771`). For the tests of the counts, which still
/// sample ([`super::ledger`]).
#[cfg(test)]
pub(crate) async fn allowed(client: &matrix_sdk::Client) -> matrix_sdk::Result<bool> {
    Ok(client
        .unstable_features()
        .await?
        .iter()
        .any(|feature| feature.as_str() == "org.matrix.msc3771"))
}
