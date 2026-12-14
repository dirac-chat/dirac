//! When the app looks for an update, when it asks about one it found, and
//! what its menu item says meanwhile. Only the decisions: `updates` acts on
//! them.
//!
//! The app looks once as it starts, then every [`EVERY`], up to an eighth
//! later each time by chance, so that copies started together do not all
//! ask at once. The times are the wall clock's: a computer that slept through a
//! look makes it up as soon as something says it is awake or its network is
//! back ([`Checks::came_back`]), or the window is used. A few hours is soon
//! enough for a release to be found the day it comes out, for one small
//! file fetched each time.
//!
//! One look at a time, whoever asked for it: what the user asks for while
//! the app looks by itself joins that look, which then answers them. A look
//! of the app's own says nothing unless it found an update it has not asked
//! about in this run; one the user asked for always ends with an answer.

use std::time::{Duration, SystemTime};

/// How long after a look the next one comes.
pub(crate) const EVERY: Duration = Duration::from_secs(4 * 60 * 60);
/// How long after a look that failed, such as one made before the network
/// was up, the next one comes.
pub(crate) const AFTER_FAILURE: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum By {
    App,
    User,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
enum Doing {
    #[default]
    Nothing,
    Looking {
        /// The user waits for the answer.
        answers: bool,
    },
    /// An answer, an error or the question whether to install is shown.
    Asking,
    Downloading,
    /// The update is in place, and takes effect at the next start. Nothing
    /// is looked for any more in this run.
    Installed,
}

/// What the menu item says, and whether it can be chosen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Item {
    pub(crate) label: String,
    pub(crate) enabled: bool,
}

/// What choosing the menu item does.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Choice {
    Look,
    /// Restarts into the installed update.
    Restart,
    /// A look, a question or a download is under way, and goes on.
    Nothing,
}

#[derive(Debug)]
pub(crate) struct Checks {
    every: Duration,
    doing: Doing,
    /// The update found last, as long as it is not installed.
    known: Option<String>,
    /// The version the app has asked about: not asked again by itself.
    asked: Option<String>,
    /// When the app looks next by itself.
    next: SystemTime,
    /// The longest it ever waits. A `next` farther off than that was set
    /// before the clock was put back.
    longest: Duration,
    failed: bool,
}

impl Checks {
    /// The first look is due at once.
    pub(crate) fn new(now: SystemTime, every: Duration) -> Self {
        Self {
            every,
            doing: Doing::Nothing,
            known: None,
            asked: None,
            next: now,
            longest: every + every / 8,
            failed: false,
        }
    }

    /// How long until the app looks by itself; `None` while something else
    /// has to end first.
    pub(crate) fn wait(&self, now: SystemTime) -> Option<Duration> {
        if self.doing != Doing::Nothing {
            return None;
        }
        let wait = self.next.duration_since(now).unwrap_or_default();
        Some(if wait > self.longest {
            Duration::ZERO
        } else {
            wait
        })
    }

    /// The computer woke up, or its network changed or is back: a look that
    /// failed is made again now.
    pub(crate) fn came_back(&mut self, now: SystemTime) {
        if self.failed {
            self.next = now;
        }
    }

    /// The user chose the menu item or the button in Settings. One that
    /// comes while the app looks by itself is answered by that look.
    pub(crate) fn choose(&mut self) -> Choice {
        match &mut self.doing {
            Doing::Nothing => Choice::Look,
            Doing::Installed => Choice::Restart,
            Doing::Looking { answers } => {
                *answers = true;
                Choice::Nothing
            }
            Doing::Asking | Doing::Downloading => Choice::Nothing,
        }
    }

    /// Begins a look, unless something is under way. The user's joins one
    /// that began since they chose.
    pub(crate) fn begin(&mut self, by: By) -> bool {
        if self.doing != Doing::Nothing {
            if by == By::User {
                self.choose();
            }
            return false;
        }
        self.doing = Doing::Looking {
            answers: by == By::User,
        };
        true
    }

    /// The look ended: with the version of an update, with none, or with an
    /// error. Says whether that is shown; the app is then
    /// [`Doing::Asking`] until [`Self::closed`] or [`Self::download`].
    /// `chance` is a number between 0 and 1 that says how late the next look
    /// comes.
    pub(crate) fn looked(
        &mut self,
        found: Result<Option<&str>, ()>,
        now: SystemTime,
        chance: f64,
    ) -> bool {
        let answers = matches!(self.doing, Doing::Looking { answers: true });
        self.failed = found.is_err();
        self.next = now
            + match found {
                Ok(_) => self.every + (self.every / 8).mul_f64(chance.clamp(0.0, 1.0)),
                Err(()) => AFTER_FAILURE.min(self.every),
            };
        // An update found before is still there when a look fails.
        if let Ok(found) = found {
            self.known = found.map(str::to_owned);
        }
        let shown = match found {
            Ok(Some(version)) => answers || self.asked.as_deref() != Some(version),
            _ => answers,
        };
        if let (true, Ok(Some(version))) = (shown, found) {
            self.asked = Some(version.to_owned());
        }
        self.doing = if shown { Doing::Asking } else { Doing::Nothing };
        shown
    }

    /// The user took the update.
    pub(crate) fn download(&mut self) {
        self.doing = Doing::Downloading;
    }

    /// The answer was read, the update was left for later, or it could not
    /// be installed.
    pub(crate) fn closed(&mut self) {
        self.doing = Doing::Nothing;
    }

    pub(crate) fn installed(&mut self) {
        self.doing = Doing::Installed;
    }

    pub(crate) fn item(&self) -> Item {
        let (label, enabled) = match &self.doing {
            Doing::Looking { .. } => ("Checking for Updates…".to_owned(), false),
            Doing::Downloading => ("Downloading Update…".to_owned(), false),
            Doing::Installed => ("Restart to Update".to_owned(), true),
            doing => (
                match &self.known {
                    Some(version) => format!("Install Update {version}…"),
                    None => "Check for Updates…".to_owned(),
                },
                *doing == Doing::Nothing,
            ),
        };
        Item { label, enabled }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: Duration = Duration::from_secs(60);

    fn start() -> SystemTime {
        SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000_000)
    }

    fn checks() -> Checks {
        Checks::new(start(), EVERY)
    }

    fn label(checks: &Checks) -> (String, bool) {
        let Item { label, enabled } = checks.item();
        (label, enabled)
    }

    /// The app's own look, right when it is due.
    fn looks(checks: &mut Checks, found: Result<Option<&str>, ()>, now: SystemTime) -> bool {
        assert_eq!(checks.wait(now), Some(Duration::ZERO), "not due");
        assert!(checks.begin(By::App));
        checks.looked(found, now, 0.0)
    }

    #[test]
    fn the_app_looks_at_its_start_and_then_every_few_hours() {
        let mut checks = checks();
        assert!(!looks(&mut checks, Ok(None), start()));
        assert_eq!(checks.wait(start()), Some(EVERY));
        assert_eq!(checks.wait(start() + EVERY - MINUTE), Some(MINUTE));
        assert!(!looks(&mut checks, Ok(None), start() + EVERY));

        // Later by what chance says, within bounds.
        let now = start() + EVERY * 2;
        assert!(checks.begin(By::App));
        checks.looked(Ok(None), now, 0.5);
        assert_eq!(checks.wait(now), Some(EVERY + EVERY / 16));
        assert!(checks.begin(By::User));
        checks.looked(Ok(None), now, 9.0);
        checks.closed();
        assert_eq!(checks.wait(now), Some(EVERY + EVERY / 8));
    }

    #[test]
    fn a_look_slept_through_is_due_on_waking_and_one_not_due_is_not() {
        let mut checks = checks();
        looks(&mut checks, Ok(None), start());
        checks.came_back(start() + MINUTE);
        assert_eq!(checks.wait(start() + MINUTE), Some(EVERY - MINUTE));
        checks.came_back(start() + EVERY * 3);
        assert_eq!(checks.wait(start() + EVERY * 3), Some(Duration::ZERO));
    }

    #[test]
    fn a_look_that_failed_is_made_again_soon_and_at_once_when_the_network_is_back() {
        let mut checks = checks();
        assert!(!looks(&mut checks, Err(()), start()), "an error is shown");
        assert_eq!(checks.wait(start()), Some(AFTER_FAILURE));
        checks.came_back(start() + MINUTE);
        assert!(!looks(&mut checks, Ok(None), start() + MINUTE));
        assert_eq!(checks.wait(start() + MINUTE), Some(EVERY));
    }

    #[test]
    fn a_clock_put_back_does_not_put_off_the_next_look() {
        let mut checks = checks();
        looks(&mut checks, Ok(None), start());
        assert_eq!(checks.wait(start() - EVERY * 50), Some(Duration::ZERO));
    }

    #[test]
    fn what_the_user_asks_for_is_always_answered() {
        for found in [Ok(None), Err(()), Ok(Some("2.1.0"))] {
            for _ in 0..2 {
                let mut checks = checks();
                assert_eq!(checks.choose(), Choice::Look);
                assert!(checks.begin(By::User));
                assert!(checks.looked(found, start(), 0.0));
                checks.closed();
                assert!(checks.begin(By::User));
                assert!(checks.looked(found, start(), 0.0));
            }
        }
    }

    #[test]
    fn a_choice_during_the_app_s_own_look_is_answered_by_it() {
        let mut checks = checks();
        assert!(checks.begin(By::App));
        assert_eq!(checks.choose(), Choice::Nothing);
        assert!(!checks.begin(By::User), "a second look");
        assert!(checks.looked(Ok(None), start(), 0.0));
    }

    #[test]
    fn one_look_one_question_and_one_download_at_a_time() {
        let mut checks = checks();
        assert!(checks.begin(By::User));
        assert!(!checks.begin(By::User));
        assert!(!checks.begin(By::App));
        assert_eq!(checks.wait(start() + EVERY * 2), None);
        assert!(checks.looked(Ok(Some("2.1.0")), start(), 0.0));
        // The question is open, for days if need be.
        assert_eq!(checks.choose(), Choice::Nothing);
        assert!(!checks.begin(By::App));
        assert_eq!(checks.wait(start() + EVERY * 9), None);
        checks.download();
        assert_eq!(checks.choose(), Choice::Nothing);
        assert!(!checks.begin(By::App));
        assert_eq!(checks.wait(start() + EVERY * 9), None);
        checks.closed();
        assert!(checks.begin(By::App));
    }

    #[test]
    fn an_update_left_for_later_is_asked_about_again_only_when_chosen() {
        let mut checks = checks();
        assert!(looks(&mut checks, Ok(Some("2.1.0")), start()));
        checks.closed();
        assert!(!looks(&mut checks, Ok(Some("2.1.0")), start() + EVERY));
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));

        assert_eq!(checks.choose(), Choice::Look);
        assert!(checks.begin(By::User));
        assert!(checks.looked(Ok(Some("2.1.0")), start() + EVERY, 0.0));
        checks.closed();

        // A newer one is another question.
        assert!(looks(&mut checks, Ok(Some("2.2.0")), start() + EVERY * 2));
        checks.closed();
        assert_eq!(label(&checks), ("Install Update 2.2.0…".into(), true));
    }

    #[test]
    fn the_item_says_what_is_under_way() {
        let mut checks = checks();
        assert_eq!(label(&checks), ("Check for Updates…".into(), true));
        checks.begin(By::User);
        assert_eq!(label(&checks), ("Checking for Updates…".into(), false));
        checks.looked(Ok(Some("2.1.0")), start(), 0.0);
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), false));
        checks.download();
        assert_eq!(label(&checks), ("Downloading Update…".into(), false));
        // It could not be installed: still there to be tried again.
        checks.closed();
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        // A look that fails does not take it away, one that finds none does.
        checks.begin(By::User);
        checks.looked(Err(()), start(), 0.0);
        checks.closed();
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        checks.begin(By::User);
        checks.looked(Ok(None), start(), 0.0);
        checks.closed();
        assert_eq!(label(&checks), ("Check for Updates…".into(), true));
    }

    #[test]
    fn an_installed_update_is_restarted_into_and_nothing_more_is_looked_for() {
        let mut checks = checks();
        looks(&mut checks, Ok(Some("2.1.0")), start());
        checks.download();
        checks.installed();
        assert_eq!(label(&checks), ("Restart to Update".into(), true));
        assert_eq!(checks.choose(), Choice::Restart);
        assert_eq!(checks.wait(start() + EVERY * 9), None);
        assert!(!checks.begin(By::App));
    }
}
