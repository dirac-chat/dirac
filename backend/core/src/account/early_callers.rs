//! Who is in a call that is not open here. A sync gives the memberships of a
//! room's call, but the member event of those alone who wrote what it shows of
//! the timeline. Whoever just came to the room, or signed in anew, may so have
//! a call with nobody known to be in the room, which is not shown.
//!
//! They are asked for then, each with one small request, and what is answered
//! is kept beside the stored members, as what a timeline told
//! ([`MembersTold`](super::members_told::MembersTold)). Whoever is in the room
//! by it counts as in the call wherever that is asked: in the list of rooms, for
//! a ring, and in the call once it is open here. Only its keys do not go by it:
//! they go to those the stored members have (`call_members::devices_listed`),
//! and an open call asks for whom these lack by itself, whatever was asked here
//! (`Active::learn_callers`).

use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};

use matrix_sdk::{
    Room, RoomState,
    config::RequestConfig,
    executor::spawn,
    ruma::{
        OwnedRoomId, OwnedUserId, RoomId, UserId, api::client::state::get_state_event_for_key,
        events::StateEventType, time::Instant,
    },
};

use super::{Active, call_members};

/// How many are asked for at a time, over all rooms.
const AT_ONCE: usize = 3;
/// How many questions one call costs at most: a larger one is shown with those
/// who are known.
const MOST_OF_A_CALL: u32 = 10;
/// How long an answer that names nobody holds, and the longest wait after
/// failures.
const HOLDS: Duration = Duration::from_secs(60 * 60);
/// The wait after a failure, which doubles with each more in a row.
const FAILED: Duration = Duration::from_secs(60);

/// How a question ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ended {
    /// The homeserver answered, be it that there is nobody or that it does
    /// not say.
    Answered,
    Failed,
    /// The connection dropped, which cost the homeserver nothing.
    Dropped,
    /// Not asked: they are known by now.
    Known,
}

/// The last question for one person.
#[derive(Clone, Copy, Debug)]
struct Asked {
    /// When it ended; nothing while it is under way.
    at: Option<Instant>,
    /// How many failed in a row.
    failures: u32,
}

impl Asked {
    fn due(&self, now: Instant) -> bool {
        let wait = match self.failures.checked_sub(1) {
            None => HOLDS,
            Some(more) => FAILED.saturating_mul(1 << more.min(16)).min(HOLDS),
        };
        self.at.is_some_and(|at| at + wait <= now)
    }
}

/// What was asked of one room.
#[derive(Default)]
struct InRoom {
    /// The questions its call cost.
    questions: u32,
    people: HashMap<OwnedUserId, Asked>,
}

/// Those to ask for in one room, and when its call began.
struct Waiting {
    began: u64,
    people: VecDeque<OwnedUserId>,
}

#[derive(Default)]
struct State {
    waiting: HashMap<OwnedRoomId, Waiting>,
    rooms: HashMap<OwnedRoomId, InRoom>,
    /// The tasks that ask.
    running: usize,
}

/// The questions for people in calls that are not open here.
#[derive(Default)]
pub(crate) struct EarlyCallers(Mutex<State>);

impl EarlyCallers {
    /// `people` are in the room's call, which began at `began`, and not known.
    fn want(&self, room_id: &RoomId, began: u64, mut people: VecDeque<OwnedUserId>, now: Instant) {
        let mut state = self.0.lock().unwrap();
        if let Some(room) = state.rooms.get(room_id) {
            people.retain(|user| room.people.get(user).is_none_or(|asked| asked.due(now)));
            if room.questions >= MOST_OF_A_CALL {
                people.clear();
            }
        }
        if people.is_empty() {
            state.waiting.remove(room_id);
        } else {
            let waiting = Waiting { began, people };
            state.waiting.insert(room_id.to_owned(), waiting);
        }
    }

    /// How many more tasks are to ask now, which counts them as running.
    fn start(&self) -> usize {
        let mut state = self.0.lock().unwrap();
        let waiting: usize = state.waiting.values().map(|room| room.people.len()).sum();
        let more = waiting.min(AT_ONCE.saturating_sub(state.running));
        state.running += more;
        more
    }

    /// The next one to ask for, of the newest call. The task that gets nobody
    /// has ended.
    fn next(&self) -> Option<(OwnedRoomId, OwnedUserId)> {
        let mut state = self.0.lock().unwrap();
        loop {
            let newest = state.waiting.iter().max_by_key(|(_, room)| room.began);
            let Some(room_id) = newest.map(|(room_id, _)| room_id.clone()) else {
                state.running -= 1;
                return None;
            };
            let next = state
                .waiting
                .get_mut(&room_id)
                .and_then(|room| room.people.pop_front());
            let Some(user) = next else {
                state.waiting.remove(&room_id);
                continue;
            };
            let room = state.rooms.entry(room_id.clone()).or_default();
            if room.questions >= MOST_OF_A_CALL {
                state.waiting.remove(&room_id);
                continue;
            }
            room.questions += 1;
            room.people
                .entry(user.clone())
                .or_insert(Asked {
                    at: None,
                    failures: 0,
                })
                .at = None;
            return Some((room_id, user));
        }
    }

    fn ended(&self, room_id: &RoomId, user: &UserId, ended: Ended, now: Instant) {
        let mut state = self.0.lock().unwrap();
        let Some(room) = state.rooms.get_mut(room_id) else {
            return;
        };
        if matches!(ended, Ended::Dropped | Ended::Known) {
            room.questions = room.questions.saturating_sub(1);
        }
        if ended == Ended::Known {
            room.people.remove(user);
            return;
        }
        let Some(asked) = room.people.get_mut(user) else {
            return;
        };
        asked.at = Some(now);
        asked.failures = match ended {
            Ended::Failed => asked.failures.saturating_add(1),
            Ended::Dropped => asked.failures.max(1),
            Ended::Answered | Ended::Known => 0,
        };
    }

    /// No call runs in the room: the next one may ask anew, but not for whom
    /// an answer still holds.
    fn call_over(&self, room_id: &RoomId, now: Instant) {
        let mut state = self.0.lock().unwrap();
        state.waiting.remove(room_id);
        if let Some(room) = state.rooms.get_mut(room_id) {
            room.questions = 0;
            room.people.retain(|_, asked| !asked.due(now));
            if room.people.is_empty() {
                state.rooms.remove(room_id);
            }
        }
    }

    /// The account joined the room anew: what was asked before says nothing.
    pub(super) fn forget(&self, room_id: &RoomId) {
        let mut state = self.0.lock().unwrap();
        state.waiting.remove(room_id);
        state.rooms.remove(room_id);
    }
}

impl Active {
    /// Notes whom to ask for so that the room's call is shown with those in
    /// it: [`Active::ask_for_callers`] asks. Nobody where the whole member
    /// list is here, as whoever it lacks is not in the room.
    pub(super) async fn look_for_callers(&self, room: &Room) {
        if room.state() != RoomState::Joined || !room.has_active_room_call() {
            self.early_callers.call_over(room.room_id(), Instant::now());
            return;
        }
        if room.are_members_synced() {
            return;
        }
        let Ok(state) = call_members::call_state(room, &self.members_told).await else {
            return;
        };
        let may_be_in = call_members::call_devices(&state.events, |user| {
            state.joined.contains(user) || state.unknown.contains(user)
        });
        let began = may_be_in.iter().map(|device| device.joined_ts).min();
        let mut people = VecDeque::new();
        for device in may_be_in {
            if !state.joined.contains(&device.user_id)
                && let Ok(user) = OwnedUserId::try_from(device.user_id)
                && !people.contains(&user)
            {
                people.push_back(user);
            }
        }
        self.early_callers
            .want(room.room_id(), began.unwrap_or(0), people, Instant::now());
    }

    /// Asks for those [`Active::look_for_callers`] noted.
    pub(super) fn ask_for_callers(self: &Arc<Self>) {
        for _ in 0..self.early_callers.start() {
            let active = self.clone();
            spawn(async move {
                while let Some((room_id, user)) = active.early_callers.next() {
                    let ended = active.ask_for_caller(&room_id, &user).await;
                    active
                        .early_callers
                        .ended(&room_id, &user, ended, Instant::now());
                }
            });
        }
    }

    async fn ask_for_caller(&self, room_id: &RoomId, user: &UserId) -> Ended {
        let Some(room) = self.client.get_room(room_id) else {
            return Ended::Known;
        };
        if room.state() != RoomState::Joined
            || room.are_members_synced()
            || self.member_now(&room, user).await.is_some()
        {
            return Ended::Known;
        }
        let asked = Instant::now();
        let mut request = get_state_event_for_key::v3::Request::new(
            room_id.to_owned(),
            StateEventType::RoomMember,
            user.to_string(),
        );
        request.format = get_state_event_for_key::v3::StateEventFormat::Event;
        let answer = self
            .client
            .send(request)
            .with_request_config(RequestConfig::new().disable_retry())
            .await
            .map_err(matrix_sdk::Error::from);
        match answer {
            Ok(answer) => {
                let event = answer.into_event().cast_unchecked();
                self.members_told.answered(&room, user, event, asked).await;
                Ended::Answered
            }
            Err(error) => {
                tracing::debug!(room = %room_id, %error, "could not read who is in the call");
                if crate::error::dropped_sdk(&error) {
                    Ended::Dropped
                } else if crate::error::refused_with(error.as_client_api_error(), &[403, 404]) {
                    Ended::Answered
                } else {
                    Ended::Failed
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use matrix_sdk::ruma::{room_id, user_id};
    use serde_json::{Value, json};

    use super::*;
    use crate::account::{
        auth::tests::signed_in,
        members_told::tests::{ANN, HALL, ann, in_call, me, sync},
    };

    fn person(number: usize) -> OwnedUserId {
        OwnedUserId::try_from(format!("@p{number}:example.org")).unwrap()
    }

    fn people(numbers: std::ops::Range<usize>) -> VecDeque<OwnedUserId> {
        numbers.map(person).collect()
    }

    /// The newest call comes first, and only so many are asked for at a time,
    /// over all rooms.
    #[test]
    fn a_few_are_asked_for_at_a_time_and_the_newest_call_first() {
        let callers = EarlyCallers::default();
        let now = Instant::now();
        let rooms = [
            (room_id!("!old:example.org"), 1),
            (room_id!("!new:example.org"), 3),
            (room_id!("!middle:example.org"), 2),
        ];
        for (room, began) in rooms {
            callers.want(room, began, people(0..2), now);
        }
        assert_eq!(callers.start(), AT_ONCE);
        assert_eq!(callers.start(), 0, "as many as may run do");
        let mut order = Vec::new();
        while let Some((room, user)) = callers.next() {
            callers.ended(&room, &user, Ended::Answered, now);
            order.push(room);
        }
        let first = |at: usize| order[at].as_str();
        assert_eq!(order.len(), 6);
        assert_eq!(
            (first(0), first(1)),
            ("!new:example.org", "!new:example.org")
        );
        assert_eq!(first(2), "!middle:example.org");
        assert_eq!(first(5), "!old:example.org");
        // The others that ran end too, and as many may run again.
        assert!(callers.next().is_none() && callers.next().is_none());
        callers.want(rooms[0].0, 1, people(5..6), now);
        assert_eq!(callers.start(), 1);
    }

    /// A call costs ten questions, failed ones included, and the next call in
    /// the room may ask again, but not for whom an answer still holds.
    #[test]
    fn a_call_costs_ten_questions_at_most() {
        let callers = EarlyCallers::default();
        let room = room_id!("!hall:example.org");
        let now = Instant::now();
        let ask_all = |numbers, now| {
            callers.want(room, 1, people(numbers), now);
            let mut asked = 0;
            for _ in 0..callers.start() {
                while let Some((room, user)) = callers.next() {
                    let failed = user == person(0);
                    let ended = if failed {
                        Ended::Failed
                    } else {
                        Ended::Answered
                    };
                    callers.ended(&room, &user, ended, now);
                    asked += 1;
                }
            }
            asked
        };
        assert_eq!(ask_all(0..4, now), 4);
        assert_eq!(ask_all(0..100, now), 6);
        assert_eq!(ask_all(0..100, now + HOLDS), 0, "that was all of this call");
        callers.call_over(room, now);
        assert_eq!(
            ask_all(0..12, now),
            2,
            "ten of them were asked for just now"
        );
    }

    /// An answer holds for an hour, and each failure in a row doubles the
    /// wait up to that. A dropped connection counts for nothing.
    #[test]
    fn a_question_that_fails_is_asked_ever_more_rarely() {
        let callers = EarlyCallers::default();
        let (room, user) = (room_id!("!hall:example.org"), user_id!("@p0:example.org"));
        let mut now = Instant::now();
        let ask = |ended, now| {
            callers.want(room, 1, people(0..1), now);
            if callers.start() == 0 {
                return false;
            }
            assert!(callers.next().is_some());
            // Under way, nobody else asks for them.
            callers.want(room, 1, people(0..1), now + 2 * HOLDS);
            assert!(callers.next().is_none());
            callers.ended(room, user, ended, now);
            true
        };
        for _ in 0..20 {
            assert!(ask(Ended::Dropped, now));
            assert!(!ask(Ended::Dropped, now + FAILED / 2));
            now += FAILED;
        }
        assert!(ask(Ended::Failed, now));
        for minutes in [2, 4, 8, 16, 32, 60, 60] {
            let wait = Duration::from_secs(minutes * 60);
            // The failure before this one was the first after those dropped.
            assert!(!ask(Ended::Failed, now + wait - Duration::from_secs(1)));
            now += wait;
            assert!(ask(Ended::Failed, now));
        }
        now += HOLDS;
        assert!(ask(Ended::Answered, now));
        assert!(!ask(Ended::Answered, now + HOLDS - Duration::from_secs(1)));
    }

    /// Signed in, in a room whose call has somebody the sync does not name.
    /// The homeserver answers `answer` to the question for them, and with
    /// what it is asked for the list.
    async fn beside_a_call(
        answer: (u16, Value),
    ) -> (
        crate::account::AccountBackend,
        Arc<Active>,
        std::path::PathBuf,
        Room,
        Arc<AtomicUsize>,
    ) {
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = asked.clone();
        let (account, active, dir, _) = signed_in(move |received| {
            if received.method == "POST" && received.path.contains("/join") {
                return Some((200, json!({ "room_id": HALL })));
            }
            if received.path.ends_with("/members") {
                return Some((
                    200,
                    json!({ "chunk": [me(), ann("$ann", "Ann", "join", 1)] }),
                ));
            }
            let (_, user) = received.path.split_once("/state/m.room.member/")?;
            if !user.contains("ann") {
                return Some((200, me()));
            }
            counted.fetch_add(1, Ordering::SeqCst);
            Some(answer.clone())
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        sync(&active, &[me()], &[me(), in_call(3_600_000)], false).await;
        (account, active, dir, room, asked)
    }

    /// Who the room list shows in the call.
    async fn shown(active: &Arc<Active>) -> Vec<String> {
        let rooms = active.rooms_snapshot(&mut HashMap::new()).await;
        assert_eq!(rooms.len(), 1);
        rooms[0]
            .call
            .as_ref()
            .map_or(Vec::new(), |call| call.participants.clone())
    }

    /// Waits until the question for Ann has ended.
    async fn answered(active: &Active) {
        let ended = async {
            loop {
                let there = {
                    let state = active.early_callers.0.lock().unwrap();
                    let mut asked = state.rooms.values().flat_map(|room| room.people.values());
                    asked.any(|asked| asked.at.is_some())
                };
                if there {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), ended)
            .await
            .expect("the question ended");
    }

    /// Somebody who just came to a room is given the call that runs there, but
    /// not that the one in it is in the room: they are asked for, once, and
    /// the call is shown where they are. Nothing of it is stored, as the keys of
    /// an open call go by the stored members.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_call_is_shown_to_whoever_comes_to_its_room() {
        use std::pin::pin;

        use futures_util::StreamExt;

        let missing = json!({ "errcode": "M_NOT_FOUND", "error": "none" });
        for (answer, in_it) in [
            ((200, ann("$ann", "Ann", "join", 1)), true),
            ((200, ann("$ann", "Ann", "leave", 1)), false),
            ((200, json!({ "membership": "join" })), false),
            ((404, missing), false),
            ((500, json!({})), false),
        ] {
            let told = answer.0 == 200 && answer.1.get("event_id").is_some();
            let (account, active, dir, room, asked) = beside_a_call(answer).await;
            let mut touches = pin!(active.touches());
            assert!(shown(&active).await.is_empty());
            answered(&active).await;
            if told {
                // Worked out again only when something says so.
                let touched = tokio::time::timeout(Duration::from_secs(3), touches.next());
                assert!(touched.await.is_ok_and(|touch| touch.is_some()));
            }
            let there = if in_it {
                vec![ANN.to_owned()]
            } else {
                Vec::new()
            };
            for _ in 0..3 {
                assert_eq!(shown(&active).await, there);
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            assert_eq!(asked.load(Ordering::SeqCst), 1);
            let ann = user_id!("@ann:example.org");
            assert!(room.get_member_no_sync(ann).await.unwrap().is_none());

            account.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// An open call asks for whom it lacks at once, whatever the question
    /// asked before said, and while that one is under way: where the
    /// homeserver does not give their member event, it fetches the list.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_open_call_does_not_wait_for_what_was_asked_before() {
        use crate::account::{reconcile::joined_known, room::MembersFor};

        let ann = user_id!("@ann:example.org");
        for under_way in [false, true] {
            let missing = json!({ "errcode": "M_NOT_FOUND", "error": "none" });
            let (account, active, dir, room, asked) = beside_a_call((404, missing)).await;
            if under_way {
                active.look_for_callers(&room).await;
                assert_eq!(active.early_callers.start(), 1);
                assert!(active.early_callers.next().is_some());
            } else {
                assert!(shown(&active).await.is_empty());
                answered(&active).await;
            }
            let before = asked.load(Ordering::SeqCst);
            assert_eq!(before, usize::from(!under_way));
            assert!(active.member_due(&room, ann, MembersFor::Caller));
            active.load_member(&room, ann, MembersFor::Caller).await;
            assert_eq!(asked.load(Ordering::SeqCst), before + 1);
            assert!(joined_known(&room, ann).await, "the list has them");

            account.shutdown().await;
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// The rooms with a call are looked at again as time passes, which asks
    /// for nobody, also where a question may be asked again by now.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn time_alone_asks_for_nobody() {
        use crate::{
            account::rooms::CALL_RECHECK,
            conn::{Connection, Emitter},
        };

        let (account, active, dir, _room, asked) = beside_a_call((500, json!({}))).await;
        // Somebody known is in the call as well, so that it is shown.
        let known = |event: Value| -> Value {
            let event = event.to_string().replace("@ann:", "@ben:");
            serde_json::from_str(&event.replace("\"event_id\":\"$", "\"event_id\":\"$ben-"))
                .unwrap()
        };
        let state = [
            known(ann("$ann", "Ben", "join", 1)),
            known(in_call(3_600_000)),
        ];
        sync(&active, &[], &state, false).await;
        let connection = Connection::new(Arc::new(|_| ()));
        let listening = {
            let active = active.clone();
            tokio::spawn(async move { active.rooms_stream(&Emitter::new(connection, 1)).await })
        };
        answered(&active).await;
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        // Whatever the sync above still touches has been read.
        tokio::time::sleep(CALL_RECHECK * 3).await;
        for in_room in active.early_callers.0.lock().unwrap().rooms.values_mut() {
            for asked in in_room.people.values_mut() {
                asked.at = asked.at.and_then(|at| at.checked_sub(FAILED));
            }
        }
        tokio::time::sleep(CALL_RECHECK * 5).await;
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        // Something of the room does.
        let said = json!({
            "type": "m.room.message", "event_id": "$said", "sender": "@ben:example.org",
            "origin_server_ts": 5, "content": { "msgtype": "m.text", "body": "x" },
        });
        sync(&active, &[said], &[], false).await;
        let again = async {
            while asked.load(Ordering::SeqCst) == 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), again)
            .await
            .expect("asked again");

        listening.abort();
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }

    /// Whoever is not in a whole member list is not in the room.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn nobody_is_asked_for_beside_a_whole_member_list() {
        let (account, active, dir, _) = signed_in(|received| {
            if received.method == "POST" && received.path.contains("/join") {
                return Some((200, json!({ "room_id": HALL })));
            }
            if received.path.ends_with("/members") {
                return Some((200, json!({ "chunk": [me()] })));
            }
            assert!(!received.path.contains("/state/m.room.member/@ann"));
            None
        })
        .await;
        let hall = RoomId::parse(HALL).unwrap();
        let room = active.client.join_room_by_id(&hall).await.expect("joined");
        sync(&active, &[me()], &[me(), in_call(3_600_000)], false).await;
        room.sync_members().await.unwrap();
        assert!(room.are_members_synced());
        assert!(shown(&active).await.is_empty());
        assert!(active.early_callers.0.lock().unwrap().rooms.is_empty());

        account.shutdown().await;
        let _ = std::fs::remove_dir_all(dir);
    }
}
