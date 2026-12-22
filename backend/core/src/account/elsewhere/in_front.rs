//! What the user has in front of them, told to the account's other devices.
//!
//! A read receipt says it of most messages, and other devices wait for one
//! (`elsewhere`). It says nothing of a reply in a thread, which the room's
//! own window does not read, of what comes below a view scrolled up, or of a
//! quiet room opened long ago. The window is silent for all of these, and so
//! must the account's other devices be. So this device says it in the
//! account's data ([`TYPE`]), which its other devices hold and the homeserver
//! keeps to the account: that the user has the room in front of them (what
//! the others then wait for), and which messages came while they had.
//!
//! The first alone silences nothing: a computer closed or cut off says
//! nothing of the next message, and the others tell it after their wait.

use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    sync::Arc,
    time::Duration,
};

use dirac_protocol::notifications::InFrontParams;
use matrix_sdk::ruma::api::client::config::get_global_account_data;
use matrix_sdk::{
    Client, Room, RoomState,
    config::RequestConfig,
    deserialized_responses::TimelineEvent,
    event_handler::RawEvent,
    notification_settings::RoomNotificationMode,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, RoomId, api::client::config::set_global_account_data,
        events::AnyGlobalAccountDataEvent, serde::Raw, time::Instant,
    },
};
use serde::{Deserialize, Serialize};

use super::{Elsewhere, now_ms, recent};
use crate::{
    account::{Active, rings::RING_TYPES},
    error::Result,
};

/// The account data: the rooms in front of the user lately, with the device
/// and the messages that came meanwhile.
const TYPE: &str = "chat.dirac.in_front";

/// How long a window's word counts: it repeats it every half minute.
const WORD: Duration = Duration::from_secs(75);

/// How long a room is in front of the user before the others are told: rooms
/// passed by on the way to another are not, and one with something to read is
/// told of by its receipt.
const STAYED: Duration = Duration::from_secs(2);

/// How old the newest sign of the user in the room may be, of those the
/// account's other devices have from this one, before a new one is written.
/// With the window's half minute, and a write made again, within the ten that
/// they count one: each wakes every device of the account.
const SIGN_AFTER: Duration = Duration::from_secs(8 * 60);

/// How long a message has to be read in the window before the others are
/// told of it apart: its receipt says it then.
const READ_PATIENCE: Duration = Duration::from_millis(250);

/// How long a write may take. One that fails is made again with the next
/// message, or the next word of the window.
const WRITE_PATIENCE: Duration = Duration::from_secs(10);

/// How many rooms are kept, and messages of each.
const ROOMS_KEPT: usize = 8;
const EVENTS_KEPT: usize = 16;

/// How many messages this device knows it took up, the newest: more than
/// come while the announcements wait for a sender's devices, behind which
/// each message comes a second time.
const TAKEN_KEPT: usize = 1024;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub(in crate::account) struct Content {
    #[serde(default)]
    rooms: BTreeMap<OwnedRoomId, Entry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct Entry {
    /// When the user last had the room in front of them there, by that
    /// device's clock, in milliseconds since the epoch.
    at: u64,
    device: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    events: Vec<OwnedEventId>,
}

/// What a window says it shows.
struct Window {
    room_id: OwnedRoomId,
    /// When it last said so, and since when it has without a break.
    at: u64,
    since: u64,
}

#[derive(Default)]
pub(super) struct InFront {
    /// This device's ID.
    device: String,
    windows: HashMap<String, Window>,
    /// The account's data, with what this device says now.
    told: Content,
    /// Whether the account's data was read in this run: what changes in it
    /// from then on was said just now.
    known: bool,
    /// When the other devices last got a sign of the user in each room from
    /// this one.
    signed: HashMap<OwnedRoomId, u64>,
    /// How often this device's part changed, and how much of that is
    /// written.
    said: u64,
    written: u64,
    /// The messages this device took up to tell (`Active::tell_in_front`):
    /// each once, however many ways it comes.
    taken: VecDeque<OwnedEventId>,
}

/// Whether the event rings: a call does on every device.
pub(super) fn rings(event: &TimelineEvent) -> bool {
    let event_type = event.raw().get_field::<String>("type").ok().flatten();
    event_type.is_none_or(|event_type| RING_TYPES.contains(&event_type.as_str()))
}

impl Content {
    fn of<T>(raw: &Raw<T>) -> Content {
        serde_json::from_str(raw.json().get()).unwrap_or_default()
    }

    fn elsewhere(&self, room_id: &RoomId, device: &str) -> Option<&Entry> {
        self.rooms
            .get(room_id)
            .filter(|entry| entry.device != device)
    }
}

impl InFront {
    pub(super) fn shows(&self, room_id: &RoomId, now: u64) -> bool {
        self.windows.values().any(|window| {
            window.room_id == room_id && now.saturating_sub(window.at) < WORD.as_millis() as u64
        })
    }

    /// A window says what it shows, or that it shows nothing.
    fn show(&mut self, window: String, room_id: Option<&RoomId>, now: u64) {
        self.windows
            .retain(|_, window| now.saturating_sub(window.at) < WORD.as_millis() as u64);
        let before = self.windows.remove(&window);
        if let Some(room_id) = room_id {
            let since = before
                .filter(|before| before.room_id == room_id)
                .map_or(now, |before| before.since);
            let shown = Window {
                room_id: room_id.to_owned(),
                at: now,
                since,
            };
            self.windows.insert(window, shown);
        }
    }

    /// How long until the others are to be told of the room, if it stays in
    /// front of the user: `None` where a window no longer shows it, or this
    /// device gave them a sign lately.
    fn due(&self, room_id: &RoomId, now: u64) -> Option<Duration> {
        let signed = self
            .signed
            .get(room_id)
            .is_some_and(|at| now.abs_diff(*at) < SIGN_AFTER.as_millis() as u64);
        if signed || !self.shows(room_id, now) {
            return None;
        }
        let since = self
            .windows
            .values()
            .filter(|window| window.room_id == room_id)
            .map(|window| window.since)
            .min()?;
        Some(STAYED.saturating_sub(Duration::from_millis(now.saturating_sub(since))))
    }

    /// Takes the message up to tell, unless it was already.
    fn take_up(&mut self, event_id: &EventId) -> bool {
        if self.taken.iter().any(|id| id == event_id) {
            return false;
        }
        self.taken.push_back(event_id.to_owned());
        if self.taken.len() > TAKEN_KEPT {
            self.taken.pop_front();
        }
        true
    }

    /// This device says that the user has the event in front of them, if a
    /// window still shows its room; says whether.
    fn say_seen(&mut self, room_id: &RoomId, event_id: &EventId, now: u64) -> bool {
        let shows = self.shows(room_id, now);
        if shows {
            self.say(room_id, Some(event_id), now);
        }
        shows
    }

    /// This device says that the user has the room in front of them, and
    /// `event_id` with it.
    fn say(&mut self, room_id: &RoomId, event_id: Option<&EventId>, now: u64) {
        let device = &self.device;
        let entry = self
            .told
            .rooms
            .entry(room_id.to_owned())
            .and_modify(|entry| {
                if entry.device != *device {
                    entry.device = device.clone();
                    entry.events.clear();
                }
                entry.at = now;
            })
            .or_insert_with(|| Entry {
                at: now,
                device: device.clone(),
                events: Vec::new(),
            });
        if let Some(event_id) = event_id
            && !entry.events.iter().any(|id| id == event_id)
        {
            entry.events.push(event_id.to_owned());
            let over = entry.events.len().saturating_sub(EVENTS_KEPT);
            entry.events.drain(..over);
        }
        self.signed.insert(room_id.to_owned(), now);
        self.said += 1;
    }

    /// The newest rooms of the last ten minutes: what is written.
    fn trim(&mut self, now: u64) {
        self.told.rooms.retain(|_, entry| recent(entry.at, now));
        let mut times: Vec<u64> = self.told.rooms.values().map(|entry| entry.at).collect();
        times.sort_unstable_by(|a, b| b.cmp(a));
        if let Some(&oldest) = times.get(ROOMS_KEPT - 1) {
            self.told.rooms.retain(|_, entry| entry.at >= oldest);
        }
    }

    /// Takes in the account's data as the homeserver has it. Gives the rooms
    /// another device says the user is in, with when.
    fn take(&mut self, content: Content, now: u64) -> Vec<(OwnedRoomId, u64)> {
        let mut seen = Vec::new();
        for (room_id, entry) in &content.rooms {
            if entry.device == self.device {
                continue;
            }
            let changed = self.told.rooms.get(room_id) != Some(entry);
            // Said just now, whatever that device's clock says.
            let at = if self.known && changed { now } else { entry.at };
            seen.push((room_id.clone(), at));
        }
        let mine = std::mem::replace(&mut self.told, content);
        for (room_id, entry) in mine.rooms {
            let newer = self
                .told
                .rooms
                .get(&room_id)
                .is_none_or(|there| there.device == self.device || there.at < entry.at);
            if entry.device == self.device && newer {
                self.told.rooms.insert(room_id, entry);
            }
        }
        self.known = true;
        seen
    }
}

impl Elsewhere {
    /// Follows what the account's other devices say. Before the sync starts.
    pub(in crate::account) async fn follow(self: &Arc<Self>, client: &Client) {
        if let Some(device) = client.device_id() {
            self.state.lock().unwrap().in_front.device = device.to_string();
        }
        if let Ok(Some(raw)) = client.account().account_data_raw(TYPE.into()).await {
            self.take_in_front(Content::of(&raw));
        }
        let this = self.clone();
        client.add_event_handler(move |_: AnyGlobalAccountDataEvent, raw: RawEvent| {
            #[derive(Deserialize)]
            struct Event {
                #[serde(rename = "type")]
                event_type: String,
                content: Content,
            }
            if let Ok(event) = serde_json::from_str::<Event>(raw.get())
                && event.event_type == TYPE
            {
                this.take_in_front(event.content);
            }
            std::future::ready(())
        });
    }

    fn take_in_front(&self, content: Content) {
        let now = now_ms();
        tracing::debug!(
            target: "dirac::elsewhere",
            rooms = ?content.rooms.iter().map(|(room_id, entry)| (room_id, &entry.device, entry.events.len())).collect::<Vec<_>>(),
            "heard what is in front of the user"
        );
        {
            let mut state = self.state.lock().unwrap();
            for (room_id, at) in state.in_front.take(content, now) {
                if recent(at, now) {
                    let seen = state.seen.entry(room_id).or_default();
                    *seen = at.max(*seen);
                }
            }
        }
        self.said.notify_waiters();
    }

    /// Whether another device says that the user had this message's room in
    /// front of them there as it came.
    pub(super) fn in_front_elsewhere(&self, room_id: &RoomId, event_id: &EventId) -> bool {
        let state = self.state.lock().unwrap();
        state
            .in_front
            .told
            .elsewhere(room_id, &state.in_front.device)
            .is_some_and(|entry| entry.events.iter().any(|id| id == event_id))
    }

    /// Whether a window of this backend has the room in front of the user.
    pub(super) fn in_front_here(&self, room_id: &RoomId, now: u64) -> bool {
        let state = self.state.lock().unwrap();
        state.in_front.shows(room_id, now)
    }

    /// This device wrote a receipt in the room: a sign of the user there for
    /// the others. A message sent there is none to rely on: not every
    /// homeserver shows them which device sent it (Tuwunel, Continuwuity).
    pub(super) fn signed(state: &mut super::State, room_id: &RoomId, now: u64) {
        state.in_front.signed.insert(room_id.to_owned(), now);
    }

    /// What the account's data says of a room, as `client` holds it (the
    /// notification client's, whose small sync just brought it): whether the
    /// message came in front of the user on another device, and whether
    /// they were there lately.
    pub(in crate::account) async fn in_front_by(
        &self,
        client: &Client,
        room_id: &RoomId,
        event_id: &EventId,
    ) -> (bool, bool) {
        match client.account().account_data_raw(TYPE.into()).await {
            Ok(Some(raw)) => self.said_of(&Content::of(&raw), client, room_id, event_id),
            _ => (false, false),
        }
    }

    fn said_of(
        &self,
        content: &Content,
        client: &Client,
        room_id: &RoomId,
        event_id: &EventId,
    ) -> (bool, bool) {
        let Some(device) = client.device_id() else {
            return (false, false);
        };
        match content.elsewhere(room_id, device.as_str()) {
            Some(entry) => (
                entry.events.iter().any(|id| id == event_id),
                recent(entry.at, now_ms()),
            ),
            None => (false, false),
        }
    }

    /// Whether the homeserver has another device's word, by `deadline`, that
    /// the message came in front of the user there: asked for at once, then
    /// again and again by a device that does not sync, the last time at the
    /// deadline, whose answer counts. A word written just before the
    /// deadline is found however little of the wait was left when it began.
    /// Never longer than one round past it, whatever the homeserver's rate
    /// limit holds back.
    pub(in crate::account) async fn in_front_elsewhere_by(
        &self,
        client: &Client,
        room_id: &RoomId,
        event_id: &EventId,
        deadline: Instant,
    ) -> bool {
        const AGAIN: Duration = Duration::from_millis(300);
        let Some(user_id) = client.user_id() else {
            return false;
        };
        loop {
            let asked = Instant::now();
            // An answer to the ask at the deadline is waited for one round
            // more at most.
            let patience = (deadline + AGAIN).saturating_duration_since(asked);
            if patience.is_zero() {
                return false;
            }
            let request =
                get_global_account_data::v3::Request::new(user_id.to_owned(), TYPE.into());
            let request = client
                .send(request)
                .with_request_config(RequestConfig::new().timeout(patience).disable_retry());
            // The request's own time begins only once a rate limit lets it go.
            let answer = matrix_sdk::timeout::timeout(request.into_future(), patience).await;
            if let Ok(Ok(answer)) = answer
                && self
                    .said_of(
                        &Content::of(&answer.account_data),
                        client,
                        room_id,
                        event_id,
                    )
                    .0
            {
                return true;
            }
            let now = Instant::now();
            if asked >= deadline || now >= deadline + AGAIN {
                return false;
            }
            let next = (asked + AGAIN).min(deadline);
            matrix_sdk::sleep::sleep(next.saturating_duration_since(now)).await;
        }
    }

    /// Writes what this device says, unless a write that began after it was
    /// said has it already.
    async fn write(&self, client: &Client) {
        let said = self.state.lock().unwrap().in_front.said;
        let _one = self.writing.lock().await;
        let (content, said) = {
            let mut state = self.state.lock().unwrap();
            let front = &mut state.in_front;
            if front.written >= said {
                return;
            }
            front.trim(now_ms());
            (front.told.clone(), front.said)
        };
        let Some(user_id) = client.user_id() else {
            return;
        };
        let Ok(raw) = Raw::new(&content) else { return };
        let request = set_global_account_data::v3::Request::new_raw(
            user_id.to_owned(),
            TYPE.into(),
            raw.cast_unchecked(),
        );
        let started = Instant::now();
        let written = client
            .send(request)
            .with_request_config(RequestConfig::new().timeout(WRITE_PATIENCE).disable_retry())
            .await;
        tracing::debug!(
            target: "dirac::elsewhere",
            said,
            ok = written.is_ok(),
            took = ?started.elapsed(),
            "wrote what is in front of the user"
        );
        let mut state = self.state.lock().unwrap();
        match written {
            Ok(_) => state.in_front.written = said,
            Err(error) => {
                tracing::debug!(%error, "could not say what is in front of the user");
                // The window's next word writes it.
                state.in_front.signed.clear();
            }
        }
    }
}

impl Active {
    /// A window says which room the user has in front of them in it, or that
    /// there is none. The account's other devices, if there are any, are told
    /// once it stayed there ([`STAYED`]) and nothing else told them lately.
    pub(in crate::account) async fn in_front(
        self: &Arc<Self>,
        params: InFrontParams,
    ) -> Result<()> {
        let room_id = match &params.room_id {
            Some(room_id) => Some(Self::room_id(room_id)?),
            None => None,
        };
        let due = {
            let mut state = self.elsewhere.state.lock().unwrap();
            let now = now_ms();
            state.in_front.show(params.window, room_id.as_deref(), now);
            room_id.and_then(|room_id| Some((state.in_front.due(&room_id, now)?, room_id)))
        };
        let Some((mut wait, room_id)) = due else {
            return Ok(());
        };
        // In a muted room no device alerts for anything it would wait with.
        let alerts = self.client.get_room(&room_id).is_some_and(|room| {
            room.state() == RoomState::Joined
                && room.cached_user_defined_notification_mode() != Some(RoomNotificationMode::Mute)
        });
        if !alerts {
            return Ok(());
        }
        let active = self.clone();
        self.tasks.spawn_tracked(async move {
            // Until it stayed long enough, or the user turned away.
            while !wait.is_zero() {
                matrix_sdk::sleep::sleep(wait).await;
                let state = active.elsewhere.state.lock().unwrap();
                match state.in_front.due(&room_id, now_ms()) {
                    Some(left) => wait = left,
                    None => return,
                }
            }
            if !active.has_other_devices().await {
                return;
            }
            {
                let mut state = active.elsewhere.state.lock().unwrap();
                let now = now_ms();
                if state.in_front.due(&room_id, now).is_none() {
                    return;
                }
                state.in_front.say(&room_id, None, now);
            }
            active.elsewhere.write(&active.client).await;
        });
        Ok(())
    }

    /// Whether the account has another device that could alert, or be in use.
    /// One without keys is not known here, and does not read what this one
    /// says.
    pub(in crate::account) async fn has_other_devices(&self) -> bool {
        let encryption = self.client.encryption();
        let Ok(devices) = encryption.get_user_devices(&self.user_id).await else {
            return true;
        };
        let this = self.client.device_id();
        let mut others = devices
            .devices()
            .filter(|device| !device.is_deleted() && !device.is_dehydrated());
        // Without this device in it, the list is not here yet.
        !devices.keys().any(|id| Some(id) == this)
            || others.any(|device| Some(device.device_id()) != this)
    }

    /// Whether a window here has the room in front of the user.
    pub(in crate::account) fn in_front_here(&self, room_id: &RoomId) -> bool {
        self.elsewhere.in_front_here(room_id, now_ms())
    }

    /// A message that notifies came in a room that is in front of the user
    /// in a window here: the account's other devices are told, unless its
    /// read tells them; once, however many ways it comes. Not for a call:
    /// it rings everywhere.
    pub(in crate::account) fn tell_in_front(self: &Arc<Self>, room: &Room, event: &TimelineEvent) {
        let Some(event_id) = event.event_id().map(ToOwned::to_owned) else {
            return;
        };
        if rings(event) {
            return;
        }
        {
            let mut state = self.elsewhere.state.lock().unwrap();
            let front = &mut state.in_front;
            if !front.shows(room.room_id(), now_ms()) || !front.take_up(&event_id) {
                return;
            }
        }
        let (active, room, event) = (self.clone(), room.clone(), event.clone());
        // Ends with the account.
        self.tasks.spawn_tracked(async move {
            let deadline = Instant::now() + READ_PATIENCE;
            if active.until_read(&room, &event, deadline, &|| false).await {
                return;
            }
            if !active.has_other_devices().await {
                return;
            }
            {
                let mut state = active.elsewhere.state.lock().unwrap();
                let now = now_ms();
                // The user turned away meanwhile: the other devices tell it.
                if !state.in_front.say_seen(room.room_id(), &event_id, now) {
                    return;
                }
            }
            tracing::debug!(target: "dirac::elsewhere", %event_id, "saying it came in front of the user");
            active.elsewhere.write(&active.client).await;
        });
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::ruma::{event_id, room_id};
    use serde_json::json;

    use super::*;

    const NOW: u64 = 1_800_000_000_000;
    const MINUTE: u64 = 60_000;

    fn front(device: &str) -> InFront {
        InFront {
            device: device.to_owned(),
            ..Default::default()
        }
    }

    fn show(front: &mut InFront, window: &str, room_id: &RoomId, at: u64) {
        front.show(window.to_owned(), Some(room_id), at);
    }

    /// A window's word holds for a little longer than it takes to repeat it.
    #[test]
    fn a_window_that_stops_saying_so_shows_nothing() {
        let (hall, attic) = (
            room_id!("!hall:example.org"),
            room_id!("!attic:example.org"),
        );
        let mut front = front("HERE");
        show(&mut front, "1", hall, NOW);
        assert!(front.shows(hall, NOW + MINUTE));
        assert!(!front.shows(attic, NOW));
        assert!(!front.shows(hall, NOW + 2 * MINUTE), "it went");
        show(&mut front, "2", hall, NOW + 2 * MINUTE);
        assert!(front.shows(hall, NOW + 2 * MINUTE), "another window");
    }

    /// The others are told of a room the user stayed in, once in a while, and
    /// of none they passed by or that a receipt told of.
    #[test]
    fn only_a_room_stayed_in_is_told_of() {
        let (hall, attic) = (
            room_id!("!hall:example.org"),
            room_id!("!attic:example.org"),
        );
        let stayed = STAYED.as_millis() as u64;
        let mut front = front("HERE");
        show(&mut front, "1", hall, NOW);
        assert_eq!(front.due(hall, NOW), Some(STAYED));
        show(&mut front, "1", attic, NOW + 500);
        assert_eq!(front.due(hall, NOW + stayed), None, "passed by");
        // Gone and back: from the start.
        front.show("1".to_owned(), None, NOW + 1000);
        assert_eq!(front.due(attic, NOW + 1000), None);
        show(&mut front, "1", attic, NOW + 1500);
        assert_eq!(front.due(attic, NOW + 1500), Some(STAYED));
        // Said again meanwhile: from when it came in front.
        show(&mut front, "1", attic, NOW + 1500 + stayed);
        assert_eq!(
            front.due(attic, NOW + 1500 + stayed),
            Some(Duration::ZERO),
            "it stayed"
        );
        let told = NOW + 1500 + stayed;
        front.say(attic, None, told);
        let again = told + SIGN_AFTER.as_millis() as u64;
        for at in (told..again).step_by(30_000) {
            show(&mut front, "1", attic, at);
            assert_eq!(front.due(attic, at), None, "told lately");
        }
        show(&mut front, "1", attic, again);
        assert_eq!(front.due(attic, again), Some(Duration::ZERO));
        assert!(
            Duration::from_millis(again - told) + Duration::from_secs(30) + WRITE_PATIENCE
                < super::super::RECENT,
            "while the others still count the last"
        );
    }

    /// What one device says, another hears: of that room and that message.
    #[test]
    fn what_a_device_says_is_heard_on_another() {
        let hall = room_id!("!hall:example.org");
        let mut there = front("THERE");
        there.say(hall, Some(event_id!("$a")), NOW);
        there.say(hall, None, NOW + MINUTE);
        there.trim(NOW + MINUTE);
        let mut here = front("HERE");
        let written = serde_json::to_value(&there.told).unwrap();
        let heard: Content = serde_json::from_value(written).unwrap();
        assert_eq!(
            here.take(heard, NOW + 2 * MINUTE),
            [(hall.to_owned(), NOW + MINUTE)],
            "as a start finds it, by that device's clock"
        );
        let entry = here.told.elsewhere(hall, "HERE").unwrap();
        assert_eq!(entry.events, ["$a"]);
        assert!(here.told.elsewhere(hall, "THERE").is_none(), "its own");
    }

    /// What comes while this device runs was said just now, also by a device
    /// whose clock is wrong; what stays the same was not said again.
    #[test]
    fn a_wrong_clock_does_not_count() {
        let (hall, attic) = (
            room_id!("!hall:example.org"),
            room_id!("!attic:example.org"),
        );
        let mut there = front("THERE");
        let mut here = front("HERE");
        let long_ago = NOW - 60 * MINUTE;
        here.take(Content::default(), NOW);
        there.say(hall, None, long_ago);
        assert_eq!(here.take(there.told.clone(), NOW), [(hall.to_owned(), NOW)]);
        there.say(attic, None, long_ago);
        let heard = here.take(there.told.clone(), NOW + MINUTE);
        assert!(heard.contains(&(attic.to_owned(), NOW + MINUTE)));
        assert!(heard.contains(&(hall.to_owned(), long_ago)));
    }

    /// Two devices that say something at once: neither forgets its own.
    #[test]
    fn what_this_device_says_outlives_an_older_word() {
        let hall = room_id!("!hall:example.org");
        let mut here = front("HERE");
        here.say(hall, Some(event_id!("$b")), NOW);
        here.take(Content::default(), NOW);
        assert_eq!(here.told.rooms[hall].events, ["$b"]);
        let mut there = front("THERE");
        there.say(hall, Some(event_id!("$c")), NOW + 1);
        here.take(there.told.clone(), NOW + 1);
        assert_eq!(here.told.rooms[hall].device, "THERE", "the user moved on");
        here.say(hall, Some(event_id!("$d")), NOW + 2);
        assert_eq!(here.told.rooms[hall].events, ["$d"], "and came back");
    }

    /// It stays small: ten minutes, and the newest of it.
    #[test]
    fn little_is_kept() {
        let hall = room_id!("!hall:example.org");
        let mut front = front("HERE");
        for i in 0..30 {
            let event_id = EventId::parse(format!("$e{i}")).unwrap();
            front.say(hall, Some(&event_id), NOW);
        }
        assert_eq!(front.told.rooms[hall].events.len(), EVENTS_KEPT);
        assert_eq!(front.told.rooms[hall].events.last().unwrap(), "$e29");
        for i in 0..20 {
            let room_id = RoomId::parse(format!("!r{i}:example.org")).unwrap();
            front.say(&room_id, None, NOW + i);
        }
        front.trim(NOW + 20);
        assert_eq!(front.told.rooms.len(), ROOMS_KEPT);
        front.trim(NOW + 11 * MINUTE);
        assert!(front.told.rooms.is_empty());
    }

    /// A message is taken up to tell once, however many ways it comes; one
    /// of long ago is forgotten.
    #[test]
    fn a_message_is_taken_up_once() {
        let mut front = front("HERE");
        assert!(front.take_up(event_id!("$a")));
        assert!(!front.take_up(event_id!("$a")), "again");
        for i in 0..TAKEN_KEPT {
            front.take_up(&EventId::parse(format!("$e{i}")).unwrap());
        }
        assert!(front.take_up(event_id!("$a")), "forgotten");
    }

    /// A message the user turned away from before it was told is not said to
    /// be in front of them.
    #[test]
    fn a_message_turned_away_from_is_not_said() {
        let hall = room_id!("!hall:example.org");
        let mut front = front("HERE");
        show(&mut front, "1", hall, NOW);
        assert!(front.say_seen(hall, event_id!("$a"), NOW));
        front.windows.remove("1");
        assert!(!front.say_seen(hall, event_id!("$b"), NOW + 250));
        assert_eq!(front.told.rooms[hall].events, [event_id!("$a")]);
        assert_eq!(front.said, 1, "nothing more to write");
    }

    /// A call is told everywhere, whatever is in front of the user.
    #[test]
    fn a_call_is_not_a_message_seen() {
        let event = |event_type: &str| {
            let event = json!({ "type": event_type, "event_id": "$a", "content": {} });
            TimelineEvent::from_plaintext(Raw::from_json(
                serde_json::value::to_raw_value(&event).unwrap(),
            ))
        };
        for event_type in RING_TYPES {
            assert!(rings(&event(event_type)));
        }
        assert!(!rings(&event("m.room.message")));
    }
}
