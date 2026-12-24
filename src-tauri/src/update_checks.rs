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
//!
//! Someone who asks while an update is known is offered that one at once, and
//! the look goes on behind the question: a newer version takes its place
//! there, and so does the answer that there is none any more.
//!
//! One question at a time, and it holds nothing up: the app goes on looking
//! while one is open, and a newer version found meanwhile takes the place of
//! the one asked about in the question that is open. An update the app
//! found by itself while its window is not on screen (minimized, or in the
//! tray) waits until the window is back, and is only named by the menu item
//! meanwhile.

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

/// What is open for the user to answer.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Open {
    /// Whether to install this version.
    Offer(String),
    /// That there is no update, or why none could be found or installed.
    Answer,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Installing {
    Downloading,
    /// The update is in place, and takes effect at the next start. Nothing
    /// is looked for any more in this run.
    Installed,
}

/// What the end of a look shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Show {
    Nothing,
    /// Asks whether to install this version; `asked` says whether the user
    /// asked for the look, and waits for the answer.
    Offer {
        version: String,
        asked: bool,
    },
    /// The question that is open asks about this newer version now.
    Newer(String),
    /// There is no update, or none could be found: the user asked.
    Answer,
}

/// What the menu item says, and whether it can be chosen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Item {
    pub(crate) label: String,
    pub(crate) enabled: bool,
}

/// An update the app knows of that the app does not run yet, for the tile at
/// the top of the rail: shown until a look finds none, and while an
/// installed one waits for the restart.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Pending {
    pub(crate) version: String,
    pub(crate) stage: Stage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Stage {
    /// To be installed.
    Available,
    /// Being downloaded and checked.
    Downloading,
    /// In place, for the next start.
    Installed,
}

/// What choosing the menu item does.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Choice {
    Look,
    /// Brings the question or answer that is open to the front.
    Show,
    /// Restarts into the installed update.
    Restart,
    /// A look or a download is under way, and goes on.
    Nothing,
}

#[derive(Debug)]
pub(crate) struct Checks {
    every: Duration,
    /// A look is under way; whether the user waits for its answer.
    looking: Option<bool>,
    open: Option<Open>,
    installing: Option<Installing>,
    /// The update found last, as long as it is not installed.
    known: Option<String>,
    /// The version being downloaded: a look that ends meanwhile may know a
    /// newer one.
    taken: Option<String>,
    /// The version the app has asked about: not asked again by itself.
    asked: Option<String>,
    /// An update the app found by itself, to be asked about once the window
    /// is back on screen, or the question or answer open now is closed.
    waiting: Option<String>,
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
            looking: None,
            open: None,
            installing: None,
            known: None,
            taken: None,
            asked: None,
            waiting: None,
            next: now,
            longest: every + every / 8,
            failed: false,
        }
    }

    /// How long until the app looks by itself; `None` while a look or an
    /// update under way has to end first. A question that is open does not
    /// hold it up.
    pub(crate) fn wait(&self, now: SystemTime) -> Option<Duration> {
        if self.looking.is_some() || self.installing.is_some() {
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
        match (self.installing, &mut self.looking) {
            (Some(Installing::Installed), _) => Choice::Restart,
            (Some(Installing::Downloading), _) => Choice::Nothing,
            (None, Some(answers)) => {
                *answers = true;
                Choice::Nothing
            }
            (None, None) if self.open.is_some() => Choice::Show,
            (None, None) => Choice::Look,
        }
    }

    /// Begins a look, unless one or an update is under way. The user's
    /// joins one that began since they chose.
    pub(crate) fn begin(&mut self, by: By) -> bool {
        if self.looking.is_some() || self.installing.is_some() {
            if by == By::User {
                self.choose();
            }
            return false;
        }
        self.looking = Some(by == By::User);
        true
    }

    /// Someone asks, and an update is known: it is offered while the look
    /// goes on.
    pub(crate) fn offer_known(&mut self) -> Option<String> {
        if self.open.is_some() || self.installing.is_some() {
            return None;
        }
        let version = self.known.clone()?;
        self.waiting = None;
        self.offer(&version, true);
        Some(version)
    }

    /// The look ended: with the version of an update, with none, or with an
    /// error. Says what is shown of it; the window is `on_screen` when it is
    /// neither minimized nor hidden. `chance` is a number between 0 and 1
    /// that says how late the next look comes.
    pub(crate) fn looked(
        &mut self,
        found: Result<Option<&str>, ()>,
        now: SystemTime,
        chance: f64,
        on_screen: bool,
    ) -> Show {
        let answers = self.looking.take() == Some(true);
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
        if self.installing.is_some() {
            return Show::Nothing;
        }
        let Ok(Some(version)) = found else {
            if found.is_ok() {
                self.waiting = None;
            }
            // An offer someone asked for is not one any more when there is no
            // update; when none could be found, it still stands.
            let stands = match &self.open {
                None => false,
                Some(Open::Offer(_)) => found.is_err(),
                Some(Open::Answer) => true,
            };
            if answers && !stands {
                self.open = Some(Open::Answer);
                return Show::Answer;
            }
            return Show::Nothing;
        };
        let new = self.asked.as_deref() != Some(version);
        match &self.open {
            Some(Open::Offer(open)) if open == version => Show::Nothing,
            Some(Open::Offer(_)) => {
                self.open = Some(Open::Offer(version.to_owned()));
                self.asked = Some(version.to_owned());
                Show::Newer(version.to_owned())
            }
            Some(Open::Answer) => {
                if answers || new {
                    self.waiting = Some(version.to_owned());
                }
                Show::Nothing
            }
            None if answers || (new && on_screen) => {
                self.waiting = None;
                self.offer(version, answers)
            }
            None if new => {
                self.waiting = Some(version.to_owned());
                Show::Nothing
            }
            None => Show::Nothing,
        }
    }

    fn offer(&mut self, version: &str, asked: bool) -> Show {
        self.open = Some(Open::Offer(version.to_owned()));
        self.asked = Some(version.to_owned());
        Show::Offer {
            version: version.to_owned(),
            asked,
        }
    }

    /// The window is on screen again, or nothing is open any more: the
    /// update that waited for that, asked about now.
    pub(crate) fn due(&mut self, on_screen: bool) -> Option<String> {
        if !on_screen || self.open.is_some() || self.installing.is_some() {
            return None;
        }
        let version = self.waiting.take()?;
        self.offer(&version, false);
        Some(version)
    }

    /// Whether a look is under way.
    pub(crate) fn looks(&self) -> bool {
        self.looking.is_some()
    }

    /// Whether an update waits to be asked about.
    pub(crate) fn waits(&self) -> bool {
        self.waiting.is_some()
    }

    /// The user took the update. Not twice.
    pub(crate) fn download(&mut self) -> bool {
        if self.installing.is_some() {
            return false;
        }
        self.open = None;
        self.waiting = None;
        self.installing = Some(Installing::Downloading);
        self.taken.clone_from(&self.known);
        true
    }

    /// The answer was read, or the update was left for later: nobody waits
    /// for a look any more.
    pub(crate) fn closed(&mut self) {
        self.open = None;
        if let Some(answers) = &mut self.looking {
            *answers = false;
        }
    }

    /// The update was not installed after all.
    pub(crate) fn not_installed(&mut self) {
        self.installing = None;
        self.taken = None;
    }

    /// The update could not be installed, which is shown.
    pub(crate) fn install_failed(&mut self) {
        self.installing = None;
        self.taken = None;
        self.open = Some(Open::Answer);
    }

    /// The update taken is in place; `taken` names it from now on.
    pub(crate) fn installed(&mut self) {
        self.installing = Some(Installing::Installed);
    }

    /// The update to show on the rail, if the app does not run it yet.
    pub(crate) fn pending(&self) -> Option<Pending> {
        let taken = || self.taken.as_ref().or(self.known.as_ref());
        let (version, stage) = match self.installing {
            Some(Installing::Installed) => (taken(), Stage::Installed),
            Some(Installing::Downloading) => (taken(), Stage::Downloading),
            None => (self.known.as_ref(), Stage::Available),
        };
        Some(Pending {
            version: version?.clone(),
            stage,
        })
    }

    pub(crate) fn item(&self) -> Item {
        let (label, enabled) = match (self.installing, self.looking) {
            (Some(Installing::Installed), _) => ("Restart to Update".to_owned(), true),
            (Some(Installing::Downloading), _) => ("Downloading Update…".to_owned(), false),
            (None, Some(_)) => ("Checking for Updates…".to_owned(), false),
            (None, None) => (
                match &self.known {
                    Some(version) => format!("Install Update {version}…"),
                    None => "Check for Updates…".to_owned(),
                },
                true,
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

    fn pending(version: &str, stage: Stage) -> Option<Pending> {
        Some(Pending {
            version: version.to_owned(),
            stage,
        })
    }

    fn offer(version: &str, asked: bool) -> Show {
        Show::Offer {
            version: version.to_owned(),
            asked,
        }
    }

    /// The app's own look, right when it is due, with the window on screen.
    fn looks(checks: &mut Checks, found: Result<Option<&str>, ()>, now: SystemTime) -> Show {
        looks_while(checks, found, now, true)
    }

    fn looks_while(
        checks: &mut Checks,
        found: Result<Option<&str>, ()>,
        now: SystemTime,
        on_screen: bool,
    ) -> Show {
        assert_eq!(checks.wait(now), Some(Duration::ZERO), "not due");
        assert!(checks.begin(By::App));
        checks.looked(found, now, 0.0, on_screen)
    }

    /// The user's look, from the menu or Settings.
    fn asks(checks: &mut Checks, found: Result<Option<&str>, ()>, on_screen: bool) -> Show {
        assert_eq!(checks.choose(), Choice::Look);
        assert!(checks.begin(By::User));
        checks.looked(found, start(), 0.0, on_screen)
    }

    #[test]
    fn the_app_looks_at_its_start_and_then_every_few_hours() {
        let mut checks = checks();
        assert_eq!(looks(&mut checks, Ok(None), start()), Show::Nothing);
        assert_eq!(checks.wait(start()), Some(EVERY));
        assert_eq!(checks.wait(start() + EVERY - MINUTE), Some(MINUTE));
        assert_eq!(looks(&mut checks, Ok(None), start() + EVERY), Show::Nothing);

        // Later by what chance says, within bounds.
        let now = start() + EVERY * 2;
        assert!(checks.begin(By::App));
        checks.looked(Ok(None), now, 0.5, true);
        assert_eq!(checks.wait(now), Some(EVERY + EVERY / 16));
        assert!(checks.begin(By::User));
        checks.looked(Ok(None), now, 9.0, true);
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
        assert_eq!(looks(&mut checks, Err(()), start()), Show::Nothing);
        assert_eq!(checks.wait(start()), Some(AFTER_FAILURE));
        checks.came_back(start() + MINUTE);
        assert_eq!(
            looks(&mut checks, Ok(None), start() + MINUTE),
            Show::Nothing
        );
        assert_eq!(checks.wait(start() + MINUTE), Some(EVERY));
    }

    #[test]
    fn a_clock_put_back_does_not_put_off_the_next_look() {
        let mut checks = checks();
        looks(&mut checks, Ok(None), start());
        assert_eq!(checks.wait(start() - EVERY * 50), Some(Duration::ZERO));
    }

    #[test]
    fn what_the_user_asks_for_is_always_answered_at_once_on_screen_or_not() {
        for on_screen in [true, false] {
            for _ in 0..2 {
                let mut checks = checks();
                assert_eq!(asks(&mut checks, Ok(None), on_screen), Show::Answer);
                checks.closed();
                assert_eq!(asks(&mut checks, Err(()), on_screen), Show::Answer);
                checks.closed();
                assert_eq!(
                    asks(&mut checks, Ok(Some("2.1.0")), on_screen),
                    offer("2.1.0", true)
                );
                checks.closed();
                assert_eq!(
                    asks(&mut checks, Ok(Some("2.1.0")), on_screen),
                    offer("2.1.0", true)
                );
                checks.closed();
            }
        }
    }

    #[test]
    fn a_choice_during_the_app_s_own_look_is_answered_by_it() {
        let mut checks = checks();
        assert!(checks.begin(By::App));
        assert_eq!(checks.choose(), Choice::Nothing);
        assert!(!checks.begin(By::User), "a second look");
        assert_eq!(checks.looked(Ok(None), start(), 0.0, false), Show::Answer);
    }

    #[test]
    fn one_look_and_one_download_at_a_time() {
        let mut checks = checks();
        assert!(checks.begin(By::User));
        assert!(!checks.begin(By::User));
        assert!(!checks.begin(By::App));
        assert_eq!(checks.wait(start() + EVERY * 2), None);
        checks.looked(Ok(Some("2.1.0")), start(), 0.0, true);
        checks.download();
        assert_eq!(checks.choose(), Choice::Nothing);
        assert!(!checks.begin(By::App));
        assert_eq!(checks.wait(start() + EVERY * 9), None);
        checks.not_installed();
        assert!(checks.begin(By::App));
    }

    #[test]
    fn an_open_question_holds_up_nothing() {
        let mut checks = checks();
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start()),
            offer("2.1.0", false)
        );
        // Open for days: the app goes on looking.
        assert_eq!(checks.wait(start() + EVERY * 2), Some(Duration::ZERO));
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start() + EVERY * 2),
            Show::Nothing
        );
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        // The item brings it to the front.
        assert_eq!(checks.choose(), Choice::Show);
        // The answers too.
        let mut answered = Checks::new(start(), EVERY);
        asks(&mut answered, Ok(None), true);
        assert_eq!(answered.choose(), Choice::Show);
        assert_eq!(answered.wait(start()), Some(EVERY));
        assert_eq!(
            looks(&mut answered, Ok(None), start() + EVERY),
            Show::Nothing
        );
    }

    #[test]
    fn a_newer_version_found_while_the_question_is_open_takes_its_place() {
        let mut checks = checks();
        looks(&mut checks, Ok(Some("2.1.0")), start());
        assert_eq!(
            looks(&mut checks, Ok(Some("2.2.0")), start() + EVERY),
            Show::Newer("2.2.0".into())
        );
        assert_eq!(label(&checks), ("Install Update 2.2.0…".into(), true));
        // Left for later, it is not asked about again by itself.
        checks.closed();
        assert_eq!(checks.due(true), None);
        assert_eq!(
            looks(&mut checks, Ok(Some("2.2.0")), start() + EVERY * 2),
            Show::Nothing
        );
        // Nor the one it replaced.
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start() + EVERY * 3),
            offer("2.1.0", false)
        );
    }

    #[test]
    fn an_update_found_with_an_answer_open_is_asked_about_once_that_is_closed() {
        let mut checks = checks();
        asks(&mut checks, Ok(None), true);
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start() + EVERY),
            Show::Nothing
        );
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        assert_eq!(checks.due(true), None, "two at once");
        checks.closed();
        assert_eq!(checks.due(true), Some("2.1.0".into()));
        assert_eq!(checks.due(true), None);
        checks.closed();
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start() + EVERY * 2),
            Show::Nothing
        );
    }

    #[test]
    fn an_update_found_while_the_window_is_away_is_asked_about_when_it_is_back() {
        let mut checks = checks();
        assert_eq!(
            looks_while(&mut checks, Ok(Some("2.1.0")), start(), false),
            Show::Nothing
        );
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        assert_eq!(checks.due(false), None);
        // Still away at the next look, which finds a newer one.
        assert_eq!(
            looks_while(&mut checks, Ok(Some("2.2.0")), start() + EVERY, false),
            Show::Nothing
        );
        assert_eq!(label(&checks), ("Install Update 2.2.0…".into(), true));
        assert_eq!(checks.due(true), Some("2.2.0".into()));
        assert_eq!(checks.due(true), None, "asked twice");
        checks.closed();
        assert_eq!(checks.due(true), None, "asked twice");
        assert_eq!(
            looks(&mut checks, Ok(Some("2.2.0")), start() + EVERY * 2),
            Show::Nothing
        );
    }

    #[test]
    fn an_update_that_waited_and_is_gone_is_not_asked_about() {
        let mut checks = checks();
        looks_while(&mut checks, Ok(Some("2.1.0")), start(), false);
        looks_while(&mut checks, Err(()), start() + EVERY, false);
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        looks_while(
            &mut checks,
            Ok(None),
            start() + EVERY + AFTER_FAILURE,
            false,
        );
        assert_eq!(checks.due(true), None);
        assert_eq!(label(&checks), ("Check for Updates…".into(), true));
    }

    #[test]
    fn the_user_s_look_asks_about_the_update_that_waited() {
        let mut checks = checks();
        looks_while(&mut checks, Ok(Some("2.1.0")), start(), false);
        assert_eq!(
            asks(&mut checks, Ok(Some("2.1.0")), false),
            offer("2.1.0", true)
        );
        checks.closed();
        assert_eq!(checks.due(true), None, "asked twice");
    }

    #[test]
    fn a_known_update_is_offered_at_once_while_the_app_looks() {
        let known = |found| {
            let mut checks = checks();
            looks(&mut checks, Ok(Some("2.1.0")), start());
            checks.closed();
            assert_eq!(checks.choose(), Choice::Look);
            assert!(checks.begin(By::User));
            assert_eq!(checks.offer_known(), Some("2.1.0".into()));
            assert_eq!(checks.offer_known(), None, "two at once");
            let show = checks.looked(found, start(), 0.0, true);
            (show, checks)
        };
        // The same, a newer one, none any more, and no answer.
        assert_eq!(known(Ok(Some("2.1.0"))).0, Show::Nothing);
        assert_eq!(known(Ok(Some("2.2.0"))).0, Show::Newer("2.2.0".into()));
        assert_eq!(known(Ok(None)).0, Show::Answer);
        assert_eq!(known(Err(())).0, Show::Nothing);

        // Left for later before the look ends: it does not come back.
        let mut checks = checks();
        looks(&mut checks, Ok(Some("2.1.0")), start());
        checks.closed();
        assert!(checks.begin(By::User));
        checks.offer_known();
        checks.closed();
        assert_eq!(
            checks.looked(Ok(Some("2.1.0")), start(), 0.0, true),
            Show::Nothing
        );
        // Taken before it ends: once.
        assert!(checks.begin(By::User));
        checks.offer_known();
        assert!(checks.download());
        assert!(!checks.download(), "installed twice");
        assert_eq!(
            checks.looked(Ok(Some("2.2.0")), start(), 0.0, true),
            Show::Nothing
        );
    }

    #[test]
    fn an_update_left_for_later_is_asked_about_again_only_when_chosen() {
        let mut checks = checks();
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start()),
            offer("2.1.0", false)
        );
        checks.closed();
        assert_eq!(
            looks(&mut checks, Ok(Some("2.1.0")), start() + EVERY),
            Show::Nothing
        );
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));

        assert_eq!(
            asks(&mut checks, Ok(Some("2.1.0")), true),
            offer("2.1.0", true)
        );
        checks.closed();

        // A newer one is another question.
        assert_eq!(
            looks(&mut checks, Ok(Some("2.2.0")), start() + EVERY * 2),
            offer("2.2.0", false)
        );
        checks.closed();
        assert_eq!(label(&checks), ("Install Update 2.2.0…".into(), true));
    }

    #[test]
    fn the_item_says_what_is_under_way() {
        let mut checks = checks();
        assert_eq!(label(&checks), ("Check for Updates…".into(), true));
        checks.begin(By::User);
        assert_eq!(label(&checks), ("Checking for Updates…".into(), false));
        checks.looked(Ok(Some("2.1.0")), start(), 0.0, true);
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        checks.download();
        assert_eq!(label(&checks), ("Downloading Update…".into(), false));
        // It could not be installed: still there to be tried again.
        checks.install_failed();
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        assert_eq!(checks.choose(), Choice::Show);
        checks.closed();
        // A look that fails does not take it away, one that finds none does.
        asks(&mut checks, Err(()), true);
        checks.closed();
        assert_eq!(label(&checks), ("Install Update 2.1.0…".into(), true));
        asks(&mut checks, Ok(None), true);
        checks.closed();
        assert_eq!(label(&checks), ("Check for Updates…".into(), true));
    }

    #[test]
    fn a_look_that_ends_during_the_download_shows_nothing() {
        let mut checks = checks();
        looks(&mut checks, Ok(Some("2.1.0")), start());
        assert!(checks.begin(By::App), "held up by the question");
        checks.download();
        assert_eq!(
            checks.looked(Ok(Some("2.2.0")), start(), 0.0, true),
            Show::Nothing
        );
        assert_eq!(label(&checks), ("Downloading Update…".into(), false));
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
        assert_eq!(checks.due(true), None);
    }

    #[test]
    fn the_rail_shows_an_update_until_the_app_runs_it() {
        let mut checks = checks();
        assert_eq!(checks.pending(), None);
        checks.begin(By::App);
        assert_eq!(checks.pending(), None, "a look finds nothing yet");
        checks.looked(Ok(Some("2.1.0")), start(), 0.0, true);
        assert_eq!(checks.pending(), pending("2.1.0", Stage::Available));
        // Left for later, and through a look that fails.
        checks.closed();
        asks(&mut checks, Err(()), true);
        checks.closed();
        assert_eq!(checks.pending(), pending("2.1.0", Stage::Available));
        // Downloading: the version taken, even when a look ends meanwhile
        // with a newer one.
        assert!(checks.begin(By::App));
        checks.download();
        assert_eq!(checks.pending(), pending("2.1.0", Stage::Downloading));
        checks.looked(Ok(Some("2.2.0")), start(), 0.0, true);
        assert_eq!(checks.pending(), pending("2.1.0", Stage::Downloading));
        // Not installed after all: the newest known, to be taken again.
        checks.not_installed();
        assert_eq!(checks.pending(), pending("2.2.0", Stage::Available));
        checks.download();
        checks.install_failed();
        assert_eq!(checks.pending(), pending("2.2.0", Stage::Available));
        checks.closed();
        // In place for the next start, the version taken, through a look
        // that ended during the download: the tile says to restart, and
        // choosing it restarts, as the menu item does.
        assert!(checks.begin(By::App));
        checks.download();
        checks.looked(Ok(Some("2.3.0")), start(), 0.0, true);
        checks.installed();
        assert_eq!(checks.pending(), pending("2.2.0", Stage::Installed));
        assert_eq!(checks.choose(), Choice::Restart);
        assert_eq!(checks.pending(), pending("2.2.0", Stage::Installed));
    }

    #[test]
    fn the_rail_shows_nothing_once_a_look_finds_no_update() {
        let mut checks = checks();
        looks(&mut checks, Ok(Some("2.1.0")), start());
        checks.closed();
        assert_eq!(checks.pending(), pending("2.1.0", Stage::Available));
        asks(&mut checks, Ok(None), true);
        assert_eq!(checks.pending(), None);
    }
}
