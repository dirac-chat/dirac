//! The ring of a call of Dirac's own in a direct chat, from the side of who
//! starts it: whether the others are rung now, when all of them have
//! declined, and when nobody answered. Times are those of the call, in
//! milliseconds, which nobody can set back.

use std::collections::BTreeSet;

use serde_json::Value;

/// How somebody declines a ring (MSC4310 as deployed).
pub const DECLINE: &str = "org.matrix.msc4310.rtc.decline";
/// How long a call that is started rings, or is told of.
pub const RINGS_MS: u64 = 90_000;
/// Whoever answers in the last moment has this long to come into the call.
const COMES_MS: u64 = 5_000;
/// How long until the homeserver is asked again when it did not answer, and
/// how long at most: each time it is twice as long.
const ASK_AGAIN_MS: u64 = 2_000;
const ASK_AGAIN_MOST_MS: u64 = 60_000;
/// A ring for less than this is not worth hearing.
const LEAST_MS: u64 = 5_000;
/// How many declines are kept, the last ones. They can be of other rings.
const DECLINES: usize = 32;

/// A ring that is out.
pub struct Rung {
    pub event: String,
    /// Whom it rings, where that is known.
    pub others: Option<BTreeSet<String>>,
    /// When it was known to be out.
    pub at: u64,
}

/// A call that rings, until somebody comes.
pub struct Ringing {
    /// It goes out anew when this device has to come into the call anew: a
    /// ring belongs to one membership.
    rings: Vec<String>,
    /// The last of them is of the membership there is now.
    out: bool,
    others: Option<BTreeSet<String>>,
    /// The rings that were declined, and by whom: also before the homeserver
    /// has said which one is ours.
    declined: Vec<(String, String)>,
    until: u64,
    /// When the homeserver is asked whether somebody came; none while it is.
    ask: Option<u64>,
    ask_again: u64,
}

impl Ringing {
    pub fn new(now: u64) -> Self {
        Self {
            rings: Vec::new(),
            out: false,
            others: None,
            declined: Vec::new(),
            until: now + RINGS_MS,
            ask: Some(now + RINGS_MS + COMES_MS),
            ask_again: ASK_AGAIN_MS,
        }
    }

    /// How long a ring sent now is to last; none when that is not worth it.
    pub fn lasts(&self, now: u64) -> Option<u64> {
        if self.rings.is_empty() {
            return Some(RINGS_MS);
        }
        Some(self.until.saturating_sub(now)).filter(|left| *left >= LEAST_MS)
    }

    pub fn went_out(&mut self, rung: Rung) {
        // Nobody hears a ring that did not go out: the time runs from the first.
        if self.rings.is_empty() {
            self.until = rung.at + RINGS_MS;
            self.ask = Some(self.until + COMES_MS);
        }
        self.rings.push(rung.event);
        self.others = rung.others.or(self.others.take());
        self.out = true;
    }

    /// This device is out of the call, and so nobody is rung any more.
    pub fn stopped(&mut self) {
        self.out = false;
    }

    /// The others are rung now.
    pub fn sounds(&self, now: u64) -> bool {
        self.out && now < self.until
    }

    pub fn heard(&mut self, event: &Value) {
        let of = |name: &str| event.get(name).and_then(Value::as_str);
        let ring = event.pointer("/content/m.relates_to/event_id");
        if of("type") == Some(DECLINE)
            && let (Some(ring), Some(sender)) = (ring.and_then(Value::as_str), of("sender"))
        {
            if self.declined.len() == DECLINES {
                self.declined.remove(0);
            }
            self.declined.push((ring.to_owned(), sender.to_owned()));
        }
    }

    /// Everybody who was rung has declined.
    pub fn is_declined(&self) -> bool {
        let declined = |who: &String| {
            self.declined
                .iter()
                .any(|(ring, sender)| sender == who && self.rings.contains(ring))
        };
        self.others
            .as_ref()
            .is_some_and(|others| !others.is_empty() && others.iter().all(declined))
    }

    /// When there is something to do next: it stops, or the homeserver is asked.
    pub fn next(&self, now: u64) -> Option<u64> {
        if self.sounds(now) {
            Some(self.until)
        } else {
            self.ask
        }
    }

    /// Whether the homeserver is to be asked now, who is in the call by its
    /// own word: what it told of last can be older than what it has.
    pub fn asks(&mut self, now: u64) -> bool {
        let asks = self.ask.is_some_and(|at| at <= now);
        if asks {
            self.ask = None;
        }
        asks
    }

    /// It did not answer.
    pub fn not_said(&mut self, now: u64) {
        self.ask = Some(now + self.ask_again);
        self.ask_again = (self.ask_again * 2).min(ASK_AGAIN_MOST_MS);
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const BEN: &str = "@ben:example.org";
    const CLEO: &str = "@cleo:example.org";

    fn decline(sender: &str, ring: &str) -> Value {
        json!({ "type": DECLINE, "sender": sender, "content": {
            "m.relates_to": { "rel_type": "m.reference", "event_id": ring },
        } })
    }

    fn rung(event: &str, others: &[&str], at: u64) -> Rung {
        Rung {
            event: event.to_owned(),
            others: Some(others.iter().map(|&who| who.to_owned()).collect()),
            at,
        }
    }

    #[test]
    fn a_ring_is_over_once_all_who_are_rung_have_declined_it() {
        let mut ring = Ringing::new(0);
        ring.went_out(rung("$ring", &[BEN, CLEO], 0));
        ring.heard(&decline(BEN, "$another"));
        ring.heard(&decline("@bot:example.org", "$ring"));
        ring.heard(&json!({ "type": "m.reaction", "sender": BEN }));
        assert!(!ring.is_declined());
        ring.heard(&decline(BEN, "$ring"));
        ring.heard(&decline(BEN, "$ring"));
        assert!(!ring.is_declined(), "it rings on for the other one");
        ring.heard(&decline(CLEO, "$ring"));
        assert!(ring.is_declined());
    }

    #[test]
    fn a_decline_counts_before_the_ring_is_known_and_after_many_others() {
        let mut ring = Ringing::new(0);
        for other in 0..100 {
            ring.heard(&decline(CLEO, &format!("$old{other}")));
        }
        ring.heard(&decline(BEN, "$ring"));
        assert!(!ring.is_declined());
        ring.went_out(rung("$ring", &[BEN], 0));
        assert!(ring.is_declined());
    }

    #[test]
    fn nobody_known_to_be_rung_declines_nothing() {
        let mut ring = Ringing::new(0);
        ring.went_out(Rung {
            others: None,
            ..rung("$ring", &[], 0)
        });
        ring.heard(&decline(BEN, "$ring"));
        assert!(!ring.is_declined());
        ring.others = Some(BTreeSet::new());
        assert!(!ring.is_declined());
    }

    #[test]
    fn it_rings_only_while_a_ring_is_out() {
        let mut ring = Ringing::new(0);
        assert!(!ring.sounds(10), "none went out yet");
        ring.went_out(rung("$ring", &[BEN], 20_000));
        assert!(ring.sounds(20_100));
        assert!(ring.sounds(109_999), "the time runs from the ring");
        assert!(!ring.sounds(110_000));
    }

    #[test]
    fn a_new_membership_is_rung_for_anew_for_the_time_that_is_left() {
        let mut ring = Ringing::new(0);
        assert_eq!(ring.lasts(0), Some(RINGS_MS));
        ring.went_out(rung("$first", &[BEN], 0));
        ring.stopped();
        assert!(!ring.sounds(30_000));
        assert_eq!(ring.lasts(50_000), Some(40_000));
        ring.went_out(rung("$second", &[BEN], 50_000));
        assert!(ring.sounds(50_000));
        assert!(!ring.sounds(90_000), "no longer than the first");
        assert_eq!(ring.lasts(86_000), None);
        ring.heard(&decline(BEN, "$first"));
        assert!(ring.is_declined(), "whichever they declined");
    }

    #[test]
    fn the_homeserver_is_asked_once_and_ever_less_often_while_it_does_not_answer() {
        let mut ring = Ringing::new(0);
        ring.went_out(rung("$ring", &[BEN], 0));
        assert_eq!(ring.next(1_000), Some(90_000));
        assert!(!ring.asks(90_000), "who answers last is still coming");
        assert_eq!(ring.next(90_000), Some(95_000));
        assert!(ring.asks(95_000));
        assert_eq!(ring.next(95_001), None, "once at a time");
        // The connection is away.
        let mut now = 96_000;
        let pauses = [0; 7].map(|_| {
            ring.not_said(now);
            let pause = ring.next(now).unwrap() - now;
            now += pause;
            assert!(ring.asks(now));
            pause
        });
        assert_eq!(
            pauses,
            [2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]
        );
    }
}
