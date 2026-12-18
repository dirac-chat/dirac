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
    time::Duration,
};

use dirac_protocol::{
    BackendError,
    notifications::{BlockedMentions, SetBlockedMentionParams},
};
use futures_util::{FutureExt as _, future::Shared};
use matrix_sdk::{
    Client,
    config::RequestConfig,
    executor::spawn,
    ruma::{
        OwnedUserId, UserId,
        api::client::config::get_global_account_data,
        events::{AnyGlobalAccountDataEvent, GlobalAccountDataEventType},
        serde::Raw,
        time::Instant,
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum ParsedEntry {
    /// Entry with a validated `user_id` matching the type's hash suffix.
    Known { user_id: String, blocked: bool },
    /// Explicit off (`{"blocked": false}`) without `user_id`: removes any user
    /// whose hash matches `suffix`.
    OffByHash(String),
}

impl ParsedEntry {
    fn blocked(&self) -> bool {
        matches!(self, Self::Known { blocked: true, .. })
    }
}

/// Parses the content of one global account-data event of `event_type`.
/// Returns `None` for unrelated event types or malformed/mismatched entries:
/// a `user_id` that is there but is no valid ID of this key says nothing,
/// not even an off.
pub(crate) fn parse_entry(event_type: &str, content: &Value) -> Option<ParsedEntry> {
    let suffix = event_type.strip_prefix(TYPE_PREFIX)?;
    if !is_valid_hash(suffix) {
        return None;
    }
    let blocked = content.get("blocked").and_then(Value::as_bool)?;
    match content.get("user_id") {
        Some(Value::String(user_id)) => {
            if OwnedUserId::try_from(user_id.as_str()).is_err() || user_hash(user_id) != suffix {
                return None;
            }
            Some(ParsedEntry::Known {
                user_id: user_id.clone(),
                blocked,
            })
        }
        Some(_) => None,
        None if !blocked => Some(ParsedEntry::OffByHash(suffix.to_owned())),
        None => None,
    }
}

/// Parses raw event content of `event_type`.
fn parse_raw<T>(event_type: &str, raw: &Raw<T>) -> Option<ParsedEntry> {
    let content = serde_json::from_str::<Value>(raw.json().get()).ok()?;
    parse_entry(event_type, &content)
}

/// The type of a raw global account-data event, read without the rest of it.
fn type_of(raw: &Raw<AnyGlobalAccountDataEvent>) -> Option<String> {
    raw.get_field::<String>("type").ok().flatten()
}

/// The content of a raw global account-data event of ours: only parsed for
/// the types of this list.
fn entry_of(raw: &Raw<AnyGlobalAccountDataEvent>) -> Option<(String, ParsedEntry)> {
    let event_type = type_of(raw)?;
    if !event_type.starts_with(TYPE_PREFIX) {
        return None;
    }
    let content = raw.get_field::<Value>("content").ok().flatten()?;
    let entry = parse_entry(&event_type, &content)?;
    Some((event_type, entry))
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
/// Only the type of each event is read; the content only of ours.
pub(crate) async fn load_stored(client: &Client) -> Stored {
    let mut users = BTreeSet::new();
    let Ok(events) = client.state_store().get_account_data_events().await else {
        return Stored { users, any: false };
    };
    let any = !events.is_empty();
    for raw in &events {
        if let Some((_, entry)) = entry_of(raw) {
            apply_parsed(&mut users, entry);
        }
    }
    Stored { users, any }
}

/// How long a fresh sign-in waits at most for the account's data before its
/// counts show mentions all the same: a homeserver that sent none would
/// otherwise hold them back for good.
const KNOWN_AT_THE_LATEST: Duration = Duration::from_secs(10);

/// How a push decides whether the sender of what it tells is blocked from
/// mentioning the account (`notice_by`).
#[derive(Clone, Debug)]
pub(crate) struct ForPush {
    /// The push's own small sync brought the account's global account data
    /// as it is now (the SDK says so from within that sync): what its client
    /// holds decides, and no entry is no block.
    pub current: bool,
    /// By when the push must be done with: a lookup ends well before.
    pub deadline: Instant,
    /// What the push found out before, when it judges its event again (a
    /// kept event read again, then the retry of what that told): asked once.
    pub lookups: Option<Lookups>,
}

/// What one push finds out of the settings it needs, by key: each lookup
/// shared from the moment it is sent, so that everything judging the push's
/// event (a kept event read again, a replay) asks once and goes by the one
/// answer. `Some` what decided, `None` asked without an answer. A later
/// small sync that brings the account's data replaces it.
#[derive(Clone, Default)]
pub(crate) struct Lookups(Arc<Mutex<HashMap<String, Lookup>>>);

/// A lookup under way or done. It runs in a task of its own: whoever stops
/// waiting for it leaves it to the others.
type Lookup = Shared<matrix_sdk::BoxFuture<'static, Option<bool>>>;

impl std::fmt::Debug for Lookups {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let keys = self.0.lock().unwrap().keys().cloned().collect::<Vec<_>>();
        f.debug_tuple("Lookups").field(&keys).finish()
    }
}

impl Lookups {
    /// The lookup of `event_type`, the one under way or done, else the one
    /// `start` sends now.
    fn shared(&self, event_type: &str, start: impl FnOnce() -> Lookup) -> Lookup {
        self.0
            .lock()
            .unwrap()
            .entry(event_type.to_owned())
            .or_insert_with(start)
            .clone()
    }

    fn set(&self, event_type: &str, found: Option<bool>) {
        let done: matrix_sdk::BoxFuture<'static, Option<bool>> =
            Box::pin(std::future::ready(found));
        self.0
            .lock()
            .unwrap()
            .insert(event_type.to_owned(), done.shared());
    }
}

/// How long a step of a push may wait, at most `cap`: never into what the
/// push keeps to tell what it decided (`LOOKUP_RESERVE`).
pub(crate) fn patience_before(deadline: Instant, cap: Duration) -> Duration {
    cap.min(
        deadline
            .saturating_duration_since(Instant::now())
            .saturating_sub(LOOKUP_RESERVE),
    )
}

#[cfg(test)]
tokio::task_local! {
    /// What a test sets as the most a step of a push may wait, in place of
    /// the short ones of the tests (`LOOKUP_PATIENCE`, the notifications'
    /// patience for devices): one that holds the homeserver's answer itself
    /// does not race a clock.
    pub(crate) static TEST_PATIENCE: Duration;
}

/// `cap`, or what a test set for the steps it runs (`TEST_PATIENCE`).
pub(crate) fn patience_cap(cap: Duration) -> Duration {
    #[cfg(test)]
    if let Ok(set) = TEST_PATIENCE.try_with(|set| *set) {
        return set;
    }
    cap
}

/// The longest a push asks the homeserver for one sender's setting.
#[cfg(not(test))]
const LOOKUP_PATIENCE: Duration = Duration::from_secs(3);
#[cfg(test)]
const LOOKUP_PATIENCE: Duration = Duration::from_millis(250);
/// What a push keeps of its time, after a lookup, to tell what it decided.
#[cfg(not(test))]
const LOOKUP_RESERVE: Duration = Duration::from_secs(2);
#[cfg(test)]
const LOOKUP_RESERVE: Duration = Duration::from_millis(200);

/// What `client`'s store holds for `event_type`: whether it blocks, for a
/// valid entry.
async fn stored_entry(client: &Client, event_type: &str) -> Option<bool> {
    let raw = client
        .account()
        .account_data_raw(GlobalAccountDataEventType::from(event_type))
        .await
        .ok()??;
    parse_raw(event_type, &raw).map(|entry| entry.blocked())
}

/// What the homeserver answered for one key.
#[derive(Debug, PartialEq, Eq)]
enum Looked {
    Entry(ParsedEntry),
    /// It has none: nobody of that key was ever blocked.
    Missing,
    /// No answer to go by: an error, a malformed entry, no time.
    Unknown,
}

/// Asks the homeserver once for `event_type`, without retries, and gives up
/// after `patience`.
async fn look_up(client: &Client, own: &UserId, event_type: &str, patience: Duration) -> Looked {
    if patience.is_zero() {
        return Looked::Unknown;
    }
    let request = get_global_account_data::v3::Request::new(
        own.to_owned(),
        GlobalAccountDataEventType::from(event_type),
    );
    let sent = client
        .send(request)
        .with_request_config(RequestConfig::new().no_replay().timeout(patience));
    match matrix_sdk::timeout::timeout(sent.into_future(), patience).await {
        Ok(Ok(response)) => match parse_raw(event_type, &response.account_data) {
            Some(entry) => Looked::Entry(entry),
            None => Looked::Unknown,
        },
        Ok(Err(error))
            if error
                .as_client_api_error()
                .is_some_and(|e| e.status_code.as_u16() == 404) =>
        {
            Looked::Missing
        }
        Ok(Err(_)) | Err(_) => Looked::Unknown,
    }
}

/// What the homeserver says of `event_type`: `Some` whether it blocks, `None`
/// without an answer (`look_up`).
async fn ask(client: &Client, own: &UserId, event_type: &str, patience: Duration) -> Option<bool> {
    match look_up(client, own, event_type, patience).await {
        Looked::Entry(entry) => Some(entry.blocked()),
        Looked::Missing => Some(false),
        Looked::Unknown => None,
    }
}

/// Whether `sender` is blocked from mentioning the account, for a push whose
/// outcome depends on it. `rules_from` is the client whose account data the
/// push goes by (its notification client after its small sync, or this
/// device's); `last_known`, what this device's rules say.
///
/// Without its small sync's account data, the push asks the homeserver once,
/// briefly and within what is left of its time, and not again for the same
/// push; failing that, the setting last known here decides.
pub(crate) async fn blocked_for_push(
    rules_from: &Client,
    own_user_id: &UserId,
    sender: &UserId,
    last_known: bool,
    push: &ForPush,
) -> bool {
    let event_type = event_type_for(sender.as_str());
    let stored = stored_entry(rules_from, &event_type).await;
    if push.current {
        let blocked = stored.unwrap_or(false);
        if let Some(lookups) = &push.lookups {
            lookups.set(&event_type, Some(blocked));
        }
        return blocked;
    }
    let patience = patience_before(push.deadline, patience_cap(LOOKUP_PATIENCE));
    let found = match &push.lookups {
        Some(lookups) => {
            let lookup = lookups.shared(&event_type, || {
                let (client, own, event_type) = (
                    rules_from.clone(),
                    own_user_id.to_owned(),
                    event_type.clone(),
                );
                let sent = spawn(async move { ask(&client, &own, &event_type, patience).await });
                let lookup: matrix_sdk::BoxFuture<'static, Option<bool>> =
                    Box::pin(async move { sent.await.ok().flatten() });
                lookup.shared()
            });
            // One sent by a push with more time left than this one's is
            // waited for no longer than this one could have.
            match lookup.peek() {
                Some(found) => *found,
                None => matrix_sdk::timeout::timeout(lookup, patience)
                    .await
                    .ok()
                    .flatten(),
            }
        }
        None => ask(rules_from, own_user_id, &event_type, patience).await,
    };
    found.unwrap_or_else(|| stored.unwrap_or(last_known))
}

/// A write of this device the homeserver confirmed, whose sync echo has not
/// come yet.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Pending {
    blocked: bool,
    /// Which write of this device it is: a later one replaces it.
    write: u64,
}

/// A sync that brought the opposite of a write still waiting for its echo:
/// an older sync, or another device's later write. Settled by asking the
/// homeserver (`settle_conflict`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Conflict {
    event_type: String,
    /// The write it disagrees with.
    write: u64,
    /// What the sync brought: what holds should the homeserver never answer.
    synced: ParsedEntry,
}

struct State {
    users: BTreeSet<String>,
    /// Writes this device confirmed on the homeserver whose sync echo has not
    /// yet arrived, keyed by event type. Guards against an older in-flight sync
    /// response temporarily reverting a just-confirmed write.
    pending: HashMap<String, Pending>,
    /// Writes of this device sent and not answered yet, keyed by event type:
    /// what a sync brought for that key meanwhile is kept for the answer.
    in_flight: HashMap<String, InFlight>,
    /// Counts this device's writes.
    writes: u64,
}

/// A write of this device on its way: numbered before it is sent.
#[derive(Clone, Debug)]
struct InFlight {
    write: u64,
    /// The last a sync brought for its key while it was on its way, the
    /// same value or not.
    synced: Option<ParsedEntry>,
}

/// Account-owned blocked-mentions state, kept current by sync and local writes.
pub(crate) struct BlockedMentionsStore {
    /// Every change is published under it, so that a later set never goes
    /// out before an earlier one.
    state: Mutex<State>,
    write_lock: AsyncMutex<()>,
    tx: watch::Sender<Arc<BTreeSet<String>>>,
}

/// How often a conflict is asked about before what the sync brought holds.
const SETTLE_TRIES: u32 = 6;
/// The wait before the first retry; doubled each time.
const SETTLE_BACKOFF: Duration = Duration::from_secs(if cfg!(test) { 0 } else { 2 });

impl BlockedMentionsStore {
    pub(crate) fn new(initial: BTreeSet<String>) -> Self {
        let shared = Arc::new(initial.clone());
        let (tx, _) = watch::channel(shared);
        Self {
            state: Mutex::new(State {
                users: initial,
                pending: HashMap::new(),
                in_flight: HashMap::new(),
                writes: 0,
            }),
            write_lock: AsyncMutex::new(()),
            tx,
        }
    }

    /// The set as last published.
    pub(crate) fn current(&self) -> Arc<BTreeSet<String>> {
        self.tx.borrow().clone()
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<Arc<BTreeSet<String>>> {
        self.tx.subscribe()
    }

    /// Publishes `state.users`; called with the state locked.
    fn publish(&self, state: &State) {
        self.tx.send_replace(Arc::new(state.users.clone()));
    }

    /// Applies an event arriving from sync. Returns whether the effective set
    /// changed, or the conflict when the event disagrees with a local write
    /// still waiting for its sync echo (`settle_conflict`).
    fn apply_sync(&self, event_type: &str, content: &Value) -> std::result::Result<bool, Conflict> {
        let Some(entry) = parse_entry(event_type, content) else {
            return Ok(false);
        };
        let mut state = self.state.lock().unwrap();
        if let Some(in_flight) = state.in_flight.get_mut(event_type) {
            in_flight.synced = Some(entry.clone());
        }
        if let Some(pending) = state.pending.get(event_type).copied() {
            if entry.blocked() == pending.blocked {
                state.pending.remove(event_type);
                return Ok(false);
            }
            // Might be an older in-flight sync from before our PUT, or a real
            // opposite write from another device right after ours: settled by
            // asking the homeserver.
            return Err(Conflict {
                event_type: event_type.to_owned(),
                write: pending.write,
                synced: entry,
            });
        }
        if !apply_parsed(&mut state.users, entry) {
            return Ok(false);
        }
        self.publish(&state);
        Ok(true)
    }

    /// Settles `conflict` by what the homeserver answered (`None`: it has no
    /// such entry). Nothing changes when a later write of this device took
    /// the place of the one in conflict, or its echo came meanwhile: that is
    /// newer than the answer. Returns whether the set changed.
    fn apply_authoritative(&self, conflict: &Conflict, answer: Option<ParsedEntry>) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.pending.get(&conflict.event_type).map(|p| p.write) != Some(conflict.write) {
            return false;
        }
        state.pending.remove(&conflict.event_type);
        let entry = match answer {
            Some(entry) => entry,
            None => match conflict.event_type.strip_prefix(TYPE_PREFIX) {
                Some(suffix) => ParsedEntry::OffByHash(suffix.to_owned()),
                None => return false,
            },
        };
        if !apply_parsed(&mut state.users, entry) {
            return false;
        }
        self.publish(&state);
        true
    }

    /// The homeserver could not be asked about `conflict` in time: what the
    /// sync brought holds, unless a later write of this device or its echo
    /// settled it meanwhile. No device keeps waiting for an echo that a
    /// homeserver which merged the two writes never sends.
    fn give_up(&self, conflict: &Conflict) -> bool {
        let mut state = self.state.lock().unwrap();
        if state.pending.get(&conflict.event_type).map(|p| p.write) != Some(conflict.write) {
            return false;
        }
        state.pending.remove(&conflict.event_type);
        if !apply_parsed(&mut state.users, conflict.synced.clone()) {
            return false;
        }
        self.publish(&state);
        true
    }

    /// Whether `conflict` still waits to be settled.
    fn unsettled(&self, conflict: &Conflict) -> bool {
        let state = self.state.lock().unwrap();
        state.pending.get(&conflict.event_type).map(|p| p.write) == Some(conflict.write)
    }

    /// Takes in the entries a state store holds, as on a fresh sign-in once
    /// its first sync's account data is stored: those a local write since
    /// turned off stay off.
    fn absorb_stored(&self, stored: BTreeSet<String>) {
        let mut state = self.state.lock().unwrap();
        for user_id in stored {
            let turned_off = state
                .pending
                .get(&event_type_for(&user_id))
                .is_some_and(|p| !p.blocked);
            if !turned_off {
                state.users.insert(user_id);
            }
        }
        self.publish(&state);
    }

    /// Numbers a write of this device before it is sent; nothing is
    /// published until the homeserver confirms it (`finish_write`).
    fn begin_write(&self, event_type: &str) -> u64 {
        let mut state = self.state.lock().unwrap();
        state.writes += 1;
        let write = state.writes;
        state.in_flight.insert(
            event_type.to_owned(),
            InFlight {
                write,
                synced: None,
            },
        );
        write
    }

    /// The write was refused or never answered: what syncs brought
    /// meanwhile holds, as they applied it.
    fn abandon_write(&self, event_type: &str, write: u64) {
        let mut state = self.state.lock().unwrap();
        if state.in_flight.get(event_type).map(|f| f.write) == Some(write) {
            state.in_flight.remove(event_type);
        }
    }

    /// Records a write the homeserver confirmed. A sync that brought the
    /// same value while it was on its way was its echo; one that brought
    /// the opposite may be older or another device's later write, and is
    /// returned as the conflict to settle (`settle_conflict`).
    fn finish_write(
        &self,
        event_type: String,
        user_id: String,
        blocked: bool,
        write: u64,
    ) -> Option<Conflict> {
        let mut state = self.state.lock().unwrap();
        let synced = match state.in_flight.get(&event_type) {
            Some(in_flight) if in_flight.write == write => {
                state.in_flight.remove(&event_type).and_then(|f| f.synced)
            }
            _ => None,
        };
        if blocked {
            state.users.insert(user_id);
        } else {
            state.users.remove(&user_id);
        }
        let conflict = match synced {
            Some(entry) if entry.blocked() == blocked => {
                // Its echo came first: nothing more to wait for.
                state.pending.remove(&event_type);
                None
            }
            Some(entry) => {
                state
                    .pending
                    .insert(event_type.clone(), Pending { blocked, write });
                Some(Conflict {
                    event_type,
                    write,
                    synced: entry,
                })
            }
            None => {
                state.pending.insert(event_type, Pending { blocked, write });
                None
            }
        };
        self.publish(&state);
        conflict
    }

    /// Records a write confirmed by the homeserver, sent with nothing on
    /// its way meanwhile.
    #[cfg(test)]
    fn record_confirmed(&self, event_type: String, user_id: String, blocked: bool) {
        let write = self.begin_write(&event_type);
        let _ = self.finish_write(event_type, user_id, blocked, write);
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
        // Raw: the SDK does not parse every event of the account's data for
        // it, nor does this, past the type of those not of the list.
        self.client
            .add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
                let weak = weak.clone();
                async move {
                    let Some(active) = weak.upgrade() else {
                        return;
                    };
                    // The first account data of a fresh sign-in: the sync
                    // that brought it is stored whole, list and all.
                    active.know_blocked_mentions().await;
                    let Some(event_type) = type_of(&raw) else {
                        return;
                    };
                    if !event_type.starts_with(TYPE_PREFIX) {
                        return;
                    }
                    let Some(content) = raw.get_field::<Value>("content").ok().flatten() else {
                        return;
                    };
                    match active.blocked_mentions.apply_sync(&event_type, &content) {
                        Ok(true) => active.publish_blocked_mentions(),
                        Ok(false) => {}
                        Err(conflict) => {
                            let active = active.clone();
                            spawn(async move { active.settle_conflict(conflict).await });
                        }
                    }
                }
            });
    }

    /// Asks the homeserver what holds for a key a sync and a write of this
    /// device disagree on, a few times at growing intervals while it fails;
    /// after that, what the sync brought holds.
    async fn settle_conflict(self: Arc<Self>, conflict: Conflict) {
        let mut backoff = SETTLE_BACKOFF;
        for attempt in 0..SETTLE_TRIES {
            if attempt > 0 {
                matrix_sdk::sleep::sleep(backoff).await;
                backoff *= 2;
            }
            if !self.blocked_mentions.unsettled(&conflict) {
                return;
            }
            let request = get_global_account_data::v3::Request::new(
                self.user_id.clone(),
                GlobalAccountDataEventType::from(conflict.event_type.as_str()),
            );
            let answer = match self
                .client
                .send(request)
                .with_request_config(RequestConfig::short_retry())
                .await
            {
                Ok(response) => match parse_raw(&conflict.event_type, &response.account_data) {
                    Some(entry) => Some(entry),
                    // Malformed: says nothing of anyone; asked again.
                    None => continue,
                },
                Err(error)
                    if error
                        .as_client_api_error()
                        .is_some_and(|e| e.status_code.as_u16() == 404) =>
                {
                    None
                }
                Err(_) => continue,
            };
            if self.blocked_mentions.apply_authoritative(&conflict, answer) {
                self.publish_blocked_mentions();
            }
            return;
        }
        if self.blocked_mentions.give_up(&conflict) {
            self.publish_blocked_mentions();
        }
    }

    /// Once on a fresh sign-in: takes in the list as the store holds it and
    /// has the rules say it is the account's, which counts every room again.
    async fn know_blocked_mentions(&self) {
        if self.unread_rules.borrow().blocked_known() {
            return;
        }
        let stored = load_stored(&self.client).await;
        self.blocked_mentions.absorb_stored(stored.users);
        let mut guard = self.rules_lock.lock().unwrap();
        let current = self.unread_rules.borrow().clone();
        if current.blocked_known() {
            return;
        }
        if **current.blocked_mentions() == *self.blocked_mentions.current() {
            // The same list: the rules, and the counts made by them, stay.
            current.confirm_blocked_known();
            return;
        }
        self.unread_rules.send_replace(Arc::new(
            current.with_blocked_mentions(self.blocked_mentions.current()),
        ));
        *guard += 1;
    }

    /// Publishes the blocked-mentions set as it is now into `unread_rules`
    /// without altering this device's local `UnreadRules`. Always the set as
    /// it is when the rules are locked: a caller that comes late publishes
    /// nothing older than what went out before it.
    pub(super) fn publish_blocked_mentions(&self) {
        let mut guard = self.rules_lock.lock().unwrap();
        let blocked = self.blocked_mentions.current();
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
    pub(super) async fn set_blocked_mention(
        self: &Arc<Self>,
        params: SetBlockedMentionParams,
    ) -> Result<()> {
        let trimmed = params.user_id.trim();
        let user_id = OwnedUserId::try_from(trimmed)
            .map_err(|_| BackendError::bad_request(format!("not a Matrix user ID: {trimmed}")))?;
        let event_type = event_type_for(user_id.as_str());

        let _write_guard = self.blocked_mentions.write_lock.lock().await;

        // Preserve any unknown fields already stored on this event: the
        // store gives its content.
        let mut object = self
            .client
            .account()
            .account_data_raw(GlobalAccountDataEventType::from(event_type.as_str()))
            .await
            .ok()
            .flatten()
            .and_then(|raw| serde_json::from_str::<Map<String, Value>>(raw.json().get()).ok())
            .unwrap_or_default();
        object.insert("user_id".to_owned(), Value::String(user_id.to_string()));
        object.insert("blocked".to_owned(), Value::Bool(params.blocked));
        let content_value = Value::Object(object);
        let raw_content =
            serde_json::value::to_raw_value(&content_value).context("blocked mention content")?;

        // Numbered before it goes out: a sync for this key while it is on
        // its way is kept for its answer.
        let write = self.blocked_mentions.begin_write(&event_type);
        if let Err(error) = self
            .client
            .account()
            .set_account_data_raw(
                GlobalAccountDataEventType::from(event_type.as_str()),
                Raw::from_json(raw_content),
            )
            .await
        {
            self.blocked_mentions.abandon_write(&event_type, write);
            return Err(error).context("saving blocked mentions setting");
        }

        let conflict = self.blocked_mentions.finish_write(
            event_type.clone(),
            user_id.to_string(),
            params.blocked,
            write,
        );
        self.publish_blocked_mentions();
        if let Some(conflict) = conflict {
            let active = self.clone();
            spawn(async move { active.settle_conflict(conflict).await });
        }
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
    fn a_user_id_that_is_there_but_invalid_says_nothing() {
        let key = event_type_for("@spammer:example.org");
        // Not a string: no off by hash, which would clear a real block.
        for user_id in [
            json!(5),
            json!(null),
            json!({}),
            json!(["@spammer:example.org"]),
        ] {
            assert_eq!(
                parse_entry(&key, &json!({ "user_id": user_id, "blocked": false })),
                None,
                "{user_id}"
            );
        }
    }

    #[test]
    fn content_is_read_as_the_store_gives_it() {
        // The SDK gives an event's content: a field of it named `content`
        // is only an unknown field.
        let key = event_type_for("@spammer:example.org");
        let raw: Raw<Value> = Raw::new(&json!({
            "user_id": "@spammer:example.org", "blocked": true, "content": {},
        }))
        .unwrap();
        assert_eq!(
            parse_raw(&key, &raw),
            Some(ParsedEntry::Known {
                user_id: "@spammer:example.org".to_owned(),
                blocked: true,
            })
        );
    }

    #[test]
    fn only_entries_of_the_list_are_parsed() {
        let key = event_type_for("@spammer:example.org");
        let ours: Raw<AnyGlobalAccountDataEvent> = Raw::from_json_string(
            json!({ "type": key, "content": { "user_id": "@spammer:example.org", "blocked": true } })
                .to_string(),
        )
        .unwrap();
        assert_eq!(
            entry_of(&ours).map(|(_, entry)| entry.blocked()),
            Some(true)
        );
        let other: Raw<AnyGlobalAccountDataEvent> = Raw::from_json_string(
            json!({ "type": "m.direct", "content": { "@a:example.org": ["!r:example.org"] } })
                .to_string(),
        )
        .unwrap();
        assert_eq!(entry_of(&other), None);
    }

    fn entry(blocked: bool) -> Value {
        json!({ "user_id": "@spammer:example.org", "blocked": blocked })
    }

    /// Another device undid this device's block, and the sync saying so
    /// came while the block's own write was on its way: the answer of the
    /// write does not wait for an echo that will never come, it asks what
    /// holds; and a write whose echo came first waits for nothing.
    #[test]
    fn a_sync_while_the_write_is_on_its_way_is_kept_for_its_answer() {
        let user = "@spammer:example.org".to_owned();
        let store = BlockedMentionsStore::new(BTreeSet::new());
        let key = event_type_for(&user);
        let write = store.begin_write(&key);
        // Nothing published before the homeserver answers.
        assert!(!store.current().contains(&user));
        assert_eq!(store.apply_sync(&key, &entry(true)), Ok(true));
        assert_eq!(store.apply_sync(&key, &entry(false)), Ok(true));
        let conflict = store
            .finish_write(key.clone(), user.clone(), true, write)
            .expect("the opposite sync is asked about");
        assert!(store.unsettled(&conflict));
        // The homeserver says the other device's unblock holds.
        assert!(store.apply_authoritative(
            &conflict,
            Some(ParsedEntry::Known {
                user_id: user.clone(),
                blocked: false,
            })
        ));
        assert!(!store.current().contains(&user));

        // The echo first, then the answer: settled, and a later unblock
        // from elsewhere applies at once.
        let write = store.begin_write(&key);
        assert_eq!(store.apply_sync(&key, &entry(true)), Ok(true));
        assert!(
            store
                .finish_write(key.clone(), user.clone(), true, write)
                .is_none()
        );
        assert!(store.current().contains(&user));
        assert_eq!(store.apply_sync(&key, &entry(false)), Ok(true));
        assert!(!store.current().contains(&user));

        // A write refused: what the sync brought holds.
        let write = store.begin_write(&key);
        assert_eq!(store.apply_sync(&key, &entry(true)), Ok(true));
        store.abandon_write(&key, write);
        assert!(store.current().contains(&user));
        assert_eq!(store.apply_sync(&key, &entry(false)), Ok(true));
    }

    #[test]
    fn store_guards_pending_write_against_stale_sync() {
        let store = BlockedMentionsStore::new(BTreeSet::new());
        let key = event_type_for("@spammer:example.org");
        store.record_confirmed(key.clone(), "@spammer:example.org".to_owned(), true);
        assert!(store.current().contains("@spammer:example.org"));

        // An older sync carrying blocked=false does not immediately revert; it
        // flags a conflict to settle by asking the homeserver.
        let conflict = store.apply_sync(&key, &entry(false)).unwrap_err();
        assert_eq!(conflict.event_type, key);
        assert!(store.current().contains("@spammer:example.org"));

        // Matching echo clears pending cleanly, and the conflict with it.
        assert_eq!(store.apply_sync(&key, &entry(true)), Ok(false));
        assert!(!store.unsettled(&conflict));

        // Subsequent remote unblock applies immediately.
        assert_eq!(store.apply_sync(&key, &entry(false)), Ok(true));
        assert!(!store.current().contains("@spammer:example.org"));
    }

    /// An answer read before a later write of this device arrives after it:
    /// the later write stands.
    #[test]
    fn an_answer_older_than_a_later_write_is_dropped() {
        let store = BlockedMentionsStore::new(BTreeSet::new());
        let key = event_type_for("@spammer:example.org");
        let user = "@spammer:example.org".to_owned();
        store.record_confirmed(key.clone(), user.clone(), true);
        let conflict = store.apply_sync(&key, &entry(false)).unwrap_err();
        // Meanwhile: unblocked and blocked again here.
        store.record_confirmed(key.clone(), user.clone(), false);
        store.record_confirmed(key.clone(), user.clone(), true);
        // The answer to the first conflict says unblocked, as it was then.
        let answer = parse_entry(&key, &entry(false));
        assert!(!store.apply_authoritative(&conflict, answer));
        assert!(store.current().contains(&user), "the later block was lost");
        // Its echo still comes, and settles it.
        assert_eq!(store.apply_sync(&key, &entry(true)), Ok(false));
        assert!(store.state.lock().unwrap().pending.is_empty());
    }

    /// A homeserver that merged two opposite writes sends one echo, the
    /// other device's; the homeserver cannot be asked: what the sync brought
    /// holds once asking is given up, and nothing waits for an echo for good.
    #[test]
    fn a_conflict_that_cannot_be_asked_about_ends_with_what_the_sync_brought() {
        let store = BlockedMentionsStore::new(BTreeSet::new());
        let key = event_type_for("@spammer:example.org");
        let user = "@spammer:example.org".to_owned();
        store.record_confirmed(key.clone(), user.clone(), true);
        let conflict = store.apply_sync(&key, &entry(false)).unwrap_err();
        assert!(store.unsettled(&conflict));
        assert!(store.give_up(&conflict));
        assert!(!store.current().contains(&user));
        assert!(store.state.lock().unwrap().pending.is_empty());
        // Later syncs apply as they come.
        assert_eq!(store.apply_sync(&key, &entry(true)), Ok(true));
        assert!(store.current().contains(&user));
    }

    /// The task that settles a conflict asks a few times, then lets the
    /// sync's value hold, against a homeserver that fails each time.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_failing_homeserver_never_leaves_a_write_waiting_for_good() {
        let key = event_type_for("@spammer:example.org");
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let (account, active, dir, _) = crate::account::auth::tests::signed_in({
            let asked = asked.clone();
            move |request| {
                (request.method == "GET"
                    && request
                        .path
                        .contains("/account_data/chat.dirac.blocked_mentions.v1."))
                .then(|| {
                    asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    (400, json!({ "errcode": "M_UNKNOWN", "error": "not now" }))
                })
            }
        })
        .await;
        let user = "@spammer:example.org".to_owned();
        active
            .blocked_mentions
            .record_confirmed(key.clone(), user.clone(), true);
        active.publish_blocked_mentions();
        let conflict = active
            .blocked_mentions
            .apply_sync(&key, &entry(false))
            .unwrap_err();
        active.clone().settle_conflict(conflict).await;
        assert!(asked.load(std::sync::atomic::Ordering::SeqCst) >= 1);
        assert!(!active.blocked_mentions.current().contains(&user));
        assert!(!active.rules().is_mention_blocked(&user));
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The rules always get the newest set, whoever publishes last.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_rules_never_go_back_to_an_older_set() {
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|_| None).await;
        let store = &active.blocked_mentions;
        let first = "@first:example.org".to_owned();
        let second = "@second:example.org".to_owned();
        store.record_confirmed(event_type_for(&first), first.clone(), true);
        store.record_confirmed(event_type_for(&second), second.clone(), true);
        // The later change published first; the earlier one's caller after.
        active.publish_blocked_mentions();
        active.publish_blocked_mentions();
        let rules = active.rules();
        assert!(rules.is_mention_blocked(&first) && rules.is_mention_blocked(&second));
        assert_eq!(*store.subscribe().borrow().clone(), [first, second].into());
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push whose small sync did not bring the account's data asks the
    /// homeserver once and briefly, and a homeserver that does not answer
    /// leaves the last known setting to decide, well within the push's time.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stalled_lookup_ends_within_the_push_s_time() {
        let sender = matrix_sdk::ruma::user_id!("@writer:example.org");
        // The homeserver answers no lookup while the test runs.
        let (stalled, stall) = std::sync::mpsc::channel::<()>();
        let stall = Mutex::new(stall);
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |request| {
            (request.method == "GET"
                && request
                    .path
                    .contains("/account_data/chat.dirac.blocked_mentions.v1."))
            .then(|| {
                let _ = stall.lock().unwrap().recv();
                (404, json!({ "errcode": "M_NOT_FOUND", "error": "none" }))
            })
        })
        .await;
        // Time enough for both lookups, however slowly this runs: each ends
        // with its patience, not with the push's time.
        let started = Instant::now();
        let deadline = started + Duration::from_secs(60);
        let push = ForPush {
            current: false,
            deadline,
            lookups: None,
        };
        for last_known in [false, true] {
            let blocked =
                blocked_for_push(&active.client, &active.user_id, sender, last_known, &push).await;
            assert_eq!(blocked, last_known);
        }
        assert!(Instant::now() < deadline, "{:?}", started.elapsed());
        // At most once each, without retries. Whether a lookup reached the
        // homeserver before its patience ran out depends on how busy the
        // machine is; that one is sent at all, the tests below show.
        assert!(lookups_asked(&log) <= 2, "asked once each, without retries");
        // Nearly out of time: not asked at all.
        let late = ForPush {
            current: false,
            deadline: Instant::now() + Duration::from_millis(100),
            lookups: None,
        };
        assert!(blocked_for_push(&active.client, &active.user_id, sender, true, &late).await);
        assert!(lookups_asked(&log) <= 2);
        drop(stalled);
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Waits for the homeserver to tell that a lookup reached it.
    async fn reached_in_time(reached: &mut tokio::sync::mpsc::UnboundedReceiver<()>) {
        tokio::time::timeout(Duration::from_secs(30), reached.recv())
            .await
            .expect("the lookup was sent")
            .expect("the homeserver is there");
    }

    fn lookups_asked(log: &crate::account::fake::Log) -> usize {
        log.lock()
            .unwrap()
            .iter()
            .filter(|line| {
                line.starts_with("GET ")
                    && line.contains("/account_data/chat.dirac.blocked_mentions.v1.")
            })
            .count()
    }

    /// Connections renewed while a push's lookup waits for its answer (the
    /// device changed networks, or nothing was heard for a while): the
    /// lookup is not sent again over the new ones. It is asked once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lookup_is_sent_once_across_renewed_connections() {
        let sender = matrix_sdk::ruma::user_id!("@writer:example.org");
        // The homeserver holds its answer to the first lookup until the
        // connections are renewed. One sent again would be answered at once,
        // and differently: before the first answer could decide.
        let (reached, mut first_reached) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let held = Mutex::new(Some(released));
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |request| {
            (request.method == "GET"
                && request
                    .path
                    .contains("/account_data/chat.dirac.blocked_mentions.v1."))
            .then(|| {
                let Some(released) = held.lock().unwrap().take() else {
                    return (
                        200,
                        json!({ "user_id": "@writer:example.org", "blocked": false }),
                    );
                };
                let _ = reached.send(());
                // Also let go when the test ends without releasing it.
                let _ = released.recv();
                (
                    200,
                    json!({ "user_id": "@writer:example.org", "blocked": true }),
                )
            })
        })
        .await;
        TEST_PATIENCE
            .scope(Duration::from_secs(30), async {
                let push = ForPush {
                    current: false,
                    deadline: Instant::now() + Duration::from_secs(60),
                    lookups: None,
                };
                let asking =
                    blocked_for_push(&active.client, &active.user_id, sender, false, &push);
                let renewing = async {
                    reached_in_time(&mut first_reached).await;
                    assert!(active.client.http_client().renew_if_silent(Duration::ZERO));
                    release.send(()).unwrap();
                };
                let (blocked, ()) = tokio::join!(asking, renewing);
                assert!(blocked, "the answer on the first connection decides");
            })
            .await;
        // One sent again would have reached the homeserver before any
        // answer was taken.
        assert_eq!(
            lookups_asked(&log),
            1,
            "sent again over the new connections"
        );
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push whose event is judged twice at once (a kept event read again
    /// in the background, and a replay of the same event): the setting is
    /// asked for once, while the first lookup is still under way, and both go
    /// by its answer. One that stops waiting leaves the lookup to the other.
    /// Another event's push asks for itself.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_lookup_under_way_is_shared_by_the_push_s_judgements() {
        let sender = matrix_sdk::ruma::user_id!("@writer:example.org");
        // The homeserver holds each answer until the test lets it go.
        let (reached, mut lookup_reached) = tokio::sync::mpsc::unbounded_channel::<()>();
        let (release, released) = std::sync::mpsc::channel::<()>();
        let released = Mutex::new(released);
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(move |request| {
            (request.method == "GET"
                && request
                    .path
                    .contains("/account_data/chat.dirac.blocked_mentions.v1."))
            .then(|| {
                let _ = reached.send(());
                // Also let go when the test ends without releasing it.
                let _ = released.lock().unwrap().recv();
                (
                    200,
                    json!({ "user_id": "@writer:example.org", "blocked": true }),
                )
            })
        })
        .await;
        TEST_PATIENCE
            .scope(Duration::from_secs(30), async {
                let push = ForPush {
                    current: false,
                    deadline: Instant::now() + Duration::from_secs(60),
                    lookups: Some(Lookups::default()),
                };
                let first = blocked_for_push(&active.client, &active.user_id, sender, false, &push);
                let second =
                    blocked_for_push(&active.client, &active.user_id, sender, false, &push);
                let answering = async {
                    reached_in_time(&mut lookup_reached).await;
                    release.send(()).unwrap();
                };
                let (first, second, ()) = tokio::join!(first, second, answering);
                assert!(first && second);
                // Each one sent would have reached the homeserver before
                // its answer was taken.
                assert_eq!(lookups_asked(&log), 1);

                // The first judgement of another event's push stops waiting
                // once its lookup is sent; the second still gets its answer.
                let other = ForPush {
                    lookups: Some(Lookups::default()),
                    ..push.clone()
                };
                tokio::select! {
                    _ = blocked_for_push(&active.client, &active.user_id, sender, false, &other) => {
                        panic!("answered before the homeserver was let go");
                    }
                    () = reached_in_time(&mut lookup_reached) => {}
                }
                let second =
                    blocked_for_push(&active.client, &active.user_id, sender, false, &other);
                release.send(()).unwrap();
                assert!(second.await);
                assert_eq!(lookups_asked(&log), 2, "one for each event's push");
            })
            .await;

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// A push that judges its event twice (a kept event read again, then
    /// the retry of what that told) asks for the sender's setting once; a
    /// small sync that brought the account's data meanwhile goes before
    /// what was asked.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn one_push_asks_for_a_setting_once() {
        let sender = matrix_sdk::ruma::user_id!("@writer:example.org");
        let (account, active, dir, log) = crate::account::auth::tests::signed_in(|request| {
            (request.method == "GET"
                && request
                    .path
                    .contains("/account_data/chat.dirac.blocked_mentions.v1."))
            .then(|| {
                (
                    200,
                    json!({ "user_id": "@writer:example.org", "blocked": true }),
                )
            })
        })
        .await;
        TEST_PATIENCE
            .scope(Duration::from_secs(30), async {
                let mut push = ForPush {
                    current: false,
                    deadline: Instant::now() + Duration::from_secs(60),
                    lookups: Some(Lookups::default()),
                };
                for _ in 0..2 {
                    assert!(
                        blocked_for_push(&active.client, &active.user_id, sender, false, &push)
                            .await
                    );
                }
                assert_eq!(lookups_asked(&log), 1);
                // The small sync brought no entry: not blocked any more, and
                // the next judgement of the push goes by that.
                push.current = true;
                assert!(
                    !blocked_for_push(&active.client, &active.user_id, sender, true, &push).await
                );
                push.current = false;
                assert!(
                    !blocked_for_push(&active.client, &active.user_id, sender, true, &push).await
                );
                assert_eq!(lookups_asked(&log), 1);
            })
            .await;
        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
