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

/// A single shared stream (file/media). The page never sees its `content://`
/// URI: it names the stream by `id`, and `copy_share` copies it into the
/// app's cache under that name, for the backend to take.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareItem {
  /// The ID the native side gave the stream.
  pub id: String,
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
  /// How many of the shared streams the app refused to read (its own
  /// files, for one). The page tells the user when nothing else is left.
  #[serde(default)]
  pub refused: u32,
}

/// Response for the `pop_share_queue` command: every share intent that has
/// arrived (cold-start launch intent + any warm `onNewIntent`s) since the last
/// drain, oldest first. Draining clears the native queue.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareQueueResponse {
  pub shares: Vec<SharePayload>,
}

/// Request for the `copy_share` command: the stream to copy, by its ID.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyShareRequest {
  pub id: String,
}

/// Response for the `copy_share` command: the size of the copy, in bytes.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyShareResponse {
  pub size: u64,
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn the_page_learns_how_many_files_were_refused() {
    let native = r#"{"shares":[{"contentType":"image/png","receivedAt":1,"items":[],"refused":2}]}"#;
    let queue: ShareQueueResponse = serde_json::from_str(native).unwrap();
    let page = serde_json::to_value(&queue).unwrap();
    assert_eq!(page["shares"][0]["refused"], 2);
    let older: ShareQueueResponse =
      serde_json::from_str(r#"{"shares":[{"items":[]}]}"#).unwrap();
    assert_eq!(older.shares[0].refused, 0);
  }
}
