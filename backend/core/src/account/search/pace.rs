//! The pace of the history the search index fetches in the background
//! (`history`, `recover`): one page at a time for each homeserver, whatever
//! the room or the account signed in to it here, and after each page a pause
//! that grows with the time the homeserver took. A homeserver that answers
//! slowly is asked less often by itself; one that does not answer, or is not
//! up to it, is asked less and less often, as it may still be at work on the
//! page nobody waits for any more.

use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::Duration,
};

use matrix_sdk::{ruma::time::Instant, sleep::sleep};

/// The least pause after a page.
#[cfg(not(test))]
const LEAST_PAUSE: Duration = Duration::from_secs(2);
#[cfg(test)]
const LEAST_PAUSE: Duration = Duration::from_millis(5);
/// How many times as long as the homeserver took to answer a page the
/// pause after it lasts, at least.
const ANSWER_TIMES: u32 = 3;
/// How many events a page asks for: of a homeserver that is not known to be
/// quick, and of one that is ([`QUICK`]), which has less to do with one page
/// than with several.
pub(super) const PAGE: u32 = 100;
pub(super) const LARGE_PAGE: u32 = 250;
/// A homeserver that answered the last page within this is quick.
const QUICK: Duration = Duration::from_secs(1);
/// The longest pause after a page that was answered.
const MOST_PAUSE: Duration = Duration::from_secs(60);
/// The longest pause after pages that got no answer.
const MOST_SILENT_PAUSE: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Default)]
struct Lane {
    /// When the next page may be asked for.
    next: Option<Instant>,
    /// The pause after the last page when it got no answer, which the next
    /// that gets none doubles; nothing once one is answered.
    silent: Duration,
    /// The last page was answered within [`QUICK`].
    quick: bool,
}

impl Lane {
    /// Takes the outcome of a page that ran for `took` until `now`, and
    /// was `answered` or not.
    fn after(&mut self, now: Instant, took: Duration, answered: bool) {
        self.quick = answered && took <= QUICK;
        let pause = if answered {
            self.silent = Duration::ZERO;
            (took * ANSWER_TIMES).clamp(LEAST_PAUSE, MOST_PAUSE)
        } else {
            self.silent = LEAST_PAUSE
                .max(took)
                .max(self.silent * 2)
                .min(MOST_SILENT_PAUSE);
            self.silent
        };
        self.next = Some(now + pause);
    }
}

type Shared = Arc<tokio::sync::Mutex<Lane>>;

fn lane(server: &str) -> Shared {
    static LANES: LazyLock<Mutex<HashMap<String, Shared>>> = LazyLock::new(Default::default);
    let mut lanes = LANES.lock().unwrap();
    // Those nobody holds or waits for, whose pause is over and whose last
    // page was answered, say nothing.
    lanes.retain(|_, lane| {
        Arc::strong_count(lane) > 1
            || lane.try_lock().is_ok_and(|lane| {
                !lane.silent.is_zero() || lane.next.is_some_and(|next| next > Instant::now())
            })
    });
    lanes.entry(server.to_owned()).or_default().clone()
}

/// The turn to ask a homeserver for one page of history. Dropped while its
/// page is under way, as when the fetch is stopped, it counts as a page that
/// got no answer; one that asked nothing changes nothing.
pub(super) struct Turn {
    lane: tokio::sync::OwnedMutexGuard<Lane>,
    asked: Option<Instant>,
    answered: Option<(bool, Duration)>,
}

impl Turn {
    /// Waits for the page asked of `server` under way, and for the pause
    /// after the last one.
    pub(super) async fn take(server: &str) -> Self {
        let lane = lane(server).lock_owned().await;
        if let Some(next) = lane.next {
            sleep(next.saturating_duration_since(Instant::now())).await;
        }
        Self {
            lane,
            asked: None,
            answered: None,
        }
    }

    /// How many events the page of a room's whole history asks for.
    pub(super) fn page_size(&self) -> u32 {
        if self.lane.quick { LARGE_PAGE } else { PAGE }
    }

    /// The page is asked for now.
    pub(super) fn asking(&mut self) {
        self.asked = Some(Instant::now());
        self.answered = None;
    }

    /// The page asked for came back: `answered` by the homeserver, or not
    /// (no answer in time, a connection that dropped, a homeserver that is
    /// not up to it).
    pub(super) fn came(&mut self, answered: bool) {
        if let Some(asked) = self.asked {
            self.answered = Some((answered, Instant::now().saturating_duration_since(asked)));
        }
    }
}

impl Drop for Turn {
    fn drop(&mut self) {
        let Some(asked) = self.asked else {
            return;
        };
        let now = Instant::now();
        let (answered, took) = self
            .answered
            .unwrap_or((false, now.saturating_duration_since(asked)));
        self.lane.after(now, took, answered);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_quick_homeserver_is_asked_for_large_pages() {
        let now = Instant::now();
        let mut lane = Lane::default();
        assert!(!lane.quick, "not known yet");
        lane.after(now, Duration::from_millis(300), true);
        assert!(lane.quick);
        lane.after(now, Duration::from_secs(4), true);
        assert!(!lane.quick, "slow");
        lane.after(now, Duration::from_millis(300), true);
        lane.after(now, Duration::from_millis(300), false);
        assert!(!lane.quick, "not answered");
    }

    #[test]
    fn a_slow_homeserver_is_asked_less_often_and_a_silent_one_less_and_less() {
        let now = Instant::now();
        let mut lane = Lane::default();
        lane.after(now, Duration::from_millis(1), true);
        assert_eq!(lane.next, Some(now + LEAST_PAUSE));
        lane.after(now, Duration::from_secs(5), true);
        assert_eq!(lane.next, Some(now + Duration::from_secs(15)));
        lane.after(now, Duration::from_secs(50), true);
        assert_eq!(lane.next, Some(now + MOST_PAUSE));
        lane.after(now, Duration::from_secs(60), false);
        assert_eq!(lane.next, Some(now + Duration::from_secs(60)));
        lane.after(now, Duration::from_secs(60), false);
        assert_eq!(lane.next, Some(now + Duration::from_secs(120)));
        for _ in 0..10 {
            lane.after(now, Duration::from_secs(60), false);
        }
        assert_eq!(lane.next, Some(now + MOST_SILENT_PAUSE));
        lane.after(now, Duration::from_millis(1), true);
        assert_eq!(lane.next, Some(now + LEAST_PAUSE));
        assert!(lane.silent.is_zero());
    }
}
