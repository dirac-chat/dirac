//! How the `threads` stream goes through the homeserver's list of a room's
//! threads (`/threads`), which comes in pages.
//!
//! The list should come with the newest activity first. Then each page holds
//! the threads that follow, and a page is asked for when the UI wants more
//! (`threads.more`). Some homeservers list the threads by the message they
//! start at instead: a thread active a moment ago can be on any page. No page
//! says which it is, so it is read off the threads listed so far
//! ([`Order`]), and until the list turns out to go by activity it is read to
//! its end, page by page. What is read ahead is kept aside ([`Listing::later`])
//! and shown in the order of activity, as many as the UI asked for: the list
//! never misses an active thread, and never fills with all the old ones.

use std::collections::{BTreeMap, BTreeSet};

use dirac_protocol::BackendError;
use matrix_sdk::{deserialized_responses::TimelineEvent, ruma::OwnedEventId};
use tokio::sync::oneshot;

use super::sent_at;
use crate::{error::Result, util::raw_value};

/// How many threads are listed at a time.
pub(super) const LISTED: usize = 30;
/// How many are asked for at once where the list is read to its end.
const READ_AHEAD: u32 = 100;

/// Answered with whether nothing more is to list.
pub(super) type More = oneshot::Sender<Result<bool>>;

/// A page to ask the homeserver for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PageOf {
    /// The token the page before gave; none for the first page.
    pub from: Option<String>,
    pub limit: u32,
}

/// When a thread the homeserver listed last had a reply, if it says so.
fn active_at(root: &TimelineEvent) -> Option<u64> {
    let latest = root.bundled_latest_thread_event()?;
    raw_value(latest.raw()).map(|json| sent_at(&json))
}

/// What the threads listed so far tell of the list's order: how often one
/// came after an older one, by when the thread was last active and by when it
/// started. The clocks of homeservers differ, so a few of either prove
/// nothing: the order with fewer is the list's.
#[derive(Debug, Default)]
struct Order {
    last: Option<(u64, u64)>,
    against_activity: usize,
    against_start: usize,
}

impl Order {
    fn take(&mut self, root: &TimelineEvent) {
        let Some(active) = active_at(root) else {
            return;
        };
        let Some(started) = raw_value(root.raw()).map(|json| sent_at(&json)) else {
            return;
        };
        if let Some((last_active, last_started)) = self.last.replace((active, started)) {
            self.against_activity += usize::from(active > last_active);
            self.against_start += usize::from(started > last_started);
        }
    }

    /// Whether the list goes by activity. Not while that cannot be told.
    fn by_activity(&self) -> bool {
        self.against_activity < self.against_start
    }
}

/// Where the stream is in the homeserver's list.
#[derive(Default)]
pub(super) struct Listing {
    order: Order,
    /// A page is being asked for, or failed and is asked for again.
    asking: bool,
    /// The next page; none before the first, and after the last.
    next: Option<String>,
    /// The tokens the pages gave since the list was read from its start.
    tokens: BTreeSet<String>,
    /// The first page answered.
    started: bool,
    /// The last page answered.
    whole: bool,
    /// The list is read again, since a sync skipped part of the room or no
    /// stream followed it for a while: it goes on for as long as the pages
    /// tell news of the threads listed.
    again: bool,
    /// To start from the first page once the one being asked for is there.
    restart: bool,
    /// The threads read that the stream does not list yet.
    later: BTreeMap<OwnedEventId, TimelineEvent>,
    /// An event of the room that this device held when it asked for the first
    /// page, which tells of all that came before the event.
    pub(super) since: Option<OwnedEventId>,
    /// Who asked for more.
    waiting: Vec<More>,
    /// Who asked before the first page was there: it is what they get.
    early: Vec<More>,
}

impl Listing {
    /// With `kept`, the stream starts with threads an earlier one listed,
    /// which may have changed since.
    pub(super) fn new(kept: bool) -> Self {
        Self {
            again: kept,
            ..Self::default()
        }
    }

    /// The first page to ask for.
    pub(super) fn start(&mut self) -> PageOf {
        self.asking = true;
        PageOf {
            from: None,
            limit: LISTED as u32,
        }
    }

    /// A sync skipped part of the room, and what happened in its threads: the
    /// list is read again from its start. What is listed stays; what was read
    /// ahead goes, being from before, and is asked for again when wanted.
    pub(super) fn start_again(&mut self) -> Option<PageOf> {
        self.later.clear();
        if self.asking {
            self.restart = true;
            return None;
        }
        self.order = Order::default();
        self.tokens.clear();
        self.next = None;
        self.whole = false;
        self.again = self.started;
        self.restart = false;
        Some(self.start())
    }

    /// Whether the page being asked for is from before the list is read again,
    /// and may not tell what a sync skipped.
    pub(super) fn outdated(&self) -> bool {
        self.restart
    }

    /// Whether the first page was answered.
    pub(super) fn started(&self) -> bool {
        self.started
    }

    /// Whether the first page is being asked for.
    pub(super) fn awaits_first(&self) -> bool {
        self.asking && self.next.is_none()
    }

    /// The UI wants more. Gives the page to ask for, if one is needed.
    pub(super) fn more(&mut self, waiting: More) -> Option<PageOf> {
        if !self.started {
            self.early.push(waiting);
            return None;
        }
        self.waiting.push(waiting);
        if self.asking { None } else { self.go_on(false) }
    }

    /// Takes in a page. `listed` has the threads the stream lists and when
    /// each was last active; `news` is whether the page changes one of them.
    /// Gives the threads to list now, and the page to ask for next, if any.
    pub(super) fn take(
        &mut self,
        page: Vec<TimelineEvent>,
        next: Option<String>,
        listed: &BTreeMap<OwnedEventId, Option<u64>>,
    ) -> (Vec<TimelineEvent>, Option<PageOf>) {
        self.asking = false;
        let first = self.next.is_none();
        // A homeserver that gives a token again would give the same page
        // again, and those after it.
        self.whole = match &next {
            Some(token) => !self.tokens.insert(token.clone()),
            None => true,
        };
        self.next = next;
        self.started = true;
        let newest = listed.values().copied().max().flatten();
        let mut news = false;
        let mut now = Vec::new();
        for root in page {
            let Some(id) = root.event_id().map(ToOwned::to_owned) else {
                continue;
            };
            self.order.take(&root);
            match listed.get(&id) {
                // Listed already: what is new of it shows at once.
                Some(active) => {
                    news |= active_at(&root) > *active;
                    now.push(root);
                }
                None if first => {
                    news |= active_at(&root) > newest;
                    now.push(root);
                }
                None => {
                    self.later.insert(id, root);
                }
            }
        }
        let ids: BTreeSet<_> = now
            .iter()
            .filter_map(|root| root.event_id().map(ToOwned::to_owned))
            .collect();
        self.later.retain(|id, _| !ids.contains(id));

        // Of those read ahead, what is newer than what is listed, as far as a
        // first page goes.
        let mut active: Vec<u64> = listed
            .iter()
            .filter(|(id, _)| !ids.contains(*id))
            .filter_map(|(_, active)| *active)
            .chain(now.iter().filter_map(active_at))
            .collect();
        active.extend(self.later.values().filter_map(active_at));
        active.sort_unstable_by(|a, b| b.cmp(a));
        let least = active.get(LISTED - 1).copied().unwrap_or_default();
        now.extend(
            self.later
                .extract_if(.., |_, root| active_at(root).is_some_and(|at| at >= least))
                .map(|(_, root)| root),
        );
        let next = self.go_on(news);
        (now, next)
    }

    fn go_on(&mut self, news: bool) -> Option<PageOf> {
        if self.restart {
            return self.start_again();
        }
        if self.whole || !self.started {
            return None;
        }
        let reads_on = !self.order.by_activity() || (self.again && news);
        if !reads_on && (self.waiting.is_empty() || self.later.len() >= LISTED) {
            return None;
        }
        self.asking = true;
        Some(PageOf {
            from: self.next.clone(),
            limit: if reads_on { READ_AHEAD } else { LISTED as u32 },
        })
    }

    /// The threads to list for who asked for more, once they are known, and
    /// who is then to be told, and what.
    pub(super) fn answer(&mut self) -> (Vec<TimelineEvent>, Vec<More>, bool) {
        if self.asking || self.waiting.is_empty() {
            let mut early = Vec::new();
            if self.started {
                early.append(&mut self.early);
            }
            return (Vec::new(), early, self.has_all());
        }
        let mut newest: Vec<(Option<u64>, OwnedEventId)> = self
            .later
            .iter()
            .map(|(id, root)| (active_at(root), id.clone()))
            .collect();
        newest.sort_unstable_by(|a, b| b.cmp(a));
        let roots = newest
            .into_iter()
            .take(LISTED)
            .filter_map(|(_, id)| self.later.remove(&id))
            .collect();
        let mut waiting = std::mem::take(&mut self.waiting);
        waiting.append(&mut self.early);
        (roots, waiting, self.has_all())
    }

    /// A page was refused, and not for the moment only: who waits for it is
    /// told. It is asked for again all the same.
    pub(super) fn refused(&mut self, error: &BackendError) {
        for waiting in self.waiting.drain(..).chain(self.early.drain(..)) {
            let _ = waiting.send(Err(error.clone()));
        }
    }

    /// Whether nothing is asked of the homeserver's list, nor waited for: a
    /// stream that starts later can go on from here.
    pub(super) fn rests(&self) -> bool {
        self.started
            && !self.asking
            && !self.restart
            && self.waiting.is_empty()
            && self.early.is_empty()
    }

    /// Whether every thread of the homeserver's list was given out.
    pub(super) fn has_all(&self) -> bool {
        self.started && self.whole && !self.asking && self.later.is_empty()
    }

    /// Whether a thread was read ahead and is not listed yet.
    pub(super) fn holds(&self, id: &OwnedEventId) -> bool {
        self.later.contains_key(id)
    }

    /// Takes a thread the stream is to list now out of those read ahead.
    pub(super) fn remove(&mut self, id: &OwnedEventId) -> Option<TimelineEvent> {
        self.later.remove(id)
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::serde::Raw;
    use serde_json::json;

    use super::*;

    /// A thread that started at `started` and was last active at `active`.
    fn thread(started: u64, active: u64) -> TimelineEvent {
        let root = json!({
            "type": "m.room.message", "event_id": format!("$t{started}"),
            "sender": "@writer:example.org", "origin_server_ts": started,
            "content": { "msgtype": "m.text", "body": "a question" },
            "unsigned": { "m.relations": { "m.thread": {
                "latest_event": {
                    "type": "m.room.message", "event_id": format!("$r{started}-{active}"),
                    "sender": "@writer:example.org", "origin_server_ts": active,
                    "content": {
                        "msgtype": "m.text", "body": "an answer",
                        "m.relates_to": { "rel_type": "m.thread", "event_id": format!("$t{started}") },
                    },
                },
                "count": 1, "current_user_participated": false,
            } } },
        });
        TimelineEvent::from_plaintext(Raw::new(&root).unwrap().cast_unchecked())
    }

    /// A homeserver's list and a stream that reads it.
    struct Scene {
        threads: Vec<(u64, u64)>,
        listing: Listing,
        listed: BTreeMap<OwnedEventId, Option<u64>>,
        asked: Vec<PageOf>,
    }

    impl Scene {
        fn new(threads: Vec<(u64, u64)>) -> Self {
            let mut scene = Self {
                threads,
                listing: Listing::default(),
                listed: BTreeMap::new(),
                asked: Vec::new(),
            };
            let first = scene.listing.start();
            scene.run(Some(first));
            scene
        }

        /// Answers the pages asked for until no more are.
        fn run(&mut self, mut page: Option<PageOf>) {
            while let Some(asked) = page {
                let from: usize = asked.from.as_ref().map_or(0, |from| from.parse().unwrap());
                let to = (from + asked.limit as usize).min(self.threads.len());
                let next = (to < self.threads.len()).then(|| to.to_string());
                let chunk = self.threads[from..to].iter().map(|t| thread(t.0, t.1));
                let (now, then) = self.listing.take(chunk.collect(), next, &self.listed);
                self.list(now);
                self.asked.push(asked);
                page = then;
            }
        }

        fn list(&mut self, roots: Vec<TimelineEvent>) {
            for root in roots {
                self.listed
                    .insert(root.event_id().unwrap().to_owned(), active_at(&root));
            }
        }

        /// Asks for more, and gives whether that was all.
        fn more(&mut self) -> bool {
            let (waiting, mut answer) = oneshot::channel();
            let page = self.listing.more(waiting);
            self.run(page);
            let (roots, waiting, end) = self.listing.answer();
            assert_eq!(waiting.len(), 1);
            self.list(roots);
            for waiting in waiting {
                let _ = waiting.send(Ok(end));
            }
            answer.try_recv().unwrap().unwrap()
        }

        /// When the threads listed were last active, newest first.
        fn active(&self) -> Vec<u64> {
            let mut active: Vec<u64> = self.listed.values().map(|at| at.unwrap()).collect();
            active.sort_unstable_by(|a, b| b.cmp(a));
            active
        }
    }

    fn newest_first(
        mut threads: Vec<(u64, u64)>,
        by: impl Fn(&(u64, u64)) -> u64,
    ) -> Vec<(u64, u64)> {
        threads.sort_by_key(|thread| std::cmp::Reverse(by(thread)));
        threads
    }

    /// Threads whose order by start says nothing of the one by activity.
    fn mixed(count: u64) -> Vec<(u64, u64)> {
        (1..=count).map(|n| (n, 1000 + n * 37 % 1009)).collect()
    }

    /// Pages that lead back to one another are the end of the list.
    #[test]
    fn a_list_that_goes_in_a_circle_ends() {
        let mut listing = Listing::default();
        let mut page = Some(listing.start());
        let mut asked = 0;
        while let Some(at) = page {
            asked += 1;
            assert!(asked < 10, "asked again and again");
            let next = match at.from.as_deref() {
                Some("a") => "b",
                _ => "a",
            };
            // By the start of the threads: the list is read to its end.
            let threads = vec![thread(9, 1), thread(8, 2)];
            page = listing
                .take(threads, Some(next.to_owned()), &BTreeMap::new())
                .1;
        }
        assert_eq!(asked, 3);
    }

    #[test]
    fn a_list_by_activity_is_read_as_far_as_the_ui_asks() {
        let threads = newest_first(mixed(80), |t| t.1);
        let all: Vec<u64> = threads.iter().map(|t| t.1).collect();
        let mut scene = Scene::new(threads);
        assert_eq!(scene.asked.len(), 1);
        assert_eq!(scene.active(), all[..30]);
        assert!(!scene.more());
        assert_eq!(scene.active(), all[..60]);
        assert_eq!(scene.asked.len(), 2);
        assert!(scene.more());
        assert_eq!(scene.active(), all);
        assert!(scene.more(), "still the end");
        assert_eq!(scene.asked.len(), 3);
    }

    #[test]
    fn a_list_by_start_is_read_whole_and_no_active_thread_is_missed() {
        let threads = newest_first(mixed(250), |t| t.0);
        let all: Vec<u64> = newest_first(threads.clone(), |t| t.1)
            .iter()
            .map(|t| t.1)
            .collect();
        let mut scene = Scene::new(threads);
        assert_eq!(scene.asked.len(), 4, "{:?}", scene.asked);
        let listed = scene.active();
        // The first page as it came, and among it the thirty newest of all.
        assert_eq!(listed[..30], all[..30]);
        assert!(listed.len() < 120, "{}", listed.len());
        let mut asks = 0;
        while !scene.more() {
            asks += 1;
            assert!(asks < 10);
        }
        assert_eq!(scene.active(), all);
        assert_eq!(scene.asked.len(), 4, "nothing more was asked for");
    }

    #[test]
    fn a_list_whose_order_shows_late_is_read_until_it_does() {
        // One reply each, right after the start: both orders are the same.
        // Then, on the second page, an old thread answered late.
        let mut threads: Vec<(u64, u64)> = (1..=300).map(|n| (n * 10, n * 10 + 1)).collect();
        threads.push((5, 2205));
        let threads = newest_first(threads, |t| t.1);
        let mut scene = Scene::new(threads);
        assert_eq!(scene.asked.len(), 2, "{:?}", scene.asked);
        assert_eq!(scene.active().len(), 30);
        assert!(!scene.more());
        assert_eq!(scene.asked.len(), 2, "those read ahead come first");
        assert_eq!(scene.active().len(), 60);
        let active = scene.active();
        assert!(active.windows(2).all(|pair| pair[0] > pair[1]));
    }

    #[test]
    fn what_a_sync_skipped_is_read_until_nothing_is_news() {
        let threads = newest_first(mixed(300), |t| t.1);
        let mut scene = Scene::new(threads.clone());
        scene.more();
        assert_eq!(scene.listed.len(), 60);
        scene.asked.clear();

        // Forty of the threads listed had a reply, and one is new.
        let mut threads: Vec<(u64, u64)> = threads
            .into_iter()
            .enumerate()
            .map(|(at, t)| if at < 40 { (t.0, 3000 + t.1) } else { t })
            .collect();
        threads.push((500, 5000));
        scene.threads = newest_first(threads, |t| t.1);
        let first = scene.listing.start_again();
        scene.run(first);
        let all: Vec<u64> = scene.threads.iter().map(|t| t.1).collect();
        assert_eq!(scene.active(), all[..61]);
        assert_eq!(scene.asked.len(), 3, "{:?}", scene.asked);

        // Nothing happened: one page tells.
        scene.asked.clear();
        let first = scene.listing.start_again();
        scene.run(first);
        assert_eq!(scene.asked.len(), 1);
    }

    #[test]
    fn what_was_read_ahead_of_a_gap_is_asked_for_again() {
        let mut threads: Vec<(u64, u64)> = (1..=300).map(|n| (n * 10, n * 10 + 1)).collect();
        threads.push((5, 2205));
        let mut scene = Scene::new(newest_first(threads.clone(), |t| t.1));
        assert_eq!((scene.asked.len(), scene.listed.len()), (2, 30));
        scene.asked.clear();

        // A sync skips part of the room. It brings the reply that puts an old
        // thread first: now the first page shows the order, and no news.
        threads.retain(|t| t.0 != 2800);
        threads.push((2800, 5000));
        scene.list(vec![thread(2800, 5000)]);
        scene.threads = newest_first(threads, |t| t.1);
        let first = scene.listing.start_again();
        scene.run(first);
        assert_eq!(scene.asked.len(), 1, "{:?}", scene.asked);
        assert!(!scene.more());
        assert_eq!(scene.asked.len(), 2, "not from what was read before");
        assert_eq!(scene.listed.len(), 60);
    }

    #[test]
    fn who_asks_before_the_first_page_gets_that() {
        let mut listing = Listing::default();
        let first = listing.start();
        let (waiting, mut answer) = oneshot::channel();
        assert_eq!(listing.more(waiting), None);
        assert!(listing.answer().1.is_empty(), "nothing is there yet");
        let page = newest_first(mixed(80), |t| t.1);
        let chunk = page.iter().take(30).map(|t| thread(t.0, t.1)).collect();
        let (now, then) = listing.take(chunk, Some("30".to_owned()), &BTreeMap::new());
        assert_eq!((now.len(), then), (30, None), "asked for after {first:?}");
        let (roots, waiting, end) = listing.answer();
        assert!(roots.is_empty() && !end);
        for waiting in waiting {
            let _ = waiting.send(Ok(end));
        }
        assert!(!answer.try_recv().unwrap().unwrap());
    }

    #[test]
    fn who_waits_is_told_of_a_refusal() {
        let mut listing = Listing::default();
        listing.start();
        let (waiting, mut answer) = oneshot::channel();
        assert_eq!(listing.more(waiting), None, "the first page is on its way");
        listing.refused(&BackendError::not_found("no list"));
        assert!(answer.try_recv().unwrap().is_err());
    }
}
