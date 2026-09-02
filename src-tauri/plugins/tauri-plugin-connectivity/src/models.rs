use serde::{Deserialize, Serialize};

/// Response for the `is_metered` command, and also the shape of the
/// `metered-changed` event payload emitted by the Android side.
///
/// `metered == true` means "the current default network is metered, or there is
/// no network at all". Callers that gate expensive traffic should treat the
/// no-network case as metered, which is exactly what this reports.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeteredResponse {
    pub metered: bool,
}
