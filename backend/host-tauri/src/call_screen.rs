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

impl Asked {
    /// What the page and a call of our own know it by; nothing for a ring's.
    pub fn word(self) -> Option<&'static str> {
        Some(match self {
            Asked::End => "end",
            Asked::Mute(true) => "mute",
            Asked::Mute(false) => "unmute",
            Asked::Hold(true) => "hold",
            Asked::Hold(false) => "resume",
            Asked::Answer | Asked::Decline => return None,
        })
    }
}

struct Call {
    /// What the system knows it by.
    number: String,
    place: String,
    /// The system was asked to show it, and has not said whether it does.
    unsettled: bool,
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

impl Call {
    /// What it is to end it: a ring is declined.
    fn end(&self) -> Asked {
        match self.ringing {
            true => Asked::Decline,
            false => Asked::End,
        }
    }
}

/// The calls and rings the system knows of, by their IDs.
#[derive(Default)]
pub struct Calls {
    all: HashMap<String, Call>,
    /// The page's call that ended without the page. It may stand still and
    /// speak of it once more as it wakes, before it hears of the end.
    over_already: Option<String>,
    /// Whether the user is muted in a call that does not run in the page, by
    /// whoever sends their sound: then the page's word on it does not count.
    muted: Option<bool>,
    /// The mutes and unmutes asked of the system and not answered yet, oldest
    /// first: its number for the request, and the call.
    open: Vec<(String, String)>,
}

impl Calls {
    /// A ring in `place` the system is to show, under `number`. `false` if it
    /// has it.
    pub fn ring(&mut self, id: &str, place: &str, number: &str) -> bool {
        self.add(id, place, number, true)
    }

    fn add(&mut self, id: &str, place: &str, number: &str, ringing: bool) -> bool {
        if self.all.contains_key(id) {
            return false;
        }
        let call = Call {
            number: number.to_owned(),
            place: place.to_owned(),
            unsettled: true,
            ended_early: false,
            refused: false,
            incoming: ringing,
            ringing,
            held: false,
            shown: None,
            muted: false,
            connected: false,
        };
        self.all.insert(id.to_owned(), call);
        true
    }

    pub fn number(&self, id: &str) -> Option<&str> {
        self.all.get(id).map(|call| call.number.as_str())
    }

    /// The ID of what the system knows as `number`.
    pub fn id(&self, number: &str) -> Option<String> {
        self.all
            .iter()
            .find(|(_, call)| call.number == number)
            .map(|(id, _)| id.clone())
    }

    /// The page's call is as `shown`; `number` is the system's for it if it is
    /// new. One in the place of a ring answers it, here or on the system's
    /// screen: the ring is that call from then on, under the call's ID.
    pub fn show(&mut self, id: &str, number: &str, mut shown: Shown) -> Vec<Act> {
        let mut acts = Vec::new();
        shown.muted = self.muted.unwrap_or(shown.muted);
        if self.has_ended(id) {
            return acts;
        }
        self.over_already = None;
        if !self.all.contains_key(id) {
            let ring = self
                .all
                .iter()
                .find(|(_, call)| {
                    call.incoming && call.shown.is_none() && call.place == shown.place
                })
                .map(|(ring, _)| ring.clone());
            if let Some(call) = ring.and_then(|ring| self.all.remove(&ring)) {
                self.all.insert(id.to_owned(), call);
            }
        }
        if self.add(id, &shown.place, number, false) {
            acts.push(Act::Start);
        }
        let call = self.all.get_mut(id).expect("it was just added");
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

    /// The system shows a call or a ring. Gives its end where that came first.
    pub fn taken(&mut self, id: &str) -> Option<Asked> {
        let call = self.all.get_mut(id)?;
        call.unsettled = false;
        // Refused by then is one the user went on with.
        if !call.ended_early || call.refused {
            return None;
        }
        Some(self.end(id))
    }

    /// The system does not show a ring, by its number there: nobody declined
    /// it. Gives the ID of the call that answered it meanwhile, which goes on
    /// without the system, and the end of a hold as [`Self::refused`] does.
    pub fn ring_refused(&mut self, number: &str) -> Option<(String, Option<Asked>)> {
        let id = self.id(number)?;
        if self.shown(&id).is_none() {
            self.all.remove(&id);
            return None;
        }
        let hold = self.refused(&id);
        Some((id, hold))
    }

    /// The system does not take a call of the page: that goes on without it,
    /// also where the system has ended it already. Gives the end of a hold that
    /// the page was told of.
    pub fn refused(&mut self, id: &str) -> Option<Asked> {
        let call = self.all.get_mut(id)?;
        call.unsettled = false;
        call.refused = true;
        std::mem::take(&mut call.held).then_some(Asked::Hold(false))
    }

    /// Whether the system does not show the call.
    pub fn is_refused(&self, id: &str) -> bool {
        self.all.get(id).is_some_and(|call| call.refused)
    }

    /// The user goes on with a call the system ended and says nothing more of:
    /// so it was not they who ended it, and it goes on as one that is refused.
    /// Gives the end of its hold.
    pub fn goes_on_alone(&mut self, id: &str) -> Option<Asked> {
        let call = self.all.get(id)?;
        if !call.unsettled || !call.ended_early || !call.held {
            return None;
        }
        self.refused(id)
    }

    /// Whether the system has ended the call, by its number there, and not yet
    /// said whether it takes it.
    pub fn ended_early(&self, number: &str) -> bool {
        self.all
            .values()
            .any(|call| call.number == number && call.unsettled && call.ended_early)
    }

    /// The numbers of all such calls.
    pub fn all_ended_early(&self) -> Vec<String> {
        self.all
            .values()
            .map(|call| call.number.clone())
            .filter(|number| self.ended_early(number))
            .collect()
    }

    /// The system has not said for a while whether it takes the call it ended.
    /// It may be slow to refuse it, and the call go on; or the user ended it
    /// there. Until it is said the call is held, and nobody heard or seen. A
    /// ring has nothing on, and only waits.
    pub fn no_answer_yet(&mut self, number: &str) -> Option<(String, Asked)> {
        if !self.ended_early(number) {
            return None;
        }
        let id = self.id(number)?;
        let call = self.all.get_mut(&id)?;
        call.shown.as_ref()?;
        (!std::mem::replace(&mut call.held, true)).then_some((id, Asked::Hold(true)))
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

    fn end(&mut self, id: &str) -> Asked {
        let call = self.all.remove(id).expect("it was just looked at");
        self.open.retain(|(_, call)| call != id);
        if call.shown.is_some() {
            self.ended(id);
        }
        call.end()
    }

    /// The call `id` ended without the page, which is told so and answers by
    /// ending it ([`Self::over`]).
    pub fn ended(&mut self, id: &str) {
        self.over_already = Some(id.to_owned());
    }

    /// Whether what the page says of `id` is of a call that has ended.
    pub fn has_ended(&self, id: &str) -> bool {
        self.over_already.as_deref() == Some(id)
    }

    /// A mute or unmute of the call `id` is asked of the system, as `request`.
    pub fn asks(&mut self, request: &str, id: &str) {
        self.open.push((request.to_owned(), id.to_owned()));
    }

    /// Whether the user is muted, by who sends their sound: the media part of a
    /// call of our own, else the page.
    fn is_muted(&self, id: &str) -> Option<bool> {
        let shown = self.all.get(id)?.shown.as_ref()?;
        Some(self.muted.unwrap_or(shown.muted))
    }

    /// Forgets that request. Gives its call, and whether a later one of the
    /// same call is still open.
    fn settle(&mut self, request: &str) -> Option<(String, bool)> {
        let at = self.open.iter().position(|(one, _)| one == request)?;
        let (_, id) = self.open.remove(at);
        let later = self.open[at..].iter().any(|(_, call)| *call == id);
        Some((id, later))
    }

    /// The system does what was asked of it as `request`: it shows the call as
    /// muted, or not. None if we did not ask for it. This can come after the
    /// user has done something else, so it never unmutes; the last answer
    /// leaves both sides as muted as either is. Gives what the call, and what
    /// the system, is to be told for that.
    pub fn answered(
        &mut self,
        request: &str,
        muted: bool,
    ) -> Option<(String, Option<Asked>, Option<Act>)> {
        let (id, later) = self.settle(request)?;
        let truly = self.is_muted(&id);
        let Some(call) = self.all.get_mut(&id).filter(|call| !call.refused) else {
            return Some((id, None, None));
        };
        if later {
            return Some((id, None, None));
        }
        call.muted = muted;
        // Held, nothing is sent: [`Self::after_hold`] compares the two.
        let (told, act) = match (muted, truly) {
            (true, Some(false)) => (Some(Asked::Mute(true)), None),
            (false, Some(true)) if !call.held => {
                call.muted = true;
                (None, Some(Act::Mute(true)))
            }
            _ => (None, None),
        };
        Some((id, told, act))
    }

    /// The system refuses that request. Gives the call if it has to be muted:
    /// the system shows it, nobody knows how, and nothing later is asked of it.
    pub fn not_done(&mut self, request: &str) -> Option<String> {
        let (id, later) = self.settle(request)?;
        if later || !self.is_there(&id) {
            return None;
        }
        // It shows a mute, as before a refused unmute, or is asked for none again.
        let call = self.all.get_mut(&id)?;
        call.muted = true;
        if let Some(shown) = &mut call.shown {
            shown.muted = true;
        }
        Some(id)
    }

    /// Whether the system shows the call, as far as it has said.
    pub fn is_there(&self, id: &str) -> bool {
        self.all
            .get(id)
            .is_some_and(|call| !call.unsettled && !call.refused)
    }

    /// Whether the user is muted, by whoever sends their sound; None once
    /// nobody does. Gives what the system is to show, if that is news to it.
    #[cfg_attr(not(feature = "own-calls"), allow(dead_code))]
    pub fn muted(&mut self, muted: Option<bool>) -> Option<(String, Act)> {
        self.muted = muted;
        let (id, muted) = (self.page_call()?, muted?);
        let call = self.all.get_mut(&id)?;
        call.shown.as_mut()?.muted = muted;
        // Held, nothing is sent: it is told once the call goes on.
        if call.held || call.refused || call.muted == muted {
            return None;
        }
        call.muted = muted;
        Some((id, Act::Mute(muted)))
    }

    /// The user goes on with a held call from the page.
    pub fn go_on(&self, id: &str) -> Option<Act> {
        self.all.get(id).filter(|call| call.held).map(|_| Act::GoOn)
    }

    /// The user goes on with a call that nothing holds here: whoever runs it can
    /// have begun with a hold whose end it never heard. Gives that end.
    pub fn is_free(&self, id: &str) -> Option<Asked> {
        let call = self.all.get(id)?;
        (call.shown.is_some() && !call.held).then_some(Asked::Hold(false))
    }

    /// A call or ring is over. Gives the system's number for it, if the system
    /// does not know that yet.
    pub fn over(&mut self, id: &str) -> Option<String> {
        self.over_already.take_if(|ended| ended == id);
        self.open.retain(|(_, call)| call != id);
        let call = self.all.remove(id)?;
        (!call.refused).then_some(call.number)
    }

    /// The system wants `asked` done. Gives what the page is to be told, which
    /// is nothing where the page asked for it.
    pub fn asked(&mut self, id: &str, asked: Asked) -> Option<Asked> {
        let sent = self.is_muted(id);
        let call = self.all.get_mut(id).filter(|call| !call.refused)?;
        match asked {
            // Who answers it there was shown it.
            Asked::Answer => {
                call.unsettled = false;
                std::mem::take(&mut call.ringing).then_some(asked)
            }
            // Nobody can have ended there what is not shown there yet: iOS ends
            // some calls just before it says that it refuses them.
            Asked::Decline | Asked::End if call.unsettled => {
                call.ended_early = true;
                None
            }
            Asked::Decline | Asked::End => Some(self.end(id)),
            Asked::Mute(muted) => {
                // A mute is always told: an unmute from before may still wait there.
                let news = muted || call.muted != muted || sent != Some(muted);
                call.muted = muted;
                // The page does so and says what came of it. Until then this is
                // the user's last word, and not what the page said before.
                if let Some(shown) = &mut call.shown {
                    shown.muted = muted;
                }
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
        let muted = self.is_muted(id)?;
        let call = self.all.get_mut(id).filter(|call| !call.held)?;
        (call.muted != muted).then(|| {
            call.muted = muted;
            Act::Mute(muted)
        })
    }

    pub fn shown(&self, id: &str) -> Option<&Shown> {
        self.all.get(id)?.shown.as_ref()
    }

    /// The ID of the page's call, which is one at a time.
    pub fn page_call(&self) -> Option<String> {
        self.all
            .iter()
            .find(|(_, call)| call.shown.is_some())
            .map(|(id, _)| id.clone())
    }

    /// Whether the page has a call, and not only a ring.
    pub fn any_shown(&self) -> bool {
        self.page_call().is_some()
    }

    /// The system ends all it knows of.
    pub fn reset(&mut self) -> Vec<(String, Asked)> {
        let page = self.page_call();
        let over: Vec<_> = self
            .all
            .extract_if(|_, call| {
                call.ended_early |= call.unsettled;
                !call.refused && !call.unsettled
            })
            .map(|(id, call)| (id, call.end()))
            .collect();
        if let Some(page) = page.filter(|page| over.iter().any(|(id, _)| id == page)) {
            self.ended(&page);
        }
        over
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
        calls.asks("r", "a");
        assert_eq!(
            calls.answered("r", true),
            Some(("a".to_owned(), None, None))
        );
        // Whatever asked for a mute there, it is told: it may take back an
        // unmute that is on its way.
        assert_eq!(calls.asked("a", Asked::Mute(true)), Some(Asked::Mute(true)));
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
        calls.taken("other");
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
    fn a_call_that_ended_is_not_started_anew_by_a_page_that_wakes() {
        let ways: [fn(&mut Calls); 5] = [
            |calls| {
                calls.taken("a");
                calls.asked("a", Asked::End);
            },
            |calls| {
                calls.asked("a", Asked::End);
                calls.taken("a");
            },
            |calls| {
                calls.asked("a", Asked::End);
                calls.unanswered("1");
            },
            |calls| {
                calls.taken("a");
                calls.reset();
            },
            // The others ended it.
            |calls| {
                calls.over("a");
                calls.ended("a");
            },
        ];
        // A ring is no call of the page's.
        let mut rings = Calls::default();
        rings.ring("ring", "ada hall", "1");
        rings.taken("ring");
        rings.asked("ring", Asked::End);
        assert!(!rings.has_ended("ring"));
        for end in ways {
            let mut calls = Calls::default();
            calls.show("a", "1", shown(false, true));
            end(&mut calls);
            assert!(calls.has_ended("a"));
            assert_eq!(calls.show("a", "2", shown(true, true)), []);
            assert!(!calls.any_shown());
            // The page has heard of the end. Its next call has another ID.
            assert_eq!(calls.over("a"), None);
            assert!(!calls.has_ended("a"));
            assert_eq!(
                calls.show("b", "3", shown(false, false)),
                [Act::Start, Act::Describe]
            );
        }
    }

    #[test]
    fn what_is_sent_is_shown_whatever_the_page_says() {
        let mut calls = Calls::default();
        assert_eq!(calls.muted(Some(true)), None, "there is no call yet");
        // The page begins with another word.
        assert_eq!(
            calls.show("a", "1", shown(false, true)),
            [Act::Start, Act::Describe, Act::Connected, Act::Mute(true)]
        );
        calls.taken("a");
        // Unmuted on the lock screen while the page stands still, and a phone
        // call comes and goes.
        assert_eq!(
            calls.asked("a", Asked::Mute(false)),
            Some(Asked::Mute(false))
        );
        assert_eq!(calls.muted(Some(false)), None, "the system knows");
        calls.asked("a", Asked::Hold(true));
        calls.asked("a", Asked::Hold(false));
        assert_eq!(calls.after_hold("a"), None);

        // Muted during a hold, also when the system forgets it.
        calls.asked("a", Asked::Hold(true));
        assert_eq!(calls.muted(Some(true)), None, "still held");
        calls.asked("a", Asked::Hold(false));
        assert_eq!(calls.after_hold("a"), Some(Act::Mute(true)));

        // A page that wakes and says what was.
        assert_eq!(calls.show("a", "2", shown(false, true)), []);
        assert_eq!(
            calls.muted(Some(false)),
            Some(("a".to_owned(), Act::Mute(false)))
        );
        assert_eq!(calls.show("a", "3", shown(true, true)), []);

        // Nobody sends any more: the page's next try has its own word.
        assert_eq!(calls.muted(None), None);
        assert_eq!(calls.show("a", "4", shown(true, true)), [Act::Mute(true)]);
    }

    /// A call as the system has it, and who sends its sound: the media part of
    /// one of our own, or the page.
    struct Both {
        calls: Calls,
        /// The page sends it. What it is told waits until it gets to it.
        page: bool,
        waits: std::collections::VecDeque<bool>,
        /// What the system shows, and whether the media part sends no sound.
        shows: bool,
        sends_none: bool,
        held: bool,
        requests: usize,
        /// Requests on their way to the system.
        open: std::collections::VecDeque<(String, bool)>,
    }

    impl Both {
        fn new(muted: bool, page: bool) -> Self {
            let mut calls = Calls::default();
            if !page {
                calls.muted(Some(muted));
            }
            calls.show("a", "1", shown(muted, true));
            calls.taken("a");
            Both {
                calls,
                page,
                waits: Default::default(),
                shows: muted,
                sends_none: muted,
                held: false,
                requests: 0,
                open: Default::default(),
            }
        }

        fn ask(&mut self, act: Option<Act>) {
            if let Some(Act::Mute(muted)) = act {
                self.requests += 1;
                let request = format!("r{}", self.requests);
                self.calls.asks(&request, "a");
                self.open.push_back((request, muted));
            }
        }

        /// Whoever sends the sound mutes or not, and says so.
        fn sends(&mut self, muted: bool) {
            self.sends_none = muted;
            if self.page {
                let acts = self.calls.show("a", "1", shown(muted, true));
                acts.into_iter().for_each(|act| self.ask(Some(act)));
            } else {
                let act = self.calls.muted(Some(muted)).map(|(_, act)| act);
                self.ask(act);
            }
        }

        fn told(&mut self, told: Option<Asked>) {
            if let Some(Asked::Mute(muted)) = told {
                match self.page {
                    true => self.waits.push_back(muted),
                    false => self.sends(muted),
                }
            }
        }

        /// The page gets to what it was told.
        fn wakes(&mut self) {
            while let Some(muted) = self.waits.pop_front() {
                self.sends(muted);
            }
        }

        /// The page says something else of the call, before it gets to that.
        fn says_else(&mut self) {
            self.sends(self.sends_none);
        }

        /// The user presses the button in the app, for which the page runs.
        fn chooses(&mut self, muted: bool) {
            self.wakes();
            self.sends(muted);
        }

        /// The system gets to the oldest request.
        fn answer(&mut self, does: bool) {
            let Some((request, muted)) = self.open.pop_front() else {
                return;
            };
            if !does {
                if self.calls.not_done(&request).is_some() {
                    self.told(Some(Asked::Mute(true)));
                }
                return;
            }
            self.shows = muted;
            let (_, told, act) = self.calls.answered(&request, muted).expect("we asked");
            self.told(told);
            self.ask(act);
        }

        /// A phone call holds it, or no more. The media part sends nothing
        /// meanwhile, and keeps the choice.
        fn hold(&mut self) {
            self.held = !self.held;
            self.calls.asked("a", Asked::Hold(self.held));
            let act = self.calls.after_hold("a");
            self.ask(act);
        }

        /// The user presses the button on the system's screen.
        fn press(&mut self) {
            self.shows = !self.shows;
            let told = self.calls.asked("a", Asked::Mute(self.shows));
            self.told(told);
        }
    }

    #[test]
    fn no_late_answer_unmutes_against_the_last_act() {
        // Every row of the user's acts in the page, with the answers, also
        // refusals, and presses on the system's screen at every place between.
        fn go(both: &mut Vec<u8>, left: usize, check: &mut dyn FnMut(&[u8])) {
            check(both);
            if left > 0 {
                for step in 0..8 {
                    both.push(step);
                    go(both, left - 1, check);
                    both.pop();
                }
            }
        }
        for (begins, page) in [(true, false), (false, false), (true, true), (false, true)] {
            go(&mut Vec::new(), 6, &mut |steps| {
                let which = format!("{begins} {page} {steps:?}");
                let mut both = Both::new(begins, page);
                let (mut last, mut presses, mut refusals, mut holds) = (begins, 0, 0, 0);
                for step in steps {
                    match step {
                        0 | 1 => {
                            last = *step == 0;
                            both.chooses(last);
                        }
                        2 | 3 => {
                            let (sent_none, waits) = (both.sends_none, both.waits.len());
                            refusals += usize::from(*step == 3 && !both.open.is_empty());
                            both.answer(*step == 2);
                            assert!(
                                both.sends_none || !sent_none,
                                "{which} unmuted by an answer"
                            );
                            assert!(both.waits.iter().skip(waits).all(|muted| *muted), "{which}");
                        }
                        4 => {
                            presses += 1;
                            both.press();
                            last = both.shows;
                        }
                        5 => {
                            holds += 1;
                            both.hold();
                        }
                        6 => both.wakes(),
                        _ => both.says_else(),
                    }
                }
                if both.held {
                    both.hold();
                }
                for _ in 0..20 {
                    both.wakes();
                    both.answer(true);
                }
                assert!(
                    both.open.is_empty() && both.waits.is_empty(),
                    "{which} goes on asking"
                );
                // Where the system refuses to show a mute the user is
                // silent all the same.
                assert!(
                    both.shows == both.sends_none || (both.sends_none && refusals > 0),
                    "{which} shows another thing than it sends"
                );
                if presses + refusals + holds == 0 {
                    assert_eq!(both.sends_none, last, "{which}");
                }
                if last {
                    assert!(both.sends_none, "{which} unmuted");
                }
            });
        }
    }

    #[test]
    fn a_ring_is_no_call_of_the_page() {
        let mut calls = Calls::default();
        calls.ring("ring", "ada garden", "1");
        assert_eq!(calls.page_call(), None);
        calls.show("call", "2", shown(false, true));
        assert_eq!(calls.page_call().as_deref(), Some("call"));
        // Nor is what is asked of a ring anything a call could do.
        assert_eq!(Asked::Decline.word(), None);
        assert_eq!(Asked::Hold(false).word(), Some("resume"));
    }

    #[test]
    fn a_ring_that_is_ended_is_declined() {
        let mut calls = Calls::default();
        calls.ring("a", "ada hall", "1");
        assert_eq!(calls.taken("a"), None);
        assert_eq!(calls.asked("a", Asked::End), Some(Asked::Decline));
        assert_eq!(calls.over("a"), None);
    }

    #[test]
    fn a_ring_the_system_never_showed_is_declined_by_nobody() {
        let mut calls = Calls::default();
        calls.ring("a", "ada hall", "1");
        assert_eq!(calls.asked("a", Asked::End), None, "it may be refused");
        assert_eq!(calls.reset(), []);
        assert_eq!(calls.ring_refused("1"), None);
        assert_eq!(calls.unanswered("1"), None);
        assert_eq!(calls.number("a"), None);

        // Ended first and shown after all, or never settled: then it counts.
        calls.ring("b", "ada hall", "2");
        assert_eq!(calls.asked("b", Asked::End), None);
        assert_eq!(calls.taken("b"), Some(Asked::Decline));
        calls.ring("c", "ada hall", "3");
        assert_eq!(calls.asked("c", Asked::End), None);
        assert_eq!(calls.all_ended_early(), ["3"]);
        assert_eq!(
            calls.unanswered("3"),
            Some(("c".to_owned(), Asked::Decline))
        );
    }

    #[test]
    fn a_call_waits_silently_for_a_system_that_is_slow_to_refuse_it() {
        let begun = || {
            let mut calls = Calls::default();
            calls.show("a", "1", shown(false, true));
            assert_eq!(calls.asked("a", Asked::End), None, "it may be refused");
            let held = Some(("a".to_owned(), Asked::Hold(true)));
            assert_eq!(calls.no_answer_yet("1"), held);
            assert_eq!(calls.no_answer_yet("1"), None, "it is told once");
            calls
        };
        // Refused late: the user never ended it.
        let mut calls = begun();
        assert_eq!(calls.refused("a"), Some(Asked::Hold(false)));
        assert!(calls.any_shown());
        assert_eq!(calls.unanswered("1"), None);
        // Taken late: then the end was the user's.
        assert_eq!(begun().taken("a"), Some(Asked::End));
        // Never a word: nobody is left in a call they ended.
        let ended = Some(("a".to_owned(), Asked::End));
        assert_eq!(begun().unanswered("1"), ended);

        // The user goes on with it meanwhile: whatever is said later, it stays.
        for said in [Calls::taken, Calls::refused] {
            let mut calls = begun();
            assert_eq!(calls.goes_on_alone("a"), Some(Asked::Hold(false)));
            assert!(calls.is_refused("a"));
            assert_eq!(calls.goes_on_alone("a"), None);
            assert_eq!(said(&mut calls, "a"), None);
            assert_eq!(calls.unanswered("1"), None);
            assert!(calls.any_shown());
        }
        // Any other hold is the system's to end.
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, true));
        calls.taken("a");
        calls.asked("a", Asked::Hold(true));
        assert_eq!(calls.goes_on_alone("a"), None);

        // One that was refused in time is not held, and a ring only waits: it
        // may be refused too, and then nobody declined it.
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, true));
        calls.asked("a", Asked::End);
        assert_eq!(calls.refused("a"), None);
        assert_eq!(calls.no_answer_yet("1"), None);
        calls.ring("b", "ada garden", "2");
        calls.asked("b", Asked::End);
        let declined = Some(("b".to_owned(), Asked::Decline));
        assert_eq!(calls.no_answer_yet("2"), None);
        assert_eq!(calls.unanswered("2"), declined);
    }

    #[test]
    fn a_ring_answered_on_the_card_goes_on_when_the_system_refuses_it() {
        let mut calls = Calls::default();
        calls.ring("ring", "ada hall", "1");
        calls.show("call", "2", shown(false, true));
        assert_eq!(calls.asked("call", Asked::End), None, "it may be refused");
        assert_eq!(calls.ring_refused("1"), Some(("call".to_owned(), None)));
        assert!(calls.any_shown());
        assert_eq!(calls.show("call", "3", shown(true, true)), []);
        assert_eq!(calls.over("call"), None, "there is nothing to end there");
    }

    #[test]
    fn a_ring_answered_on_the_card_becomes_the_call() {
        let mut calls = Calls::default();
        calls.ring("a", "ada hall", "1");
        calls.taken("a");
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
    fn the_user_can_always_go_on() {
        let mut calls = Calls::default();
        assert_eq!(calls.is_free("a"), None);
        calls.ring("a", "ada hall", "1");
        assert_eq!(calls.is_free("a"), None, "it only rings");
        calls.show("b", "2", shown(false, true));
        assert_eq!(calls.is_free("b"), Some(Asked::Hold(false)));

        // A phone call: only the system ends that hold.
        calls.asked("b", Asked::Hold(true));
        assert_eq!(calls.is_free("b"), None);
        assert_eq!(calls.go_on("b"), Some(Act::GoOn));
        calls.asked("b", Asked::Hold(false));
        assert_eq!(calls.is_free("b"), Some(Asked::Hold(false)));

        // Refused, the system has no part in it.
        calls.show("c", "3", shown(false, false));
        calls.asked("c", Asked::Hold(true));
        calls.refused("c");
        assert_eq!(calls.go_on("c"), None);
        assert_eq!(calls.is_free("c"), Some(Asked::Hold(false)));

        // Ended early and not held yet: the hold still comes, and can be ended.
        calls.show("d", "4", shown(false, false));
        assert_eq!(calls.asked("d", Asked::End), None);
        assert_eq!(calls.goes_on_alone("d"), None);
        assert_eq!(calls.go_on("d"), None);
        assert_eq!(calls.is_free("d"), Some(Asked::Hold(false)));
        assert_eq!(
            calls.no_answer_yet("4"),
            Some(("d".to_owned(), Asked::Hold(true)))
        );
        assert_eq!(calls.no_answer_yet("4"), None);
        assert_eq!(calls.goes_on_alone("d"), Some(Asked::Hold(false)));
        assert_eq!(calls.unanswered("4"), None);
    }

    #[test]
    fn a_refused_call_is_not_held() {
        let mut calls = Calls::default();
        calls.show("a", "1", shown(false, false));
        assert_eq!(calls.asked("a", Asked::Hold(true)), Some(Asked::Hold(true)));
        assert!(!calls.is_there("a"), "it has not said so");
        assert_eq!(calls.refused("a"), Some(Asked::Hold(false)));
        assert!(!calls.is_there("a"));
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
        calls.taken("a");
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
