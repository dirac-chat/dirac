//! What the system's call screen and the page's call have to tell each other.
//!
//! Both may change a call: the page's buttons, and the system's screen, a
//! headset or a phone call that comes in between. Each change is told to the
//! other side once and never comes back as an echo. What is asked of the
//! system is an [`Act`], what the user asked there an [`Asked`]. The system's
//! side is `ios_callkit.rs`.

use std::collections::HashMap;

/// A call of the page, as the system shows it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Shown {
    /// The account and the room, by which a ring becomes the call that answers it.
    pub place: String,
    /// The person in a direct chat, or the room.
    pub name: String,
    /// Whether the camera is on.
    pub video: bool,
    /// Whether it is with the one person of a direct chat.
    pub direct: bool,
    pub muted: bool,
    /// Whether the call has its connection.
    pub connected: bool,
}

/// Whether a call's sound belongs on the speaker, and whether the user has put
/// it elsewhere: then it stays there for the rest of the call.
#[derive(Default)]
pub struct Sound {
    loud: Option<bool>,
    chosen: bool,
}

impl Sound {
    /// It belongs on the speaker, or at the ear. Gives which if that is to be
    /// set.
    pub fn belongs(&mut self, loud: bool) -> Option<bool> {
        if self.loud == Some(loud) || (self.chosen && self.loud.is_some()) {
            return None;
        }
        self.loud = Some(loud);
        Some(loud)
    }

    pub fn chosen(&mut self) {
        self.chosen = true;
    }
}

/// Why a call or a ring is over.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Over {
    /// The user ended it in the page.
    Ended,
    /// The others did, or the ring stopped.
    ByOthers,
    /// Nobody answered in time.
    Unanswered,
    /// Another device of the user answered it.
    Elsewhere,
    Failed,
}

/// What is asked of the system.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Act {
    /// The user started or joined a call in the page.
    Start,
    /// Its name, or whether it has a picture, is another now.
    Describe,
    Connected,
    Mute(bool),
    /// The user goes on with a held call.
    GoOn,
    Over(Over),
}

/// What the user, or a phone call, asked for on the system's side.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Asked {
    Answer,
    Decline,
    End,
    Mute(bool),
    /// While held a call takes and gives no sound and no picture.
    Hold(bool),
}

struct Call {
    /// What the system knows it by.
    number: String,
    place: String,
    /// The system was asked to start it, and has not said whether it does.
    asked_to_start: bool,
    /// The system ended it before that.
    ended_early: bool,
    /// The system does not show it: nothing it says is about this call.
    refused: bool,
    /// It began as a ring, which is connected for the system once answered.
    incoming: bool,
    ringing: bool,
    held: bool,
    shown: Option<Shown>,
    /// What the system shows, or was asked to.
    muted: bool,
    connected: bool,
}

/// The calls and rings the system knows of, by their IDs.
#[derive(Default)]
pub struct Calls(HashMap<String, Call>);

impl Calls {
    /// A ring in `place` the system is to show, under `number`. `false` if it
    /// has it.
    pub fn ring(&mut self, id: &str, place: &str, number: &str) -> bool {
        self.add(id, place, number, true)
    }

    fn add(&mut self, id: &str, place: &str, number: &str, ringing: bool) -> bool {
        if self.0.contains_key(id) {
            return false;
        }
        let call = Call {
            number: number.to_owned(),
            place: place.to_owned(),
            asked_to_start: !ringing,
            ended_early: false,
            refused: false,
            incoming: ringing,
            ringing,
            held: false,
            shown: None,
            muted: false,
            connected: false,
        };
        self.0.insert(id.to_owned(), call);
        true
    }

    pub fn number(&self, id: &str) -> Option<&str> {
        self.0.get(id).map(|call| call.number.as_str())
    }

    /// The ID of what the system knows as `number`.
    pub fn id(&self, number: &str) -> Option<String> {
        self.0
            .iter()
            .find(|(_, call)| call.number == number)
            .map(|(id, _)| id.clone())
    }

    /// The page's call is as `shown`; `number` is the system's for it if it is
    /// new. One in the place of a ring answers it, here or on the system's
    /// screen: the ring is that call from then on, under the call's ID.
    pub fn show(&mut self, id: &str, number: &str, shown: Shown) -> Vec<Act> {
        let mut acts = Vec::new();
        if !self.0.contains_key(id) {
            let ring = self
                .0
                .iter()
                .find(|(_, call)| {
                    call.incoming && call.shown.is_none() && call.place == shown.place
                })
                .map(|(ring, _)| ring.clone());
            if let Some(call) = ring.and_then(|ring| self.0.remove(&ring)) {
                self.0.insert(id.to_owned(), call);
            }
        }
        if self.add(id, &shown.place, number, false) {
            acts.push(Act::Start);
        }
        let call = self.0.get_mut(id).expect("it was just added");
        call.ringing = false;
        let described = |shown: &Shown| (shown.name.clone(), shown.video);
        if call
            .shown
            .as_ref()
            .is_none_or(|before| described(before) != described(&shown))
        {
            acts.push(Act::Describe);
        }
        if shown.connected && !call.connected {
            call.connected = true;
            if !call.incoming {
                acts.push(Act::Connected);
            }
        }
        // A held call has nothing on, whatever the user chose; it is told once
        // the call goes on.
        if !call.held && call.muted != shown.muted {
            call.muted = shown.muted;
            acts.push(Act::Mute(shown.muted));
        }
        call.shown = Some(shown);
        if call.refused {
            acts.clear();
        }
        acts
    }

    /// The system takes a call of the page. Gives its end where that came first.
    pub fn taken(&mut self, id: &str) -> Option<Asked> {
        let call = self.0.get_mut(id)?;
        call.asked_to_start = false;
        call.ended_early.then(|| {
            self.0.remove(id);
            Asked::End
        })
    }

    /// The system does not take a call of the page: that goes on without it,
    /// also where the system has ended it already. Gives the end of a hold that
    /// the page was told of.
    pub fn refused(&mut self, id: &str) -> Option<Asked> {
        let call = self.0.get_mut(id)?;
        call.asked_to_start = false;
        call.refused = true;
        std::mem::take(&mut call.held).then_some(Asked::Hold(false))
    }

    /// Whether the system has ended the call, by its number there, and not yet
    /// said whether it takes it.
    pub fn ended_early(&self, number: &str) -> bool {
        self.0
            .values()
            .any(|call| call.number == number && call.asked_to_start && call.ended_early)
    }

    /// The numbers of all such calls.
    pub fn all_ended_early(&self) -> Vec<String> {
        self.0
            .values()
            .map(|call| call.number.clone())
            .filter(|number| self.ended_early(number))
            .collect()
    }

    /// The system never said whether it takes the call it ended: then the end
    /// counts.
    pub fn unanswered(&mut self, number: &str) -> Option<(String, Asked)> {
        if !self.ended_early(number) {
            return None;
        }
        let id = self.id(number)?;
        self.taken(&id).map(|ended| (id, ended))
    }

    /// The user goes on with a held call from the page.
    pub fn go_on(&self, id: &str) -> Option<Act> {
        self.0.get(id).filter(|call| call.held).map(|_| Act::GoOn)
    }

    /// A call or ring is over. Gives the system's number for it, if the system
    /// does not know that yet.
    pub fn over(&mut self, id: &str) -> Option<String> {
        let call = self.0.remove(id)?;
        (!call.refused).then_some(call.number)
    }

    /// The system wants `asked` done. Gives what the page is to be told, which
    /// is nothing where the page asked for it.
    pub fn asked(&mut self, id: &str, asked: Asked) -> Option<Asked> {
        let call = self.0.get_mut(id).filter(|call| !call.refused)?;
        match asked {
            Asked::Answer => std::mem::take(&mut call.ringing).then_some(asked),
            // Nobody can have ended there what is not shown there yet: iOS ends
            // some calls just before it says that it refuses them.
            Asked::Decline | Asked::End if call.asked_to_start => {
                call.ended_early = true;
                None
            }
            Asked::Decline | Asked::End => {
                let ringing = call.ringing;
                self.0.remove(id);
                Some(if ringing { Asked::Decline } else { Asked::End })
            }
            Asked::Mute(muted) => {
                let news = call.muted != muted;
                call.muted = muted;
                news.then_some(asked)
            }
            Asked::Hold(held) => {
                let news = call.held != held;
                call.held = held;
                news.then_some(asked)
            }
        }
    }

    /// After a hold: whether the system shows another choice than the user's.
    pub fn after_hold(&mut self, id: &str) -> Option<Act> {
        let call = self.0.get_mut(id).filter(|call| !call.held)?;
        let muted = call.shown.as_ref()?.muted;
        (call.muted != muted).then(|| {
            call.muted = muted;
            Act::Mute(muted)
        })
    }

    pub fn shown(&self, id: &str) -> Option<&Shown> {
        self.0.get(id)?.shown.as_ref()
    }

    /// Whether the page has a call, and not only a ring.
    pub fn any_shown(&self) -> bool {
        self.0.values().any(|call| call.shown.is_some())
    }

    /// The system ends all it knows of.
    pub fn reset(&mut self) -> Vec<(String, Asked)> {
        self.0
            .extract_if(|_, call| {
                call.ended_early |= call.asked_to_start;
                !call.refused && !call.asked_to_start
            })
            .map(|(id, call)| match call.ringing {
                true => (id, Asked::Decline),
                false => (id, Asked::End),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shown(muted: bool, connected: bool) -> Shown {
        Shown {
            place: "ada hall".to_owned(),
            name: "Harbor".to_owned(),
            video: false,
            direct: true,
            muted,
            connected,
        }
    }

    #[test]
    fn the_camera_moves_the_sound_until_the_user_does() {
        let mut sound = Sound::default();
        assert_eq!(sound.belongs(false), Some(false));
        assert_eq!(sound.belongs(false), None);
        assert_eq!(sound.belongs(true), Some(true));
        assert_eq!(sound.belongs(false), Some(false));
        sound.chosen();
        assert_eq!(sound.belongs(true), None);
        assert_eq!(sound.belongs(false), None);
    }

    #[test]
    fn a_call_of_the_page_is_told_once() {
        let mut calls = Calls::default();
        assert_eq!(
            calls.show("a", "1", shown(false, false)),
            [Act::Start, Act::Describe]
        );
        assert_eq!(calls.show("a", "2", shown(false, true)), [Act::Connected]);
        assert_eq!(calls.show("a", "3", shown(false, true)), []);
        // A reconnect is the same call.
        assert_eq!(calls.show("a", "4", shown(false, false)), []);
        assert_eq!(calls.show("a", "5", shown(false, true)), []);
        assert_eq!(calls.number("a"), Some("1"));
        assert_eq!(calls.id("1").as_deref(), Some("a"));

        let camera = Shown {
            video: true,
            ..shown(false, true)
        };
        assert_eq!(calls.show("a", "6", camera), [Act::Describe]);
        assert_eq!(calls.over("a").as_deref(), Some("1"));
        assert_eq!(calls.over("a"), None);
    }

    #[test]
    fn a_mute_never_comes_back_to_the_side_it_came_from() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, true));
        // In the page: the system is asked, and performs it.
        assert_eq!(calls.show("a", "1", shown(true, true)), [Act::Mute(true)]);
        assert_eq!(calls.asked("a", Asked::Mute(true)), None);
        // On the system's screen: the page is told, and says that it is so.
        assert_eq!(
            calls.asked("a", Asked::Mute(false)),
            Some(Asked::Mute(false))
        );
        assert_eq!(calls.show("a", "1", shown(false, true)), []);
    }

    #[test]
    fn an_answered_ring_becomes_the_call() {
        let mut calls = Calls::default();
        assert!(calls.ring("a", "ada hall", "1"));
        assert!(!calls.ring("a", "ada hall", "2"), "it rings once");
        assert_eq!(calls.asked("a", Asked::Answer), Some(Asked::Answer));
        assert_eq!(calls.asked("a", Asked::Answer), None);
        let acts = calls.show("a", "3", shown(false, false));
        assert_eq!(acts, [Act::Describe], "the system has it already");
        assert_eq!(calls.show("a", "3", shown(false, true)), []);
        assert_eq!(calls.number("a"), Some("1"));
        assert_eq!(calls.asked("a", Asked::End), Some(Asked::End));
        assert_eq!(calls.asked("a", Asked::End), None);
    }

    #[test]
    fn a_ring_becomes_the_call_in_its_place_and_no_other() {
        let mut calls = Calls::default();
        calls.ring("ring", "ada hall", "1");
        calls.ring("other", "ada garden", "2");
        assert_eq!(calls.asked("ring", Asked::Answer), Some(Asked::Answer));
        // The page has a name of its own for the call.
        assert_eq!(calls.show("call", "3", shown(false, true)), [Act::Describe]);
        assert_eq!(calls.number("call"), Some("1"));
        // The ring is over for the backend, and the call goes on.
        assert_eq!(calls.over("ring"), None);
        assert_eq!(calls.id("1").as_deref(), Some("call"));
        assert_eq!(calls.asked("other", Asked::End), Some(Asked::Decline));
    }

    #[test]
    fn a_ring_that_is_ended_is_declined() {
        let mut calls = Calls::default();
        calls.ring("a", "ada hall", "1");
        assert_eq!(calls.asked("a", Asked::End), Some(Asked::Decline));
        assert_eq!(calls.over("a"), None);
    }

    #[test]
    fn a_ring_answered_on_the_card_becomes_the_call() {
        let mut calls = Calls::default();
        calls.ring("a", "ada hall", "1");
        assert_eq!(calls.show("a", "2", shown(false, true)), [Act::Describe]);
        assert_eq!(calls.asked("a", Asked::End), Some(Asked::End));
    }

    #[test]
    fn who_was_muted_before_a_phone_call_is_so_after_it() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(true, true));
        assert_eq!(calls.go_on("a"), None, "it is not held");
        assert_eq!(calls.asked("a", Asked::Hold(true)), Some(Asked::Hold(true)));
        assert_eq!(calls.go_on("a"), Some(Act::GoOn));
        // Whatever the page says meanwhile is not the user's muting.
        assert_eq!(calls.show("a", "1", shown(false, true)), []);
        assert_eq!(calls.show("a", "1", shown(true, true)), []);
        assert_eq!(
            calls.asked("a", Asked::Hold(false)),
            Some(Asked::Hold(false))
        );
        assert_eq!(calls.after_hold("a"), None);

        // Muted by the user while held, in the page.
        calls.asked("a", Asked::Mute(false));
        calls.asked("a", Asked::Hold(true));
        assert_eq!(calls.show("a", "1", shown(true, true)), []);
        assert_eq!(calls.after_hold("a"), None, "still held");
        calls.asked("a", Asked::Hold(false));
        assert_eq!(calls.after_hold("a"), Some(Act::Mute(true)));
        assert_eq!(calls.after_hold("a"), None);
    }

    #[test]
    fn a_call_the_system_refuses_goes_on_without_it() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, false));
        calls.refused("a");
        // It may reset all it has right after.
        assert_eq!(calls.reset(), []);
        assert_eq!(calls.asked("a", Asked::End), None);
        assert_eq!(calls.show("a", "2", shown(true, true)), []);
        assert!(calls.any_shown());
        assert_eq!(calls.over("a"), None, "there is nothing to end there");
        assert!(!calls.any_shown());
    }

    #[test]
    fn a_call_ended_before_it_is_refused_goes_on() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, false));
        assert_eq!(calls.asked("a", Asked::End), None, "it may be refused");
        assert_eq!(calls.reset(), []);
        assert_eq!(calls.refused("a"), None);
        assert_eq!(calls.unanswered("1"), None, "it was refused");
        assert_eq!(calls.show("a", "2", shown(false, true)), [], "the same one");
        assert!(calls.any_shown());

        // The user hangs up before the system has said anything.
        calls.show("b", "3", shown(false, false));
        assert_eq!(calls.over("b").as_deref(), Some("3"));
        assert_eq!(calls.taken("b"), None);
    }

    #[test]
    fn a_call_ended_and_never_answered_for_is_over() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, false));
        assert_eq!(calls.unanswered("1"), None, "it was not ended");
        calls.asked("a", Asked::End);
        assert_eq!(calls.all_ended_early(), ["1"]);
        assert_eq!(calls.unanswered("1"), Some(("a".to_owned(), Asked::End)));
        assert!(!calls.any_shown());
        assert_eq!(calls.taken("a"), None, "an answer after all");
    }

    #[test]
    fn a_refused_call_is_not_held() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, false));
        assert_eq!(calls.asked("a", Asked::Hold(true)), Some(Asked::Hold(true)));
        assert_eq!(calls.refused("a"), Some(Asked::Hold(false)));
        assert_eq!(calls.refused("a"), None);
    }

    #[test]
    fn a_call_ended_before_it_is_taken_is_over_then() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, false));
        assert_eq!(calls.asked("a", Asked::End), None);
        assert_eq!(calls.taken("a"), Some(Asked::End));
        assert!(!calls.any_shown());

        calls.show("b", "2", shown(false, false));
        assert_eq!(calls.taken("b"), None);
        assert_eq!(calls.asked("b", Asked::End), Some(Asked::End));
    }

    #[test]
    fn a_reset_ends_everything() {
        let mut calls = Calls::default();
        calls.ring("a", "ada garden", "1");
        calls.show("b", "2", shown(false, true));
        calls.taken("b");
        let mut over = calls.reset();
        over.sort_by(|one, other| one.0.cmp(&other.0));
        assert_eq!(
            over,
            [
                ("a".to_owned(), Asked::Decline),
                ("b".to_owned(), Asked::End)
            ]
        );
        assert_eq!(calls.id("1"), None);
    }
}
