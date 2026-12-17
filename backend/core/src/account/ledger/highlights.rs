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
    config::RequestConfig,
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
/// The longest a whole lookup, every page of it, may take.
const LOOKUP_AT_MOST: Duration = Duration::from_secs(10);
/// One request of a lookup: not tried again by the SDK.
const REQUEST_AT_MOST: Duration = Duration::from_secs(8);
/// How often a lookup is tried for the same state of a room.
const TRIES: u32 = 3;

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
    /// Rooms currently asking for attribution, with the key of their state
    /// (`Highlights::attribution`).
    wanted: HashMap<OwnedRoomId, u64>,
    /// The last answer for each room, with the key of the state it answered.
    /// It holds for that state only.
    answers: HashMap<OwnedRoomId, (u64, Vec<HighlightEntry>)>,
    /// Lookups that failed for a room's state: the key and how often.
    failed: HashMap<OwnedRoomId, (u64, u32)>,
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
            answers: HashMap::new(),
            failed: HashMap::new(),
            last_fetch: None,
            backoff: Duration::ZERO,
            next_try: None,
        }
    }
}

/// What a count may make of a room's unexplained highlights.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Attribution {
    /// The homeserver's list for the room as it is now.
    Answered(Vec<HighlightEntry>),
    /// Asked for, and no lookup has failed since: the first answer is on
    /// its way, within `LOOKUP_AT_MOST` of being asked for and `BETWEEN`.
    Awaited,
    /// Nothing says whose they are: unsupported, failed, or given up.
    Unknown,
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

    /// What the room's unexplained highlights are, for the state `key`
    /// stands for (what reads the room and how many highlights nothing
    /// held explains), and asks for them where nothing says yet. Called
    /// only where the account blocks someone and the room has unexplained
    /// highlights; `cancel` where a count needs nothing.
    pub(crate) fn attribution(&self, room_id: &RoomId, key: u64) -> Attribution {
        let mut state = self.state.lock().unwrap();
        if state.unsupported {
            return Attribution::Unknown;
        }
        if let Some((answered, entries)) = state.answers.get(room_id)
            && *answered == key
        {
            return Attribution::Answered(entries.clone());
        }
        let tries = match state.failed.get(room_id) {
            Some((failed, tries)) if *failed == key => *tries,
            _ => 0,
        };
        if tries >= TRIES {
            // Given up for this state: a change in the room asks again.
            state.wanted.remove(room_id);
            return Attribution::Unknown;
        }
        let changed = state.wanted.insert(room_id.to_owned(), key) != Some(key);
        // During a backoff an answer may be a minute away: nothing waits.
        let awaited = tries == 0 && state.next_try.is_none();
        drop(state);
        if changed {
            self.wake.notify_one();
        }
        if awaited {
            Attribution::Awaited
        } else {
            Attribution::Unknown
        }
    }

    /// The room's count needs no lookup (nothing unexplained, or nobody
    /// blocked): what it asked for is no longer wanted.
    pub(crate) fn cancel(&self, room_id: &RoomId) {
        let mut state = self.state.lock().unwrap();
        state.wanted.remove(room_id);
        state.answers.remove(room_id);
        state.failed.remove(room_id);
    }

    /// Forgets a left room.
    pub(crate) fn forget(&self, room_id: &RoomId) {
        self.cancel(room_id);
    }

    /// Tests: runs one highlight lookup immediately and stores its results.
    #[cfg(test)]
    pub(crate) async fn fetch_now(&self, client: &Client) {
        let batch = self.state.lock().unwrap().wanted.clone();
        let outcome = fetch_highlights(client).await;
        drop(self.take(batch, outcome));
    }

    /// Tests: the rooms asking for a lookup.
    #[cfg(test)]
    pub(crate) fn wanted(&self) -> Vec<OwnedRoomId> {
        self.state.lock().unwrap().wanted.keys().cloned().collect()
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
            let batch = self.state.lock().unwrap().wanted.clone();
            if batch.is_empty() {
                continue;
            }
            let outcome = {
                let fetch = std::pin::pin!(fetch_highlights(client));
                let deadline = std::pin::pin!(sleep(LOOKUP_AT_MOST));
                match futures_util::future::select(fetch, deadline).await {
                    futures_util::future::Either::Left((outcome, _)) => outcome,
                    futures_util::future::Either::Right(_) => {
                        tracing::debug!("the highlight lookup took too long");
                        FetchOutcome::Failed
                    }
                }
            };
            for room_id in self.take(batch, outcome) {
                let _ = self.arrived.send(room_id);
            }
        }
    }

    /// Takes in a lookup's outcome: an answer for the rooms of `batch`,
    /// asked for before it started (one asked for since, or for another
    /// state since, is looked up again); a failure or no list for every
    /// room asking now. Gives the rooms to count again.
    fn take(&self, batch: HashMap<OwnedRoomId, u64>, outcome: FetchOutcome) -> Vec<OwnedRoomId> {
        let mut state = self.state.lock().unwrap();
        let mut woken: Vec<OwnedRoomId> = batch.keys().cloned().collect();
        match outcome {
            FetchOutcome::Ok(mut by_room) => {
                state.last_fetch = Some(Instant::now());
                state.backoff = Duration::ZERO;
                state.next_try = None;
                for (room_id, key) in batch {
                    if state.wanted.get(&room_id) == Some(&key) {
                        state.wanted.remove(&room_id);
                    }
                    let entries = by_room.remove(&room_id).unwrap_or_default();
                    state.failed.remove(&room_id);
                    state.answers.insert(room_id, (key, entries));
                }
            }
            FetchOutcome::Unsupported => {
                state.unsupported = true;
                woken.extend(state.wanted.drain().map(|(room_id, _)| room_id));
                state.answers.clear();
                state.failed.clear();
            }
            FetchOutcome::Failed => {
                state.last_fetch = Some(Instant::now());
                state.backoff = if state.backoff.is_zero() {
                    Duration::from_secs(5)
                } else {
                    (state.backoff * 2).min(BACKOFF_AT_MOST)
                };
                state.next_try = Some(Instant::now() + state.backoff);
                // Every room waiting now shows what it has: also one that
                // asked while the lookup ran.
                let asking: Vec<(OwnedRoomId, u64)> = state.wanted.drain().collect();
                for (room_id, key) in asking {
                    let tries = match state.failed.get(&room_id) {
                        Some((failed, tries)) if *failed == key => tries + 1,
                        _ => 1,
                    };
                    state.failed.insert(room_id.clone(), (key, tries));
                    // Tried again after the backoff, a few times at most.
                    if tries < TRIES {
                        state.wanted.insert(room_id.clone(), key);
                    }
                    woken.push(room_id);
                }
            }
        }
        woken.sort();
        woken.dedup();
        woken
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

        let config = RequestConfig::short_retry()
            .disable_retry()
            .timeout(REQUEST_AT_MOST);
        let response = match client.send(request).with_request_config(config).await {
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
            // Only a row the push rules made a highlight: a homeserver that
            // ignores `only=highlight` lists ordinary messages too.
            if !item.actions.iter().any(|action| action.is_highlight()) {
                continue;
            }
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
    /// homeserver has no list; and an answer holds for the state it
    /// answered only.
    #[test]
    fn highlights_wait_only_for_a_first_answer() {
        use matrix_sdk::ruma::owned_room_id;
        let room = owned_room_id!("!r:example.org");
        let highlights = Highlights::default();
        assert_eq!(highlights.attribution(&room, 1), Attribution::Awaited);
        let batch = highlights.state.lock().unwrap().wanted.clone();
        let entries = vec![entry("$x", "@noisy:example.org", 1, None)];
        let woken = highlights.take(
            batch,
            FetchOutcome::Ok([(room.clone(), entries.clone())].into()),
        );
        assert_eq!(woken, std::slice::from_ref(&room));
        assert_eq!(
            highlights.attribution(&room, 1),
            Attribution::Answered(entries),
            "answered"
        );
        assert_eq!(
            highlights.attribution(&room, 2),
            Attribution::Awaited,
            "another state: the answer is not for it"
        );
        let batch = highlights.state.lock().unwrap().wanted.clone();
        highlights.take(batch, FetchOutcome::Unsupported);
        assert_eq!(
            highlights.attribution(&room, 2),
            Attribution::Unknown,
            "no list on this homeserver"
        );
    }

    /// Finding 3: a room that asks while a lookup runs is not in what the
    /// lookup asked for; a 404 or a failure releases it all the same, and
    /// it is counted again.
    #[test]
    fn a_room_asking_while_a_lookup_runs_is_released_when_it_fails() {
        use matrix_sdk::ruma::owned_room_id;
        let (a, b) = (
            owned_room_id!("!a:example.org"),
            owned_room_id!("!b:example.org"),
        );
        for outcome in [FetchOutcome::Unsupported, FetchOutcome::Failed] {
            let highlights = Highlights::default();
            assert_eq!(highlights.attribution(&a, 1), Attribution::Awaited);
            // The lookup starts with A's question; B asks while it runs.
            let batch = highlights.state.lock().unwrap().wanted.clone();
            assert_eq!(highlights.attribution(&b, 7), Attribution::Awaited);
            let woken = highlights.take(batch, outcome);
            assert_eq!(woken, [a.clone(), b.clone()], "both are counted again");
            assert_eq!(highlights.attribution(&b, 7), Attribution::Unknown);
        }
    }

    /// Finding 4: a failing lookup releases what waits at once, is tried
    /// again a few times for the same state of a room and then given up
    /// until the room changes, and a room whose count needs none no longer
    /// asks.
    #[test]
    fn a_failing_lookup_releases_counts_and_gives_up() {
        use matrix_sdk::ruma::owned_room_id;
        let room = owned_room_id!("!r:example.org");
        let highlights = Highlights::default();
        assert_eq!(highlights.attribution(&room, 1), Attribution::Awaited);
        for tried in 1..=TRIES {
            assert_eq!(highlights.wanted(), std::slice::from_ref(&room));
            let batch = highlights.state.lock().unwrap().wanted.clone();
            highlights.take(batch, FetchOutcome::Failed);
            // Asked again after the backoff, until the last try.
            assert_eq!(highlights.wanted().is_empty(), tried == TRIES, "{tried}");
            assert_eq!(highlights.attribution(&room, 1), Attribution::Unknown);
        }
        assert!(highlights.wanted().is_empty(), "given up for this state");
        assert_eq!(highlights.attribution(&room, 1), Attribution::Unknown);
        assert!(highlights.wanted().is_empty(), "and not asked again");
        // The room changed: asked again, and shown while the backoff runs.
        assert_eq!(highlights.attribution(&room, 2), Attribution::Unknown);
        assert_eq!(highlights.wanted(), std::slice::from_ref(&room));
        // Read, or nobody blocked any more: no longer asked.
        highlights.cancel(&room);
        assert!(highlights.wanted().is_empty());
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
