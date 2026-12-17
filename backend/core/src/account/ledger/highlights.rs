//! Attributed highlight lookup for mentions in messages not loaded.
//!
//! When the account has a nonempty blocked-mentions list and a room has
//! unexplained highlights (from messages older than what this device holds, or
//! still sealed), the homeserver's notification list
//! (`GET /_matrix/client/v3/notifications?only=highlight`) can tell who sent
//! those highlights.
//!
//! Only called when both conditions hold: nonempty blocked list AND
//! unexplained highlights > 0. Never called when the block list is empty.
//! If the homeserver does not support `/notifications` (404 / M_UNRECOGNIZED,
//! e.g. Continuwuity) or cannot attribute an event (e.g. encrypted/older than
//! the page cap), the badge is kept unchanged so a real mention by someone
//! else is never hidden.

use std::{
    collections::{HashMap, HashSet},
    sync::Mutex,
    time::Duration,
};

use matrix_sdk::{
    Client,
    ruma::{
        OwnedEventId, OwnedRoomId, RoomId, api::client::push::get_notifications, time::Instant,
    },
    sleep::sleep,
};
use serde_json::Value;
use tokio::sync::{Notify, broadcast};

use crate::account::unread::{Rules, listed_redacted};

/// How many pages of `/notifications?only=highlight` one refresh reads at most.
const MAX_PAGES: usize = 5;
/// How many items each page asks for.
const PAGE_LIMIT: u32 = 100;
/// Short coalescing window so multiple rooms waking together share one lookup.
const GATHER: Duration = Duration::from_millis(250);
/// Minimum interval between refreshes when no room has a new unexplained count.
const BETWEEN: Duration = Duration::from_secs(5);
/// Maximum backoff after failed lookups.
const BACKOFF_AT_MOST: Duration = Duration::from_secs(60);

/// One unread highlight event from the homeserver's notification list.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HighlightEntry {
    pub event_id: OwnedEventId,
    pub sender: String,
    pub ts: u64,
    pub root: Option<OwnedEventId>,
}

/// Inputs to `count_blocked_unexplained` for one room scope.
pub(crate) struct AttributionContext<'a> {
    pub rules: &'a Rules,
    pub scope: Option<&'a OwnedEventId>,
    pub split: bool,
    pub server_read: &'a HashSet<OwnedEventId>,
    pub held_all: &'a HashSet<OwnedEventId>,
    pub held_sealed: &'a HashSet<OwnedEventId>,
    pub receipt_ts: Option<u64>,
}

/// Counts how many of the `unexplained` newest unheld unread highlights in
/// `ctx.scope` are positively attributed to blocked senders in `ctx.rules`.
///
/// - `entries`: newest-first unread, unredacted highlight entries for the room.
/// - `unexplained`: server highlight count not accounted for by held decrypted events.
pub(crate) fn count_blocked_unexplained(
    entries: &[HighlightEntry],
    unexplained: u32,
    ctx: &AttributionContext<'_>,
) -> u32 {
    if unexplained == 0 || !ctx.rules.has_blocked_mentions() {
        return 0;
    }
    let mut seen = HashSet::new();
    let mut taken = 0u32;
    let mut blocked = 0u32;
    for entry in entries {
        if taken >= unexplained {
            break;
        }
        if ctx.split && entry.root.as_ref() != ctx.scope {
            continue;
        }
        if !ctx.split && ctx.scope.is_some() {
            continue;
        }
        if !seen.insert(&entry.event_id) {
            continue;
        }
        if ctx.server_read.contains(&entry.event_id) {
            continue;
        }
        // If held in memory and NOT an unread sealed event, it is either
        // already read/redacted or already accounted for in known_main/threads.
        if ctx.held_all.contains(&entry.event_id) && !ctx.held_sealed.contains(&entry.event_id) {
            continue;
        }
        if let Some(ts) = ctx.receipt_ts
            && entry.ts <= ts
        {
            continue;
        }
        taken += 1;
        if ctx.rules.is_mention_blocked(&entry.sender) {
            blocked += 1;
        }
    }
    blocked
}

struct State {
    /// Homeserver returned 404 / M_UNRECOGNIZED for `/notifications`: never ask again.
    unsupported: bool,
    /// Rooms currently asking for attribution, with their unexplained-state fingerprint.
    wanted: HashMap<OwnedRoomId, u64>,
    /// Last fingerprint satisfied by a completed lookup for each room.
    fetched: HashMap<OwnedRoomId, u64>,
    /// Unread, unredacted highlight entries by room, newest first.
    entries: HashMap<OwnedRoomId, Vec<HighlightEntry>>,
    /// When the last lookup completed.
    last_fetch: Option<Instant>,
    /// Backoff after a failed lookup.
    backoff: Duration,
    next_try: Option<Instant>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            unsupported: false,
            wanted: HashMap::new(),
            fetched: HashMap::new(),
            entries: HashMap::new(),
            last_fetch: None,
            backoff: Duration::ZERO,
            next_try: None,
        }
    }
}

/// Account-wide highlight lookup, shared by `Book` and driven by `drive`.
pub(crate) struct Highlights {
    state: Mutex<State>,
    wake: Notify,
    arrived: broadcast::Sender<OwnedRoomId>,
}

impl Default for Highlights {
    fn default() -> Self {
        Self {
            state: Mutex::default(),
            wake: Notify::new(),
            arrived: broadcast::channel(256).0,
        }
    }
}

impl Highlights {
    pub(crate) fn arrived(&self) -> broadcast::Receiver<OwnedRoomId> {
        self.arrived.subscribe()
    }

    /// Requests attribution for `room_id` under `fingerprint` (when the block
    /// list is nonempty and the room has unexplained highlights). Does nothing
    /// when already satisfied for this fingerprint or when unsupported.
    pub(crate) fn want(&self, room_id: &RoomId, fingerprint: u64) {
        let mut state = self.state.lock().unwrap();
        if state.unsupported {
            return;
        }
        if state.fetched.get(room_id) == Some(&fingerprint) {
            return;
        }
        let changed = state.wanted.insert(room_id.to_owned(), fingerprint) != Some(fingerprint);
        drop(state);
        if changed {
            self.wake.notify_one();
        }
    }

    /// Whether the room's unexplained highlights wait for their first answer
    /// under `fingerprint`: asked for, not answered, and no lookup failed
    /// meanwhile. A count holds them back until then, so that a mention by a
    /// blocked person never shows only to go once the answer is in; after a
    /// failure, or where the homeserver has no list, they show.
    pub(crate) fn awaited(&self, room_id: &RoomId, fingerprint: u64) -> bool {
        let state = self.state.lock().unwrap();
        !state.unsupported
            && state.next_try.is_none()
            && state.wanted.get(room_id) == Some(&fingerprint)
            && state.fetched.get(room_id) != Some(&fingerprint)
    }

    /// The cached unread highlight entries for `room_id`, if a lookup has run.
    pub(crate) fn entries_for(&self, room_id: &RoomId) -> Option<Vec<HighlightEntry>> {
        let state = self.state.lock().unwrap();
        if state.unsupported {
            return None;
        }
        state.entries.get(room_id).cloned()
    }

    /// Forgets a left room's cached entries.
    pub(crate) fn forget(&self, room_id: &RoomId) {
        let mut state = self.state.lock().unwrap();
        state.wanted.remove(room_id);
        state.fetched.remove(room_id);
        state.entries.remove(room_id);
    }

    /// Tests: runs one highlight lookup immediately and stores its results.
    #[cfg(test)]
    pub(crate) async fn fetch_now(&self, client: &Client) {
        match fetch_highlights(client).await {
            FetchOutcome::Ok(by_room) => {
                let mut state = self.state.lock().unwrap();
                // Answered for what was asked, as `run` records it.
                let wanted: Vec<_> = state.wanted.drain().collect();
                state.fetched.extend(wanted);
                state.entries = by_room;
            }
            FetchOutcome::Unsupported => {
                let mut state = self.state.lock().unwrap();
                state.unsupported = true;
                state.wanted.clear();
            }
            FetchOutcome::Failed => {}
        }
    }

    /// Background runner driven alongside `Samples::run` in `ledger::drive`.
    pub(crate) async fn run(&self, client: &Client) {
        self.look_up(client).await;
        // The homeserver has no list: nothing more to look up. Never ends,
        // for the ledger counts beside it until the account stops.
        std::future::pending::<()>().await;
    }

    /// Looks up what is asked for until the homeserver turns out to have no
    /// notification list.
    async fn look_up(&self, client: &Client) {
        loop {
            let wait = {
                let state = self.state.lock().unwrap();
                if state.unsupported {
                    return;
                }
                if state.wanted.is_empty() {
                    None
                } else {
                    let now = Instant::now();
                    let until_try = state
                        .next_try
                        .map(|t| t.saturating_duration_since(now))
                        .unwrap_or(Duration::ZERO);
                    let until_between = state
                        .last_fetch
                        .map(|t| (t + BETWEEN).saturating_duration_since(now))
                        .unwrap_or(Duration::ZERO);
                    Some(until_try.max(until_between))
                }
            };
            match wait {
                None => {
                    self.wake.notified().await;
                    continue;
                }
                Some(delay) if !delay.is_zero() => {
                    tokio::select! {
                        () = sleep(delay) => {}
                        () = self.wake.notified() => {}
                    }
                    continue;
                }
                Some(_) => {}
            }
            sleep(GATHER).await;

            let batch: HashMap<OwnedRoomId, u64> = {
                let state = self.state.lock().unwrap();
                if state.unsupported || state.wanted.is_empty() {
                    continue;
                }
                state.wanted.clone()
            };

            match fetch_highlights(client).await {
                FetchOutcome::Ok(by_room) => {
                    let mut notify_rooms: Vec<OwnedRoomId> = Vec::new();
                    {
                        let mut state = self.state.lock().unwrap();
                        state.last_fetch = Some(Instant::now());
                        state.backoff = Duration::ZERO;
                        state.next_try = None;
                        for (room_id, fp) in &batch {
                            if state.wanted.get(room_id) == Some(fp) {
                                state.wanted.remove(room_id);
                            }
                            state.fetched.insert(room_id.clone(), *fp);
                            notify_rooms.push(room_id.clone());
                        }
                        // Also wake any other room whose highlight entries changed.
                        for (room_id, entries) in &by_room {
                            if state.entries.get(room_id) != Some(entries)
                                && !notify_rooms.contains(room_id)
                            {
                                notify_rooms.push(room_id.clone());
                            }
                        }
                        state.entries = by_room;
                    }
                    for room_id in notify_rooms {
                        let _ = self.arrived.send(room_id);
                    }
                }
                FetchOutcome::Unsupported => {
                    {
                        let mut state = self.state.lock().unwrap();
                        state.unsupported = true;
                        state.wanted.clear();
                    }
                    // Counted again: their highlights no longer wait.
                    for room_id in batch.into_keys() {
                        let _ = self.arrived.send(room_id);
                    }
                    return;
                }
                FetchOutcome::Failed => {
                    {
                        let mut state = self.state.lock().unwrap();
                        state.backoff = if state.backoff.is_zero() {
                            Duration::from_secs(5)
                        } else {
                            (state.backoff * 2).min(BACKOFF_AT_MOST)
                        };
                        state.next_try = Some(Instant::now() + state.backoff);
                    }
                    for room_id in batch.into_keys() {
                        let _ = self.arrived.send(room_id);
                    }
                }
            }
        }
    }
}

enum FetchOutcome {
    Ok(HashMap<OwnedRoomId, Vec<HighlightEntry>>),
    Unsupported,
    Failed,
}

async fn fetch_highlights(client: &Client) -> FetchOutcome {
    let mut by_room: HashMap<OwnedRoomId, Vec<HighlightEntry>> = HashMap::new();
    let mut seen: HashSet<OwnedEventId> = HashSet::new();
    let mut from: Option<String> = None;

    for _ in 0..MAX_PAGES {
        let mut request = get_notifications::v3::Request::new();
        request.only = Some("highlight".to_owned());
        request.limit = Some(PAGE_LIMIT.into());
        request.from = from.clone();

        let response = match client.send(request).await {
            Ok(response) => response,
            Err(error) => {
                let unsupported = error.as_client_api_error().is_some_and(|e| {
                    let code = e.status_code.as_u16();
                    code == 404
                        || matches!(
                            e.error_kind(),
                            Some(matrix_sdk::ruma::api::error::ErrorKind::Unrecognized)
                        )
                });
                if unsupported {
                    tracing::debug!("homeserver does not support /notifications highlight lookup");
                    return FetchOutcome::Unsupported;
                }
                tracing::debug!(%error, "could not read /notifications?only=highlight");
                return FetchOutcome::Failed;
            }
        };

        let mut any_unread = false;
        for item in response.notifications {
            if item.read {
                continue;
            }
            any_unread = true;
            let Ok(event) = serde_json::from_str::<Value>(item.event.json().get()) else {
                continue;
            };
            if listed_redacted(&event) {
                continue;
            }
            let Some(event_id) = event["event_id"]
                .as_str()
                .and_then(|id| OwnedEventId::try_from(id).ok())
            else {
                continue;
            };
            if !seen.insert(event_id.clone()) {
                continue;
            }
            let Some(sender) = event["sender"].as_str().map(str::to_owned) else {
                continue;
            };
            let ts = event["origin_server_ts"]
                .as_u64()
                .unwrap_or_else(|| u64::from(item.ts.get()));
            let relation = &event["content"]["m.relates_to"];
            let root = (relation["rel_type"] == "m.thread")
                .then(|| relation["event_id"].as_str())
                .flatten()
                .and_then(|id| OwnedEventId::try_from(id).ok());
            by_room
                .entry(item.room_id)
                .or_default()
                .push(HighlightEntry {
                    event_id,
                    sender,
                    ts,
                    root,
                });
        }

        let next = response.next_token.filter(|t| !t.is_empty());
        if next.is_none() || next == from || !any_unread {
            break;
        }
        from = next;
    }

    FetchOutcome::Ok(by_room)
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeSet, sync::Arc};

    use dirac_protocol::notifications::UnreadRules;
    use matrix_sdk::ruma::owned_event_id;

    use super::*;

    /// Unexplained highlights wait for the first answer only: not after a
    /// failed lookup, not once answered for that state, not where the
    /// homeserver has no list.
    #[test]
    fn highlights_wait_only_for_a_first_answer() {
        use matrix_sdk::ruma::owned_room_id;
        let room = owned_room_id!("!r:example.org");
        let highlights = Highlights::default();
        assert!(!highlights.awaited(&room, 1), "not asked for");
        highlights.want(&room, 1);
        assert!(highlights.awaited(&room, 1));
        assert!(!highlights.awaited(&room, 2), "another state");

        highlights.state.lock().unwrap().next_try = Some(Instant::now());
        assert!(!highlights.awaited(&room, 1), "a lookup failed");
        highlights.state.lock().unwrap().next_try = None;

        highlights
            .state
            .lock()
            .unwrap()
            .fetched
            .insert(room.clone(), 1);
        assert!(!highlights.awaited(&room, 1), "answered");

        highlights.want(&room, 3);
        assert!(highlights.awaited(&room, 3));
        highlights.state.lock().unwrap().unsupported = true;
        assert!(!highlights.awaited(&room, 3), "no list on this homeserver");
    }

    fn rules_blocking(users: &[&str]) -> Rules {
        let set: BTreeSet<String> = users.iter().map(|u| (*u).to_owned()).collect();
        Rules::new_with_blocked(UnreadRules::default(), Arc::new(set))
    }

    fn entry(id: &str, sender: &str, ts: u64, root: Option<&str>) -> HighlightEntry {
        HighlightEntry {
            event_id: OwnedEventId::try_from(id).unwrap(),
            sender: sender.to_owned(),
            ts,
            root: root.map(|r| OwnedEventId::try_from(r).unwrap()),
        }
    }

    fn ctx<'a>(
        rules: &'a Rules,
        scope: Option<&'a OwnedEventId>,
        split: bool,
        server_read: &'a HashSet<OwnedEventId>,
        held_all: &'a HashSet<OwnedEventId>,
        held_sealed: &'a HashSet<OwnedEventId>,
        receipt_ts: Option<u64>,
    ) -> AttributionContext<'a> {
        AttributionContext {
            rules,
            scope,
            split,
            server_read,
            held_all,
            held_sealed,
            receipt_ts,
        }
    }

    #[test]
    fn attributes_blocked_unloaded_highlights_and_keeps_others() {
        let rules = rules_blocking(&["@noisy:example.org"]);
        let entries = vec![
            entry("$y_new", "@friend:example.org", 300, None),
            entry("$x_gap", "@noisy:example.org", 200, None),
            entry("$x_old_stale", "@noisy:example.org", 100, None),
        ];
        let empty = HashSet::new();

        // Only 1 unexplained highlight (newest is Y): stale X below it must NOT hide Y's badge!
        assert_eq!(
            count_blocked_unexplained(
                &entries,
                1,
                &ctx(&rules, None, true, &empty, &empty, &empty, None)
            ),
            0
        );

        // 2 unexplained highlights (Y + X in the gap): subtracts 1 (X), keeps 1 (Y).
        assert_eq!(
            count_blocked_unexplained(
                &entries,
                2,
                &ctx(&rules, None, true, &empty, &empty, &empty, None)
            ),
            1
        );

        // If only X is in the gap, subtracts 1 (badge becomes 0).
        let x_only = vec![entry("$x_gap", "@noisy:example.org", 200, None)];
        assert_eq!(
            count_blocked_unexplained(
                &x_only,
                1,
                &ctx(&rules, None, true, &empty, &empty, &empty, None)
            ),
            1
        );

        // Already held and decrypted event is never double-subtracted.
        let held_all: HashSet<OwnedEventId> = [owned_event_id!("$x_gap")].into();
        assert_eq!(
            count_blocked_unexplained(
                &x_only,
                1,
                &ctx(&rules, None, true, &empty, &held_all, &empty, None)
            ),
            0
        );

        // Held but still sealed (encrypted) event IS subtracted because its
        // server highlight was not subtracted by known_main.
        let held_sealed: HashSet<OwnedEventId> = [owned_event_id!("$x_gap")].into();
        assert_eq!(
            count_blocked_unexplained(
                &x_only,
                1,
                &ctx(&rules, None, true, &empty, &held_all, &held_sealed, None),
            ),
            1
        );

        // Event at or before known receipt_ts is ignored.
        assert_eq!(
            count_blocked_unexplained(
                &x_only,
                1,
                &ctx(&rules, None, true, &empty, &empty, &empty, Some(200)),
            ),
            0
        );

        // Thread scoping: thread highlight only counts for its root when split=true.
        let root = owned_event_id!("$root");
        let thread_entries = vec![entry("$x_thread", "@noisy:example.org", 250, Some("$root"))];
        assert_eq!(
            count_blocked_unexplained(
                &thread_entries,
                1,
                &ctx(&rules, None, true, &empty, &empty, &empty, None),
            ),
            0
        );
        assert_eq!(
            count_blocked_unexplained(
                &thread_entries,
                1,
                &ctx(&rules, Some(&root), true, &empty, &empty, &empty, None),
            ),
            1
        );
        // When split=false (combined counts), thread entry counts in main scope.
        assert_eq!(
            count_blocked_unexplained(
                &thread_entries,
                1,
                &ctx(&rules, None, false, &empty, &empty, &empty, None),
            ),
            1
        );
    }

    #[test]
    fn empty_entries_or_empty_block_list_keeps_badge() {
        let rules = rules_blocking(&["@noisy:example.org"]);
        let empty = HashSet::new();
        assert_eq!(
            count_blocked_unexplained(
                &[],
                2,
                &ctx(&rules, None, true, &empty, &empty, &empty, None)
            ),
            0
        );
        let no_blocks = rules_blocking(&[]);
        let x_only = vec![entry("$x_gap", "@noisy:example.org", 200, None)];
        assert_eq!(
            count_blocked_unexplained(
                &x_only,
                1,
                &ctx(&no_blocks, None, true, &empty, &empty, &empty, None)
            ),
            0
        );
    }
}
