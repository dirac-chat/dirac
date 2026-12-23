//! The order in which an accepted update is installed.
//!
//! Everything that takes long or can fail (the download, the signature check)
//! comes before the question whether to lose a message the web client is
//! still preparing, and that question comes right before what closes the app:
//! the installer on Windows, the restart elsewhere. A message submitted while
//! the update downloads is then asked about too. Before the question the
//! windows stop taking submissions, until the app closes, so that nothing is
//! submitted after it (the Windows installer is checked and unpacked before
//! it closes the app); they take them again if the update is declined or
//! fails to install. The main window's answer that it stopped says whether a
//! message would be lost, as it knows at that instant, and the question goes
//! by that answer. Without an answer the person is asked whether to go on
//! all the same: a window whose page is broken must not keep the update out
//! that mends it.
//!
//! Declined on Windows, the downloaded update is dropped: it is only held in
//! memory, and keeping it for a later quit would run an installer the person
//! did not ask for at that moment. The update stays in the menu, and is
//! offered again at the next start. Declined elsewhere, the update is installed already and takes
//! effect at the next start.

/// The steps the order is made of, so that tests can follow it.
pub(crate) trait Steps {
    type Error;

    /// Downloads the update and checks its signature.
    async fn download(&mut self) -> Result<Vec<u8>, Self::Error>;
    /// Stops the windows taking submissions, and waits until the main window
    /// says it has: then with whether it is still preparing a message that
    /// closing the app would lose. `None` when it did not say so in time.
    async fn hold_submissions(&mut self) -> Option<bool>;
    /// Lets the windows take submissions again.
    fn release_submissions(&mut self);
    /// Asks whether to go on although a message is then lost, or may be
    /// (`known` is false: the window did not say).
    async fn confirm(&mut self, known: bool) -> bool;
    /// Ends what the app must end in order before the installer takes it
    /// over: the page's writes, a session renewal under way, the backend.
    /// The app must end after it.
    async fn end(&mut self);
    /// Installs the update. On Windows the installer closes the app.
    fn install(&mut self, bytes: Vec<u8>) -> Result<(), Self::Error>;
    fn restart(&mut self);
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    /// The installer runs, and has closed the app (Windows).
    Installing,
    Restarted,
    /// Installed; it takes effect at the next start.
    InstalledForNextStart,
    /// Downloaded, then dropped; offered again at the next start.
    Dropped,
}

/// Holds submissions, then goes on when the main window said that no message
/// would be lost, or the person says to go on anyway. When it does not go
/// on, the windows take submissions again.
async fn may_close<S: Steps>(steps: &mut S) -> bool {
    let answer = steps.hold_submissions().await;
    if answer == Some(false) || steps.confirm(answer.is_some()).await {
        return true;
    }
    steps.release_submissions();
    false
}

pub(crate) async fn install<S: Steps>(
    steps: &mut S,
    installer_closes_app: bool,
) -> Result<Outcome, S::Error> {
    let bytes = steps.download().await?;
    if installer_closes_app {
        if !may_close(steps).await {
            return Ok(Outcome::Dropped);
        }
        // The installer ends the process without the app's own end: a
        // session renewal cut off there, its token spent and not stored,
        // would sign the person out.
        steps.end().await;
        if let Err(error) = steps.install(bytes) {
            // The backend has ended: the app starts again, as it was.
            steps.restart();
            return Err(error);
        }
        return Ok(Outcome::Installing);
    }
    steps.install(bytes)?;
    if !may_close(steps).await {
        return Ok(Outcome::InstalledForNextStart);
    }
    steps.restart();
    Ok(Outcome::Restarted)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Records the steps; a message is submitted during the download when
    /// `submitted_while_downloading`, and right before the hold when
    /// `submitted_before_hold`. The main window does not answer the hold
    /// when `unanswered`.
    #[derive(Default)]
    struct Recorded {
        steps: Vec<&'static str>,
        in_hand: bool,
        submitted_while_downloading: bool,
        submitted_before_hold: bool,
        unanswered: bool,
        answer: bool,
        download_fails: bool,
        install_fails: bool,
    }

    impl Steps for Recorded {
        type Error = &'static str;

        async fn download(&mut self) -> Result<Vec<u8>, Self::Error> {
            self.steps.push("download");
            if self.download_fails {
                return Err("bad signature");
            }
            if self.submitted_while_downloading {
                self.in_hand = true;
            }
            Ok(vec![1, 2, 3])
        }

        async fn hold_submissions(&mut self) -> Option<bool> {
            self.steps.push("hold");
            if self.submitted_before_hold {
                self.in_hand = true;
            }
            (!self.unanswered).then_some(self.in_hand)
        }

        fn release_submissions(&mut self) {
            self.steps.push("release");
        }

        async fn confirm(&mut self, known: bool) -> bool {
            self.steps
                .push(if known { "ask" } else { "ask all the same" });
            self.answer
        }

        async fn end(&mut self) {
            self.steps.push("end");
        }

        fn install(&mut self, bytes: Vec<u8>) -> Result<(), Self::Error> {
            assert_eq!(bytes, vec![1, 2, 3]);
            self.steps.push("install");
            if self.install_fails {
                return Err("could not unpack");
            }
            Ok(())
        }

        fn restart(&mut self) {
            self.steps.push("restart");
        }
    }

    fn run(steps: &mut Recorded, installer_closes_app: bool) -> Result<Outcome, &'static str> {
        tauri::async_runtime::block_on(install(steps, installer_closes_app))
    }

    #[test]
    fn a_message_submitted_while_downloading_is_asked_about_before_the_installer() {
        let mut steps = Recorded {
            submitted_while_downloading: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Ok(Outcome::Dropped));
        assert_eq!(steps.steps, ["download", "hold", "ask", "release"]);

        let mut steps = Recorded {
            submitted_while_downloading: true,
            answer: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Ok(Outcome::Installing));
        assert_eq!(steps.steps, ["download", "hold", "ask", "end", "install"]);
    }

    #[test]
    fn submissions_stay_stopped_until_the_installer_closes_the_app() {
        let mut steps = Recorded::default();
        assert_eq!(run(&mut steps, true), Ok(Outcome::Installing));
        assert_eq!(steps.steps, ["download", "hold", "end", "install"]);

        // The installer could not be checked or started: the app, its
        // backend ended, starts again.
        let mut steps = Recorded {
            install_fails: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Err("could not unpack"));
        assert_eq!(
            steps.steps,
            ["download", "hold", "end", "install", "restart"]
        );
    }

    #[test]
    fn the_question_goes_by_what_the_window_answers_to_the_hold() {
        // Nothing was in hand until right before the hold: the window's
        // answer says so, and the question is asked.
        let mut steps = Recorded {
            submitted_before_hold: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Ok(Outcome::Dropped));
        assert_eq!(steps.steps, ["download", "hold", "ask", "release"]);

        let mut steps = Recorded {
            submitted_before_hold: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, false), Ok(Outcome::InstalledForNextStart));
        assert_eq!(
            steps.steps,
            ["download", "install", "hold", "ask", "release"]
        );
    }

    #[test]
    fn a_window_that_does_not_answer_is_asked_about_and_keeps_no_update_out() {
        // On Windows the installer runs only if the person says so.
        let mut steps = Recorded {
            unanswered: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Ok(Outcome::Dropped));
        assert_eq!(
            steps.steps,
            ["download", "hold", "ask all the same", "release"]
        );
        let mut steps = Recorded {
            unanswered: true,
            answer: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Ok(Outcome::Installing));
        assert_eq!(
            steps.steps,
            ["download", "hold", "ask all the same", "end", "install"]
        );

        // Elsewhere the update is in place, and comes at the next start.
        let mut steps = Recorded {
            unanswered: true,
            submitted_while_downloading: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, false), Ok(Outcome::InstalledForNextStart));
        assert_eq!(
            steps.steps,
            ["download", "install", "hold", "ask all the same", "release"]
        );
        let mut steps = Recorded {
            unanswered: true,
            answer: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, false), Ok(Outcome::Restarted));
    }

    #[test]
    fn nothing_in_hand_installs_without_asking() {
        let mut steps = Recorded::default();
        assert_eq!(run(&mut steps, true), Ok(Outcome::Installing));
        assert_eq!(steps.steps, ["download", "hold", "end", "install"]);

        let mut steps = Recorded::default();
        assert_eq!(run(&mut steps, false), Ok(Outcome::Restarted));
        assert_eq!(steps.steps, ["download", "install", "hold", "restart"]);
    }

    #[test]
    fn elsewhere_the_question_comes_before_the_restart() {
        let mut steps = Recorded {
            submitted_while_downloading: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, false), Ok(Outcome::InstalledForNextStart));
        assert_eq!(
            steps.steps,
            ["download", "install", "hold", "ask", "release"]
        );
    }

    #[test]
    fn a_failed_download_asks_nothing() {
        let mut steps = Recorded {
            in_hand: true,
            download_fails: true,
            ..Default::default()
        };
        assert_eq!(run(&mut steps, true), Err("bad signature"));
        assert_eq!(steps.steps, ["download"]);
    }
}
