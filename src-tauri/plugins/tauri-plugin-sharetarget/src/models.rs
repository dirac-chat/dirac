use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingRequest {
  pub value: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResponse {
  pub value: Option<String>,
}

/// A single shared stream (file/media) referenced by a `content://` URI. The
/// bytes are read on the JS side via `@tauri-apps/plugin-fs`.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareItem {
  /// The `content://` URI granting temporary read access to the payload.
  pub uri: String,
  /// Display name resolved from the content provider, when available.
  pub name: Option<String>,
  /// MIME type resolved per-item from the content provider, when available.
  pub mime: Option<String>,
}

/// One received share intent (`ACTION_SEND` or `ACTION_SEND_MULTIPLE`).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharePayload {
  /// Plain text payload (`Intent.EXTRA_TEXT`), when the share is text/URL.
  pub text: Option<String>,
  /// The intent's top-level declared MIME type (`intent.type`).
  pub content_type: Option<String>,
  /// When the intent was enqueued natively (epoch ms). The UI uses it to
  /// expire stale/abandoned shares instead of resurfacing them later.
  pub received_at: Option<i64>,
  /// Shared file/media streams. Empty for a pure-text share.
  pub items: Vec<ShareItem>,
}

/// Response for the `pop_share_queue` command: every share intent that has
/// arrived (cold-start launch intent + any warm `onNewIntent`s) since the last
/// drain, oldest first. Draining clears the native queue.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareQueueResponse {
  pub shares: Vec<SharePayload>,
}
