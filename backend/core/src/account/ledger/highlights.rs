//! Who sent the highlights of messages this device does not hold.
//!
//! Where the account blocks someone from mentioning it and a room has
//! highlights nothing held explains (messages older than what this device
//! holds, or still sealed), the homeserver's list of notifications
//! (`GET /_matrix/client/v3/notifications?only=highlight`) can tell whose
//! they are.
//!
//! A count is only ever lowered on proof, and never waits: the highlights
//! show as the homeserver counts them until an answer for the room as it
//! is accounts for every one of them (`proven_blocked`). An answer that
//! cannot, a failed lookup, or a homeserver without the list (404 or
//! M_UNRECOGNIZED, as on Continuwuity) leaves the count as it is.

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

/// How many pages of `/notifications?only=highlight` one lookup reads at
/// most: a list longer than that proves nothing.
const MAX_PAGES: usize = 5;
/// How many items each page asks for.
const PAGE_LIMIT: u32 = 100;
/// Short coalescing window so multiple rooms waking together share one lookup.
#[cfg(not(test))]
const GATHER: Duration = Duration::from_millis(250);
#[cfg(test)]
const GATHER: Duration = Duration::from_millis(20);
/// Minimum interval between lookups.
#[cfg(not(test))]
const BETWEEN: Duration = Duration::from_secs(5);
#[cfg(test)]
const BETWEEN: Duration = Duration::from_millis(80);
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

/// Inputs to `proven_blocked` for one scope of a room.
pub(crate) struct AttributionContext<'a> {
    pub rules: &'a Rules,
    /// The thread, or the main timeline (`None`).
    pub scope: Option<&'a OwnedEventId>,
    /// Whether the room's threads are counted apart from its main timeline.
    pub split: bool,
    /// Rows read as far as this device knows: on the homeserver's list of
    /// what was read, or named by a receipt here or of the sample counted.
    pub read: &'a HashSet<OwnedEventId>,
    /// Every event the counts take in, and those of them still sealed.
    pub held_all: &'a HashSet<OwnedEventId>,
    pub held_sealed: &'a HashSet<OwnedEventId>,
}

/// How many of a scope's `unexplained` highlights are a blocked person's,
/// where the homeserver's list accounts for exactly them: its rows in the
/// scope that are not held here (or held still sealed) and not read number
/// `unexplained`, neither fewer nor more. Anything else proves nothing.
///
/// `entries` are the room's unread rows with a highlight action, redacted
/// ones left out, from a list read to its end.
pub(crate) fn proven_blocked(
    entries: &[HighlightEntry],
    unexplained: u32,
    ctx: &AttributionContext<'_>,
) -> Option<u32> {
    let mut seen = HashSet::new();
    let mut rows = 0u32;
    let mut blocked = 0u32;
    for entry in entries {
        let in_scope = if ctx.split {
            entry.root.as_ref() == ctx.scope
        } else {
            ctx.scope.is_none()
        };
        if !in_scope || !seen.insert(&entry.event_id) || ctx.read.contains(&entry.event_id) {
            continue;
        }
        if ctx.held_all.contains(&entry.event_id) && !ctx.held_sealed.contains(&entry.event_id) {
            continue;
        }
        rows += 1;
        if ctx.rules.is_mention_blocked(&entry.sender) {
            blocked += 1;
        }
    }
    (rows == unexplained).then_some(blocked)
}

/// A room's question, for one generation of its state.
struct Ask {
    /// New for every state asked about, and after a cancellation: an
    /// answer to an older one is dropped.
    generation: u64,
    key: u64,
    /// The answer: the room's rows, or `None` where the list was cut off.
    answer: Option<Option<Vec<HighlightEntry>>>,
    /// Still to be looked up.
    wanted: bool,
    /// Lookups that failed for it.
    tries: u32,
}

#[derive(Default)]
struct State {
    /// Homeserver returned 404 / M_UNRECOGNIZED for `/notifications`: never ask again.
    unsupported: bool,
    rooms: HashMap<OwnedRoomId, Ask>,
    generations: u64,
    /// When the last lookup completed.
    last_fetch: Option<Instant>,
    /// Backoff after a failed lookup.
    backoff: Duration,
    next_try: Option<Instant>,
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

    /// The homeserver's rows for the room in the state `key` stands for
    /// (what reads the room, how many highlights nothing held explains, the
    /// last gap), where it gave them for that state; asks for them where
    /// it did not yet. Called only where the account blocks someone and
    /// the room has unexplained highlights; `cancel` where a count needs
    /// nothing.
    pub(crate) fn attribution(&self, room_id: &RoomId, key: u64) -> Option<Vec<HighlightEntry>> {
        let mut state = self.state.lock().unwrap();
        if state.unsupported {
            return None;
        }
        if let Some(ask) = state.rooms.get(room_id)
            && ask.key == key
        {
            return ask.answer.clone().flatten();
        }
        state.generations += 1;
        let generation = state.generations;
        state.rooms.insert(
            room_id.to_owned(),
            Ask {
                generation,
                key,
                answer: None,
                wanted: true,
                tries: 0,
            },
        );
        drop(state);
        self.wake.notify_one();
        None
    }

    /// The room's count needs no lookup (nothing unexplained, or nobody
    /// blocked): what it asked, and any answer, go.
    pub(crate) fn cancel(&self, room_id: &RoomId) {
        self.state.lock().unwrap().rooms.remove(room_id);
    }

    /// Forgets a left room.
    pub(crate) fn forget(&self, room_id: &RoomId) {
        self.cancel(room_id);
    }

    /// The rooms to look up now, with the generation each asks for.
    fn batch(&self) -> Vec<(OwnedRoomId, u64)> {
        let state = self.state.lock().unwrap();
        state
            .rooms
            .iter()
            .filter(|(_, ask)| ask.wanted)
            .map(|(room_id, ask)| (room_id.clone(), ask.generation))
            .collect()
    }

    /// Tests: runs one highlight lookup immediately and stores its results.
    #[cfg(test)]
    pub(crate) async fn fetch_now(&self, client: &Client) {
        let batch = self.batch();
        let outcome = fetch_highlights(client).await;
        drop(self.take(batch, outcome));
    }

    /// Tests: the rooms asking for a lookup.
    #[cfg(test)]
    pub(crate) fn wanted(&self) -> Vec<OwnedRoomId> {
        self.batch()
            .into_iter()
            .map(|(room_id, _)| room_id)
            .collect()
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
                if state.rooms.values().any(|ask| ask.wanted) {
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
                } else {
                    None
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
            let batch = self.batch();
            if batch.is_empty() {
                continue;
            }
            let started = Instant::now();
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
            let failed = matches!(outcome, FetchOutcome::Failed);
            for room_id in self.take(batch, outcome) {
                let _ = self.arrived.send(room_id);
            }
            if failed {
                // The homeserver may still be at work on it: not asked again
                // before as long has passed as the lookup ran.
                let now = Instant::now();
                let ran = now + now.saturating_duration_since(started);
                let mut state = self.state.lock().unwrap();
                state.next_try = state.next_try.max(Some(ran));
            }
        }
    }

    /// Takes in a lookup's outcome for the rooms of `batch`, each for the
    /// generation it asked about: a room asking about another since, or
    /// no longer asking, takes nothing of it. Gives the rooms answered, to
    /// count again; nothing else changes a count.
    fn take(&self, batch: Vec<(OwnedRoomId, u64)>, outcome: FetchOutcome) -> Vec<OwnedRoomId> {
        let mut state = self.state.lock().unwrap();
        let mut answered = Vec::new();
        match outcome {
            FetchOutcome::Ok {
                mut by_room,
                complete,
            } => {
                state.last_fetch = Some(Instant::now());
                state.backoff = Duration::ZERO;
                state.next_try = None;
                for (room_id, generation) in batch {
                    let Some(ask) = state.rooms.get_mut(&room_id) else {
                        continue;
                    };
                    if ask.generation != generation {
                        continue;
                    }
                    let rows = by_room.remove(&room_id).unwrap_or_default();
                    ask.answer = Some(complete.then_some(rows));
                    ask.wanted = false;
                    answered.push(room_id);
                }
            }
            FetchOutcome::Unsupported => {
                state.unsupported = true;
                state.rooms.clear();
            }
            FetchOutcome::Failed => {
                state.last_fetch = Some(Instant::now());
                state.backoff = if state.backoff.is_zero() {
                    Duration::from_secs(5)
                } else {
                    (state.backoff * 2).min(BACKOFF_AT_MOST)
                };
                state.next_try = Some(Instant::now() + state.backoff);
                for (room_id, generation) in batch {
                    if let Some(ask) = state.rooms.get_mut(&room_id)
                        && ask.generation == generation
                    {
                        // Tried again after the backoff, a few times at most.
                        ask.tries += 1;
                        ask.wanted = ask.tries < TRIES;
                    }
                }
            }
        }
        answered
    }
}

enum FetchOutcome {
    /// The rows of each room; `complete` where the list was read to its end.
    Ok {
        by_room: HashMap<OwnedRoomId, Vec<HighlightEntry>>,
        complete: bool,
    },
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

        for item in response.notifications {
            if item.read {
                continue;
            }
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

        match response.next_token.filter(|t| !t.is_empty()) {
            None => {
                return FetchOutcome::Ok {
                    by_room,
                    complete: true,
                };
            }
            Some(next) if Some(&next) == from.as_ref() => break,
            next => from = next,
        }
    }

    // Cut off: what it lists proves nothing.
    FetchOutcome::Ok {
        by_room,
        complete: false,
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::BTreeSet, sync::Arc};

    use dirac_protocol::notifications::UnreadRules;
    use matrix_sdk::ruma::{owned_event_id, owned_room_id};

    use super::*;

    fn ok(rows: Vec<HighlightEntry>, room: &RoomId, complete: bool) -> FetchOutcome {
        FetchOutcome::Ok {
            by_room: [(room.to_owned(), rows)].into(),
            complete,
        }
    }

    /// Nothing waits for an answer; one is taken only for the generation it
    /// was asked for, and holds for that state only.
    #[test]
    fn an_answer_holds_for_the_generation_it_was_asked_for() {
        let room = owned_room_id!("!r:example.org");
        let highlights = Highlights::default();
        let rows = vec![entry("$x", "@noisy:example.org", 1, None)];
        assert_eq!(highlights.attribution(&room, 1), None, "shown meanwhile");
        let batch = highlights.batch();
        let woken = highlights.take(batch, ok(rows.clone(), &room, true));
        assert_eq!(woken, std::slice::from_ref(&room));
        assert_eq!(highlights.attribution(&room, 1), Some(rows.clone()));
        assert!(highlights.wanted().is_empty());
        // Another state: the answer goes, and it is asked again.
        assert_eq!(highlights.attribution(&room, 2), None);
        assert_eq!(highlights.wanted(), std::slice::from_ref(&room));
        // Back to the first state: a new generation, not the old answer.
        assert_eq!(highlights.attribution(&room, 1), None);

        // An answer arriving after a cancellation, or after the room asked
        // about another state, even the same one again, is dropped.
        let batch = highlights.batch();
        highlights.cancel(&room);
        assert_eq!(highlights.attribution(&room, 1), None);
        assert!(
            highlights
                .take(batch, ok(rows.clone(), &room, true))
                .is_empty()
        );
        assert_eq!(highlights.attribution(&room, 1), None);
        assert_eq!(highlights.wanted(), std::slice::from_ref(&room));
        let batch = highlights.batch();
        assert_eq!(highlights.attribution(&room, 3), None);
        assert!(highlights.take(batch, ok(rows, &room, true)).is_empty());
        assert_eq!(highlights.attribution(&room, 3), None);
    }

    /// A list cut off proves nothing, and is not asked again for that
    /// state; a homeserver without one is never asked again.
    #[test]
    fn a_cut_off_list_or_none_proves_nothing() {
        let room = owned_room_id!("!r:example.org");
        let highlights = Highlights::default();
        highlights.attribution(&room, 1);
        let batch = highlights.batch();
        let rows = vec![entry("$x", "@noisy:example.org", 1, None)];
        highlights.take(batch, ok(rows, &room, false));
        assert_eq!(highlights.attribution(&room, 1), None);
        assert!(highlights.wanted().is_empty());

        highlights.attribution(&room, 2);
        let batch = highlights.batch();
        assert!(highlights.take(batch, FetchOutcome::Unsupported).is_empty());
        assert_eq!(highlights.attribution(&room, 3), None);
        assert!(highlights.wanted().is_empty());
    }

    /// A failing lookup is tried again for the same state a few times, then
    /// no more until the room changes; nothing waits meanwhile.
    #[test]
    fn a_failing_lookup_gives_up() {
        let room = owned_room_id!("!r:example.org");
        let highlights = Highlights::default();
        assert_eq!(highlights.attribution(&room, 1), None);
        for tried in 1..=TRIES {
            assert_eq!(highlights.wanted(), std::slice::from_ref(&room));
            let batch = highlights.batch();
            assert!(highlights.take(batch, FetchOutcome::Failed).is_empty());
            assert_eq!(highlights.wanted().is_empty(), tried == TRIES, "{tried}");
            assert_eq!(highlights.attribution(&room, 1), None);
        }
        assert!(highlights.wanted().is_empty(), "given up for this state");
        assert_eq!(highlights.attribution(&room, 2), None);
        assert_eq!(highlights.wanted(), std::slice::from_ref(&room));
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
        read: &'a HashSet<OwnedEventId>,
        held_all: &'a HashSet<OwnedEventId>,
        held_sealed: &'a HashSet<OwnedEventId>,
    ) -> AttributionContext<'a> {
        AttributionContext {
            rules,
            scope,
            split,
            read,
            held_all,
            held_sealed,
        }
    }

    /// Only a list that accounts for exactly the unexplained highlights
    /// lowers them: too few or too many rows prove nothing.
    #[test]
    fn only_an_exact_account_proves_anything() {
        let rules = rules_blocking(&["@noisy:example.org"]);
        let empty = HashSet::new();
        let plain = ctx(&rules, None, true, &empty, &empty, &empty);
        let rows = vec![
            entry("$b", "@noisy:example.org", 300, None),
            entry("$a", "@friend:example.org", 200, None),
        ];
        // One unexplained, two rows: which one it is, nothing says.
        assert_eq!(proven_blocked(&rows, 1, &plain), None);
        assert_eq!(proven_blocked(&rows, 2, &plain), Some(1));
        assert_eq!(proven_blocked(&rows, 3, &plain), None, "too few");
        assert_eq!(proven_blocked(&[], 1, &plain), None);
        let no_blocks = rules_blocking(&[]);
        assert_eq!(
            proven_blocked(
                &rows,
                2,
                &ctx(&no_blocks, None, true, &empty, &empty, &empty)
            ),
            Some(0)
        );

        // A row held here, or read as far as this device knows, is not one
        // of the unexplained; a held one still sealed is.
        let b: HashSet<OwnedEventId> = [owned_event_id!("$b")].into();
        assert_eq!(
            proven_blocked(&rows, 1, &ctx(&rules, None, true, &empty, &b, &empty)),
            Some(0)
        );
        assert_eq!(
            proven_blocked(&rows, 2, &ctx(&rules, None, true, &empty, &b, &b)),
            Some(1)
        );
        assert_eq!(
            proven_blocked(&rows, 1, &ctx(&rules, None, true, &b, &empty, &empty)),
            Some(0)
        );
        assert_eq!(
            proven_blocked(&rows, 2, &ctx(&rules, None, true, &b, &empty, &empty)),
            None
        );

        // Scopes: a thread's rows count for that thread where threads are
        // counted apart, and for the room where they are not.
        let root = owned_event_id!("$root");
        let thread = vec![entry("$t", "@noisy:example.org", 250, Some("$root"))];
        assert_eq!(proven_blocked(&thread, 1, &plain), None);
        assert_eq!(
            proven_blocked(
                &thread,
                1,
                &ctx(&rules, Some(&root), true, &empty, &empty, &empty)
            ),
            Some(1)
        );
        assert_eq!(
            proven_blocked(
                &thread,
                1,
                &ctx(&rules, None, false, &empty, &empty, &empty)
            ),
            Some(1)
        );
    }
}
