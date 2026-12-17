//! Account-synced list of users whose mentions are blocked.
//!
//! Each user gets their own global account-data entry,
//! `chat.dirac.blocked_mentions.v1.<sha256-hex-of-user-id>`, carrying
//! `{"user_id": "@x:hs", "blocked": true|false}`. Turning a block off writes
//! `blocked: false` rather than deleting or emptying the event, so two devices
//! writing at once for different users never overwrite each other and every
//! homeserver propagates explicit off states cleanly.
//!
//! This list always lives in global account data and ignores the device's
//! "Sync Across Devices" toggle for per-room notification settings. No push
//! rules are ever written.

use std::{
    collections::{BTreeSet, HashMap},
    fmt::Write as _,
    sync::{Arc, Mutex},
};

use dirac_protocol::{
    BackendError,
    notifications::{BlockedMentions, SetBlockedMentionParams},
};
use matrix_sdk::{
    Client,
    config::RequestConfig,
    event_handler::RawEvent,
    executor::spawn,
    ruma::{
        OwnedUserId, UserId,
        api::client::config::get_global_account_data,
        events::{AnyGlobalAccountDataEvent, GlobalAccountDataEventType},
        serde::Raw,
    },
};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex as AsyncMutex, watch};

use super::Active;
use crate::{
    conn::Emitter,
    error::{Context, Result},
};

pub(crate) const TYPE_PREFIX: &str = "chat.dirac.blocked_mentions.v1.";

/// Hex-encoded SHA-256 of the exact Matrix user ID.
pub(crate) fn user_hash(user_id: &str) -> String {
    let digest = Sha256::digest(user_id.as_bytes());
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(hex, "{byte:02x}");
    }
    hex
}

/// The global account-data event type for `user_id`.
pub(crate) fn event_type_for(user_id: &str) -> String {
    format!("{TYPE_PREFIX}{}", user_hash(user_id))
}

fn is_valid_hash(suffix: &str) -> bool {
    suffix.len() == 64
        && suffix
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ParsedEntry {
    /// Entry with a validated `user_id` matching the type's hash suffix.
    Known { user_id: String, blocked: bool },
    /// Explicit off (`{"blocked": false}`) without `user_id`: removes any user
    /// whose hash matches `suffix`.
    OffByHash(String),
}

/// Parses one global account-data event `(event_type, content)`.
/// Returns `None` for unrelated event types or malformed/mismatched entries.
pub(crate) fn parse_entry(event_type: &str, content: &Value) -> Option<ParsedEntry> {
    let suffix = event_type.strip_prefix(TYPE_PREFIX)?;
    if !is_valid_hash(suffix) {
        return None;
    }
    let blocked = content.get("blocked").and_then(Value::as_bool)?;
    if let Some(user_id) = content.get("user_id").and_then(Value::as_str) {
        if OwnedUserId::try_from(user_id).is_err() || user_hash(user_id) != suffix {
            return None;
        }
        return Some(ParsedEntry::Known {
            user_id: user_id.to_owned(),
            blocked,
        });
    }
    if !blocked {
        return Some(ParsedEntry::OffByHash(suffix.to_owned()));
    }
    None
}

fn apply_parsed(users: &mut BTreeSet<String>, entry: ParsedEntry) -> bool {
    match entry {
        ParsedEntry::Known {
            user_id,
            blocked: true,
        } => users.insert(user_id),
        ParsedEntry::Known {
            user_id,
            blocked: false,
        } => users.remove(&user_id),
        ParsedEntry::OffByHash(suffix) => {
            let before = users.len();
            users.retain(|id| user_hash(id) != suffix);
            users.len() != before
        }
    }
}

/// The blocked-mention entries in a state store.
pub(crate) struct Stored {
    pub users: BTreeSet<String>,
    /// The store holds any of the account's data: a sync brought it once,
    /// and with it the list (every account has some, its push rules).
    pub any: bool,
}

/// Reads all blocked-mention entries currently in `client`'s state store.
pub(crate) async fn load_stored(client: &Client) -> Stored {
    let mut users = BTreeSet::new();
    let Ok(events) = client.state_store().get_account_data_events().await else {
        return Stored { users, any: false };
    };
    let any = !events.is_empty();
    for raw in events {
        let Ok(value) = serde_json::from_str::<Value>(raw.json().get()) else {
            continue;
        };
        let Some(key) = value.get("type").and_then(Value::as_str) else {
            continue;
        };
        if !key.starts_with(TYPE_PREFIX) {
            continue;
        }
        let Some(content) = value.get("content") else {
            continue;
        };
        if let Some(entry) = parse_entry(key, content) {
            apply_parsed(&mut users, entry);
        }
    }
    Stored { users, any }
}

/// How long a fresh sign-in waits at most for the account's data before its
/// counts show mentions all the same: a homeserver that sent none would
/// otherwise hold them back for good.
const KNOWN_AT_THE_LATEST: std::time::Duration = std::time::Duration::from_secs(10);

/// Checks whether `sender` is blocked from mentioning in `rules_from` (typically
/// a push's notification client after its small sync).
///
/// When `fresh_sync` is `false` (the small sync did not deliver the room and
/// the event was fetched directly), performs a single fast GET of the
/// per-sender account-data key so a recent change on another device still
/// holds. On 404 it returns `false`; on a network error it falls back to
/// `fallback`.
pub(crate) async fn is_blocked_in(
    rules_from: &Client,
    own_user_id: &UserId,
    sender: &UserId,
    fallback: &BTreeSet<String>,
    fresh_sync: bool,
) -> bool {
    let key = event_type_for(sender.as_str());
    let event_type = GlobalAccountDataEventType::from(key.as_str());
    if let Ok(Some(raw)) = rules_from
        .account()
        .account_data_raw(event_type.clone())
        .await
        && let Ok(value) = serde_json::from_str::<Value>(raw.json().get())
    {
        let content = value.get("content").unwrap_or(&value);
        if let Some(entry) = parse_entry(&key, content) {
            return matches!(entry, ParsedEntry::Known { blocked: true, .. });
        }
    }
    if fresh_sync {
        // The initial small sync requested global account data; absence of
        // this key in that fresh sync means the sender is not blocked.
        return false;
    }
    // No fresh small sync: ask the homeserver directly for this sender's key.
    let request = get_global_account_data::v3::Request::new(own_user_id.to_owned(), event_type);
    match rules_from
        .send(request)
        .with_request_config(RequestConfig::short_retry())
        .await
    {
        Ok(response) => {
            if let Ok(content) = serde_json::from_str::<Value>(response.account_data.json().get())
                && let Some(entry) = parse_entry(&key, &content)
            {
                return matches!(entry, ParsedEntry::Known { blocked: true, .. });
            }
            false
        }
        Err(error)
            if error
                .as_client_api_error()
                .is_some_and(|e| e.status_code.as_u16() == 404) =>
        {
            false
        }
        Err(_) => fallback.contains(sender.as_str()),
    }
}

struct State {
    users: BTreeSet<String>,
    /// Writes this device confirmed on the homeserver whose sync echo has not
    /// yet arrived, keyed by event type. Guards against an older in-flight sync
    /// response temporarily reverting a just-confirmed write.
    pending: HashMap<String, bool>,
}

/// Account-owned blocked-mentions state, kept current by sync and local writes.
pub(crate) struct BlockedMentionsStore {
    state: Mutex<State>,
    write_lock: AsyncMutex<()>,
    tx: watch::Sender<Arc<BTreeSet<String>>>,
}

impl BlockedMentionsStore {
    pub(crate) fn new(initial: BTreeSet<String>) -> Self {
        let shared = Arc::new(initial.clone());
        let (tx, _) = watch::channel(shared);
        Self {
            state: Mutex::new(State {
                users: initial,
                pending: HashMap::new(),
            }),
            write_lock: AsyncMutex::new(()),
            tx,
        }
    }

    #[cfg(test)]
    pub(crate) fn snapshot(&self) -> Arc<BTreeSet<String>> {
        self.tx.borrow().clone()
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<Arc<BTreeSet<String>>> {
        self.tx.subscribe()
    }

    /// Applies an event arriving from sync. Returns `Some((event_type, new_set))`
    /// when the effective set changed, or `Err(event_type)` when a conflicting
    /// event arrived while a local write was still waiting for its sync echo
    /// (caller resolves by fetching the single key from the homeserver).
    fn apply_sync(
        &self,
        event_type: &str,
        content: &Value,
    ) -> std::result::Result<Option<Arc<BTreeSet<String>>>, String> {
        let Some(entry) = parse_entry(event_type, content) else {
            return Ok(None);
        };
        let incoming_blocked = matches!(entry, ParsedEntry::Known { blocked: true, .. });
        let mut state = self.state.lock().unwrap();
        if let Some(&expected) = state.pending.get(event_type) {
            if incoming_blocked == expected {
                state.pending.remove(event_type);
                return Ok(None);
            }
            // Might be an older in-flight sync from before our PUT, or a real
            // opposite write from another device right after ours: let the
            // caller verify once with GET.
            return Err(event_type.to_owned());
        }
        if !apply_parsed(&mut state.users, entry) {
            return Ok(None);
        }
        let next = Arc::new(state.users.clone());
        drop(state);
        self.tx.send_replace(next.clone());
        Ok(Some(next))
    }

    /// Applies an authoritative value fetched directly from the homeserver
    /// (resolving a pending-echo conflict).
    fn apply_authoritative(
        &self,
        event_type: &str,
        content: Option<&Value>,
    ) -> Option<Arc<BTreeSet<String>>> {
        let mut state = self.state.lock().unwrap();
        state.pending.remove(event_type);
        let changed = match content.and_then(|c| parse_entry(event_type, c)) {
            Some(entry) => apply_parsed(&mut state.users, entry),
            None => {
                if let Some(suffix) = event_type.strip_prefix(TYPE_PREFIX) {
                    apply_parsed(&mut state.users, ParsedEntry::OffByHash(suffix.to_owned()))
                } else {
                    false
                }
            }
        };
        if !changed {
            return None;
        }
        let next = Arc::new(state.users.clone());
        drop(state);
        self.tx.send_replace(next.clone());
        Some(next)
    }

    /// Takes in the entries a state store holds, as on a fresh sign-in once
    /// its first sync's account data is stored: those a local write since
    /// turned off stay off.
    fn absorb_stored(&self, stored: BTreeSet<String>) -> Arc<BTreeSet<String>> {
        let mut state = self.state.lock().unwrap();
        for user_id in stored {
            let turned_off = state.pending.get(&event_type_for(&user_id)) == Some(&false);
            if !turned_off {
                state.users.insert(user_id);
            }
        }
        let next = Arc::new(state.users.clone());
        drop(state);
        self.tx.send_replace(next.clone());
        next
    }

    /// Records a write confirmed by the homeserver.
    fn record_confirmed(
        &self,
        event_type: String,
        user_id: String,
        blocked: bool,
    ) -> Arc<BTreeSet<String>> {
        let mut state = self.state.lock().unwrap();
        state.pending.insert(event_type, blocked);
        if blocked {
            state.users.insert(user_id);
        } else {
            state.users.remove(&user_id);
        }
        let next = Arc::new(state.users.clone());
        drop(state);
        self.tx.send_replace(next.clone());
        next
    }
}

impl Active {
    /// Registers the global account-data handler for blocked mentions before
    /// sync starts so that every incoming snapshot or delta updates
    /// `unread_rules` atomically before counts and notifications use it.
    pub(super) fn follow_blocked_mentions(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        if !self.unread_rules.borrow().blocked_known() {
            // A fresh sign-in: the list comes with the first sync's account
            // data. Should none come, mentions show after a while all the same.
            let weak = weak.clone();
            spawn(async move {
                matrix_sdk::sleep::sleep(KNOWN_AT_THE_LATEST).await;
                if let Some(active) = weak.upgrade() {
                    active.know_blocked_mentions().await;
                }
            });
        }
        self.client
            .add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
                let weak = weak.clone();
                async move {
                    let Some(active) = weak.upgrade() else {
                        return;
                    };
                    // The first account data of a fresh sign-in: the sync
                    // that brought it is stored whole, list and all.
                    active.know_blocked_mentions().await;
                    let Ok(event) = serde_json::from_str::<Value>(raw.get()) else {
                        return;
                    };
                    let Some(event_type) = event.get("type").and_then(Value::as_str) else {
                        return;
                    };
                    if !event_type.starts_with(TYPE_PREFIX) {
                        return;
                    }
                    let Some(content) = event.get("content") else {
                        return;
                    };
                    match active.blocked_mentions.apply_sync(event_type, content) {
                        Ok(Some(next)) => active.publish_blocked_mentions(next),
                        Ok(None) => {}
                        Err(conflict_type) => {
                            let active = active.clone();
                            spawn(async move {
                                let request = get_global_account_data::v3::Request::new(
                                    active.user_id.clone(),
                                    GlobalAccountDataEventType::from(conflict_type.as_str()),
                                );
                                match active
                                    .client
                                    .send(request)
                                    .with_request_config(RequestConfig::short_retry())
                                    .await
                                {
                                    Ok(response) => {
                                        let content = serde_json::from_str::<Value>(
                                            response.account_data.json().get(),
                                        )
                                        .ok();
                                        if let Some(next) = active
                                            .blocked_mentions
                                            .apply_authoritative(&conflict_type, content.as_ref())
                                        {
                                            active.publish_blocked_mentions(next);
                                        }
                                    }
                                    Err(error)
                                        if error
                                            .as_client_api_error()
                                            .is_some_and(|e| e.status_code.as_u16() == 404) =>
                                    {
                                        if let Some(next) = active
                                            .blocked_mentions
                                            .apply_authoritative(&conflict_type, None)
                                        {
                                            active.publish_blocked_mentions(next);
                                        }
                                    }
                                    Err(_) => {}
                                }
                            });
                        }
                    }
                }
            });
    }

    /// Once on a fresh sign-in: takes in the list as the store holds it and
    /// has the rules say it is the account's, which counts every room again.
    async fn know_blocked_mentions(&self) {
        if self.unread_rules.borrow().blocked_known() {
            return;
        }
        let stored = load_stored(&self.client).await;
        let next = self.blocked_mentions.absorb_stored(stored.users);
        let mut guard = self.rules_lock.lock().unwrap();
        let current = self.unread_rules.borrow().clone();
        if current.blocked_known() {
            return;
        }
        self.unread_rules
            .send_replace(Arc::new(current.with_blocked_mentions(next)));
        *guard += 1;
    }

    /// Publishes an updated blocked-mentions set into `unread_rules` without
    /// altering this device's local `UnreadRules`.
    pub(super) fn publish_blocked_mentions(&self, blocked: Arc<BTreeSet<String>>) {
        let mut guard = self.rules_lock.lock().unwrap();
        let current = self.unread_rules.borrow().clone();
        if current.blocked_mentions() == &blocked {
            return;
        }
        // Known or not as before: a write of this device on a fresh sign-in
        // is not the account's whole list.
        let known = current.blocked_known();
        let next = Arc::new(
            current
                .with_blocked_mentions(blocked)
                .with_blocked_known(known),
        );
        self.unread_rules.send_replace(next);
        *guard += 1;
    }

    /// Sets whether `params.user_id` is blocked from mentioning the account.
    ///
    /// Writes `chat.dirac.blocked_mentions.v1.<hash>` with
    /// `{"user_id": ..., "blocked": true|false}` to the homeserver's global
    /// account data. Fails without changing local state if the homeserver
    /// cannot be reached or refuses the write.
    pub(super) async fn set_blocked_mention(&self, params: SetBlockedMentionParams) -> Result<()> {
        let trimmed = params.user_id.trim();
        let user_id = OwnedUserId::try_from(trimmed)
            .map_err(|_| BackendError::bad_request(format!("not a Matrix user ID: {trimmed}")))?;
        let event_type = event_type_for(user_id.as_str());

        let _write_guard = self.blocked_mentions.write_lock.lock().await;

        // Preserve any unknown fields already stored on this event.
        let mut object = self
            .client
            .account()
            .account_data_raw(GlobalAccountDataEventType::from(event_type.as_str()))
            .await
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Value>(raw.json().get()).ok())
            .and_then(|value| {
                value
                    .get("content")
                    .and_then(Value::as_object)
                    .or_else(|| value.as_object())
                    .cloned()
            })
            .unwrap_or_else(Map::new);
        object.insert("user_id".to_owned(), Value::String(user_id.to_string()));
        object.insert("blocked".to_owned(), Value::Bool(params.blocked));
        let content_value = Value::Object(object);
        let raw_content =
            serde_json::value::to_raw_value(&content_value).context("blocked mention content")?;

        self.client
            .account()
            .set_account_data_raw(
                GlobalAccountDataEventType::from(event_type.as_str()),
                Raw::from_json(raw_content),
            )
            .await
            .context("saving blocked mentions setting")?;

        let next = self.blocked_mentions.record_confirmed(
            event_type.clone(),
            user_id.to_string(),
            params.blocked,
        );
        self.publish_blocked_mentions(next);
        let _ = self
            .account_data_written
            .send((None, event_type, content_value));
        Ok(())
    }

    pub(super) async fn blocked_mentions_stream(&self, emitter: &Emitter) -> Result<()> {
        let mut rx = self.blocked_mentions.subscribe();
        let emit = |users: &BTreeSet<String>| {
            emitter.snap(&BlockedMentions {
                users: users.iter().cloned().collect(),
            });
        };
        let initial = rx.borrow_and_update().clone();
        emit(&initial);
        while rx.changed().await.is_ok() {
            let next = rx.borrow_and_update().clone();
            emit(&next);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn event_type_uses_sha256_of_exact_user_id() {
        let key = event_type_for("@alice:example.org");
        assert!(key.starts_with(TYPE_PREFIX));
        let suffix = key.strip_prefix(TYPE_PREFIX).unwrap();
        assert_eq!(suffix.len(), 64);
        assert!(is_valid_hash(suffix));
        // Deterministic and case-sensitive.
        assert_eq!(key, event_type_for("@alice:example.org"));
        assert_ne!(key, event_type_for("@Alice:example.org"));
    }

    #[test]
    fn parse_entry_validates_user_id_and_hash() {
        let key = event_type_for("@spammer:example.org");
        assert_eq!(
            parse_entry(
                &key,
                &json!({ "user_id": "@spammer:example.org", "blocked": true })
            ),
            Some(ParsedEntry::Known {
                user_id: "@spammer:example.org".to_owned(),
                blocked: true,
            })
        );
        assert_eq!(
            parse_entry(
                &key,
                &json!({ "user_id": "@spammer:example.org", "blocked": false })
            ),
            Some(ParsedEntry::Known {
                user_id: "@spammer:example.org".to_owned(),
                blocked: false,
            })
        );
        // Explicit off without user_id still clears by hash.
        assert_eq!(
            parse_entry(&key, &json!({ "blocked": false })),
            Some(ParsedEntry::OffByHash(user_hash("@spammer:example.org")))
        );
        // Mismatched hash is rejected.
        assert_eq!(
            parse_entry(
                &key,
                &json!({ "user_id": "@other:example.org", "blocked": true })
            ),
            None
        );
        // Invalid MXID is rejected.
        let bad_key = event_type_for("not-a-user");
        assert_eq!(
            parse_entry(
                &bad_key,
                &json!({ "user_id": "not-a-user", "blocked": true })
            ),
            None
        );
        // Blocked true without user_id is rejected.
        assert_eq!(parse_entry(&key, &json!({ "blocked": true })), None);
        // Unrelated type is ignored.
        assert_eq!(
            parse_entry("chat.dirac.other", &json!({ "blocked": true })),
            None
        );
    }

    #[test]
    fn store_guards_pending_write_against_stale_sync() {
        let store = BlockedMentionsStore::new(BTreeSet::new());
        let key = event_type_for("@spammer:example.org");
        store.record_confirmed(key.clone(), "@spammer:example.org".to_owned(), true);
        assert!(store.snapshot().contains("@spammer:example.org"));

        // An older sync carrying blocked=false does not immediately revert; it
        // flags a conflict for authoritative GET verification.
        let res = store.apply_sync(
            &key,
            &json!({ "user_id": "@spammer:example.org", "blocked": false }),
        );
        assert_eq!(res, Err(key.clone()));
        assert!(store.snapshot().contains("@spammer:example.org"));

        // Matching echo clears pending cleanly.
        let res = store.apply_sync(
            &key,
            &json!({ "user_id": "@spammer:example.org", "blocked": true }),
        );
        assert_eq!(res, Ok(None));

        // Subsequent remote unblock applies immediately.
        let res = store.apply_sync(
            &key,
            &json!({ "user_id": "@spammer:example.org", "blocked": false }),
        );
        assert!(matches!(res, Ok(Some(set)) if !set.contains("@spammer:example.org")));
        assert!(!store.snapshot().contains("@spammer:example.org"));
    }
}
