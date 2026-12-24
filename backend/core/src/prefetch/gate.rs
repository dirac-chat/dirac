//! How hard the pre-fetch may ask one homeserver: how many fetches at once,
//! and the pause after the homeserver showed strain.
//!
//! The only real limit is the homeserver's load. A user scrolling a busy
//! room in any client asks for every tile that comes into view at once: a
//! browser opens six connections per host over HTTP/1.1, and sends them all
//! at once over HTTP/2. The pre-fetch asks for at most six thumbnails and
//! two full files at a time per homeserver, which is no more than one such
//! scroll, and each request is one the user's client would make anyway on
//! opening the room.

use std::time::Duration;

/// Thumbnails fetched at once from one homeserver.
pub const THUMBS_AT_ONCE: usize = 6;
/// Full files fetched at once from one homeserver.
pub const FULL_AT_ONCE: usize = 2;

/// The first pause after an error, doubled at each one after it.
pub const FIRST_PAUSE: Duration = Duration::from_secs(2);
/// The longest pause: the homeserver is asked again at least this often.
pub const LONGEST_PAUSE: Duration = Duration::from_secs(5 * 60);

/// What a fetch learned of the homeserver.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// It answered (with the file, or with a refusal of that one file: a
    /// 404 says nothing of its load).
    Answered,
    /// 429, with the wait it asked for, if it said one.
    TooMany(Option<Duration>),
    /// 5xx, no answer in time, the connection dropped or was refused.
    Strained,
}

/// The pause state of one homeserver. Times are in milliseconds.
#[derive(Debug, Default)]
pub struct Gate {
    /// No new fetch starts before this, after errors.
    paused_until: u64,
    /// Nor before this, the wait a 429 stated: an answer to a fetch that
    /// was under way does not cut it short.
    stated_until: u64,
    /// The next pause after an error without a stated wait.
    next_pause: Option<Duration>,
}

impl Gate {
    /// Records what a fetch that ended at `now` learned.
    pub fn record(&mut self, outcome: Outcome, now: u64) {
        match outcome {
            Outcome::Answered => {
                // Back to full speed at once.
                self.next_pause = None;
                self.paused_until = self.paused_until.min(now);
            }
            Outcome::TooMany(Some(wait)) => {
                let wait = wait.min(LONGEST_PAUSE);
                self.stated_until = self.stated_until.max(now + wait.as_millis() as u64);
            }
            Outcome::TooMany(None) | Outcome::Strained => {
                // Fetches that were under way together fail together: the
                // first failure pauses, the others say nothing new.
                if self.paused_until > now {
                    return;
                }
                let pause = self.next_pause.unwrap_or(FIRST_PAUSE);
                self.paused_until = self.paused_until.max(now + pause.as_millis() as u64);
                self.next_pause = Some((pause * 2).min(LONGEST_PAUSE));
            }
        }
    }

    /// When a fetch may start: `None` if now.
    pub fn wait(&self, now: u64) -> Option<Duration> {
        let until = self.paused_until.max(self.stated_until);
        (until > now).then(|| Duration::from_millis(until - now))
    }
}

/// The wait a `Retry-After` header asks for: seconds, or an HTTP date.
pub fn retry_after(value: &str, now: std::time::SystemTime) -> Option<Duration> {
    let value = value.trim();
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let at = Duration::from_millis(u64::try_from(date.timestamp_millis()).ok()?);
    let now = now
        .duration_since(std::time::SystemTime::UNIX_EPOCH)
        .unwrap_or_default();
    Some(at.saturating_sub(now))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_pause_doubling_to_five_minutes_and_one_answer_ends_it() {
        let mut gate = Gate::default();
        assert_eq!(gate.wait(0), None);
        gate.record(Outcome::Strained, 1000);
        assert_eq!(gate.wait(1000), Some(Duration::from_secs(2)));
        assert_eq!(gate.wait(3000), None);
        let mut now = 3000;
        let mut pauses = Vec::new();
        for _ in 0..10 {
            gate.record(Outcome::Strained, now);
            let pause = gate.wait(now).unwrap();
            pauses.push(pause.as_secs());
            now += pause.as_millis() as u64;
        }
        assert_eq!(pauses, [4, 8, 16, 32, 64, 128, 256, 300, 300, 300]);
        gate.record(Outcome::Answered, now);
        assert_eq!(gate.wait(now), None);
        gate.record(Outcome::Strained, now);
        assert_eq!(gate.wait(now), Some(FIRST_PAUSE), "full speed again");
    }

    #[test]
    fn failures_of_one_burst_count_once() {
        let mut gate = Gate::default();
        for _ in 0..6 {
            gate.record(Outcome::Strained, 0);
        }
        assert_eq!(gate.wait(0), Some(FIRST_PAUSE));
        gate.record(Outcome::Strained, 2000);
        assert_eq!(gate.wait(2000), Some(FIRST_PAUSE * 2));
    }

    #[test]
    fn a_stated_wait_is_honored_and_bounded() {
        let mut gate = Gate::default();
        gate.record(Outcome::TooMany(Some(Duration::from_secs(30))), 0);
        assert_eq!(gate.wait(0), Some(Duration::from_secs(30)));
        assert_eq!(gate.wait(29_999), Some(Duration::from_millis(1)));
        assert_eq!(gate.wait(30_000), None);
        gate.record(Outcome::TooMany(Some(Duration::from_secs(86_400))), 0);
        assert_eq!(gate.wait(0), Some(LONGEST_PAUSE));
        // An answer to a fetch that was under way does not cut it short.
        gate.record(Outcome::Answered, 10);
        assert_eq!(
            gate.wait(10),
            Some(LONGEST_PAUSE - Duration::from_millis(10))
        );
        let mut gate = Gate::default();
        gate.record(Outcome::TooMany(None), 0);
        assert_eq!(gate.wait(0), Some(FIRST_PAUSE));
    }

    #[test]
    fn retry_after_reads_seconds_and_dates() {
        let now = std::time::UNIX_EPOCH + Duration::from_secs(1_000_000_000);
        assert_eq!(retry_after("120", now), Some(Duration::from_secs(120)));
        assert_eq!(
            retry_after("Sun, 09 Sep 2001 01:47:00 GMT", now),
            Some(Duration::from_secs(20))
        );
        assert_eq!(
            retry_after("Sat, 01 Jan 2000 00:00:00 GMT", now),
            Some(Duration::ZERO)
        );
        assert_eq!(retry_after("soon", now), None);
        // Any date there is, also on Windows, whose clock type ends earlier.
        assert!(
            retry_after("Fri, 01 Jan 200000 00:00:00 GMT", now)
                .is_none_or(|wait| { wait > Duration::from_secs(190_000 * 365 * 24 * 3_600) })
        );
    }
}
