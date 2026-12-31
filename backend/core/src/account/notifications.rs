//! Events to tell the user about: those of each sync that notify by this
//! device's rules (`matching`), and the homeserver's record of the ones its
//! push rules notified about (the inbox).

use dirac_protocol::{
    BackendError, ErrorCode, RawRequestParams,
    notifications::{
        CanDeliverParams, Deliverable, ListNotificationsParams, ListedNotification, MuteRoomParams,
        Notification, NotificationsPage, NotificationsParams, StillUnreadParams,
    },
    timeline::Shield,
};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use matrix_sdk::{
    Room, RoomState,
    config::RequestConfig,
    deserialized_responses::{EncryptionInfo, TimelineEvent},
    executor::spawn,
    ruma::{
        EventId, OwnedEventId, OwnedRoomId, OwnedUserId, RoomId,
        api::client::{
            push::{delete_pushrule, set_pushrule, set_pushrule_enabled},
            room::get_room_event,
        },
        events::{AnyGlobalAccountDataEvent, AnySyncTimelineEvent, GlobalAccountDataEventType},
        push::{
            EventMatchConditionData, NewConditionalPushRule, NewPushRule, PushCondition, RuleKind,
        },
        serde::Raw,
    },
    sleep::sleep,
    sync::RoomUpdates,
};
use tokio::sync::broadcast::{self, error::RecvError};

use super::{
    Active,
    elsewhere::Elsewhere,
    ledger::{Evidence, ServerRow, held_notification_was_read},
    matching::{self, Me},
    notification_text::message_text,
    placement::Links,
    unread::RoomKind,
};
use crate::{
    conn::Emitter,
    error::{Context, Result},
};

/// A row of the homeserver's list for a message redacted: read, with
/// nothing of what it said, so that the page drops any copy of it.
fn removed_row(room_id: &str, message: &str, ts: u64) -> ListedNotification {
    ListedNotification {
        room_id: room_id.to_owned(),
        read: true,
        ts,
        highlight: false,
        event: serde_json::json!({
            "type": "m.room.message",
            "event_id": message,
            "content": {},
            "unsigned": { "redacted_because": {} },
        }),
        sender_name: None,
        sender_avatar_url: None,
        notified_event_id: None,
    }
}

/// The events found worth a notification, on their way to the UIs that
/// listen.
pub(crate) type Feed = broadcast::Sender<Notification>;

pub(crate) fn feed() -> Feed {
    broadcast::channel(32).0
}

/// How often, and how far apart, an event that arrived before its key is
/// tried again.
const KEY_WAIT_TRIES: usize = 10;
#[cfg(not(test))]
const KEY_WAIT_STEP: Duration = Duration::from_secs(1);
#[cfg(test)]
const KEY_WAIT_STEP: Duration = Duration::from_millis(20);

const ENCRYPTED: &str = "m.room.encrypted";

/// How many messages the list of those this device counts holds at most,
/// the newest.
const LOCAL_LISTED: usize = 500;

// A waiting alert's event can have left memory. Check nearby stored chunks
// for proof of its order without fetching history.
const DELIVERY_READ_CHUNKS: usize = 32;

/// The fields of an event a notification needs.
#[derive(serde::Deserialize)]
struct Event {
    event_id: String,
    sender: OwnedUserId,
    #[serde(rename = "type")]
    event_type: String,
    #[serde(default)]
    content: serde_json::Value,
    #[serde(default)]
    unsigned: serde_json::Value,
    #[serde(default)]
    origin_server_ts: serde_json::Value,
}

/// Passes the events of a sync that notify by the rules on to the feed.
///
/// The key of an encrypted event can arrive a moment after it: such an
/// event is tried again for a while, off the sync's own path, and passed on
/// once it can be read. One whose key does not come is told without what it
/// says, where a message of its room notifies, and again with it once the
/// key is here (`Active::tell_sealed`).
/// Takes each sync's rooms from the SDK in order with the sync itself, and
/// hands on those of every sync after the first of the run: the first brings
/// what happened while the app was closed, which the counts tell about, and
/// announcing every event of it would not. So with the first sync after a
/// request failed, which brings what happened while the connection was down
/// (`session::announces`), as v1.9.3 had it.
///
/// The SDK sends a sync's rooms on, then calls the handlers of the sync's
/// events, and only then moves the room list on from its state before the
/// sync, all in the task that syncs. A handler of timeline events sees the
/// state from before its own sync, so the rooms it takes in at that moment
/// (its own sync's, and those of earlier syncs without timeline events, which
/// have nothing to announce) belong to the first sync exactly when the room
/// list had not synced yet. Rooms waiting in a channel and a state watched
/// apart could be taken in either order.
///
/// A sync can also bring a room's events again: Synapse sends a room's
/// latest events over once the room is subscribed with a longer timeline
/// than its list asks for, as when a room is opened or readied. What a sync
/// of this run brought already is no news, so a room's events up to the
/// newest one an earlier sync brought are left out.
pub(super) fn live_updates(
    client: &matrix_sdk::Client,
    states: eyeball::Subscriber<matrix_sdk_ui::room_list_service::State>,
    newest: Arc<std::sync::Mutex<Newest>>,
    told: Arc<std::sync::Mutex<Told>>,
    elsewhere: Arc<Elsewhere>,
    background: tokio::sync::watch::Receiver<bool>,
) -> (
    tokio::sync::mpsc::UnboundedReceiver<Live>,
    matrix_sdk::event_handler::EventHandlerHandle,
) {
    let updates = Arc::new(std::sync::Mutex::new(
        client.subscribe_to_all_room_updates(),
    ));
    let states = Arc::new(states);
    let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
    let me = client.user_id().map(ToOwned::to_owned);
    let handle = client.add_event_handler(move |_: Raw<AnySyncTimelineEvent>| {
        let taken = if *background.borrow() {
            Taken::Briefly
        } else if super::session::announces(&states.get()) {
            Taken::Live
        } else {
            Taken::Silently
        };
        take_sent_noting(
            &mut updates.lock().unwrap(),
            taken,
            &mut newest.lock().unwrap(),
            &mut told.lock().unwrap(),
            &sender,
            &mut |rooms| {
                for (room_id, update) in &rooms.joined {
                    if let Some(me) = &me {
                        elsewhere.take(me, room_id, update);
                    }
                }
            },
        );
        std::future::ready(())
    });
    (receiver, handle)
}

/// What the syncs hand on to announce: the rooms with what is news in them,
/// and the events whose redaction a sync brought (any sync of the run, the
/// first included), seen for the first time in this run.
pub(crate) struct Live {
    pub(crate) rooms: RoomUpdates,
    pub(crate) removed: Vec<(OwnedRoomId, OwnedEventId)>,
}

/// The newest event of each room that a sync of this run brought. The read
/// after a join (`Active::read_after_join`) puts the join there when no sync
/// brought it (Continuwuity's answer that crosses the join leaves it out), as
/// the sync would have: what a later sync brings again up to the join is no
/// news then either.
pub(crate) type Newest = HashMap<OwnedRoomId, OwnedEventId>;

/// How a sync's events are taken in.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Taken {
    /// They are news.
    Live,
    /// They happened while nothing ran: noted, and only those a push named
    /// meanwhile are handed on.
    Silently,
    /// By a sync in the background: noted, and none handed on. Each push
    /// tells its own there, or decided that it is not to be told.
    Briefly,
}

/// Takes the rooms sent so far, leaves out of each the events up to the
/// newest one an earlier sync brought (`newest`), and hands on those with
/// timeline events left when they are taken in `Live`. Otherwise it notes
/// the events as taken in silently, and hands on only those a push named
/// meanwhile, which the push left for the sync to tell (`Told`); none of a
/// sync in the background.
///
/// The redactions every sync brings are noted (`Told::redacted`) before
/// anything of the same sync is announced, and handed on: what was told of
/// the events they remove is taken down, whichever run told it.
///
/// Sliding Sync can bring history and live events in the same response, even
/// for a room not yet seen by this run. The server counts the live suffix
/// from the previous sync position. For a server that omits the count, keep
/// messages that could be new and use any event ID boundary we already have.
///
/// `note` sees each sync's rooms first, whole: where the user is on another
/// device (`elsewhere`) is known before anything of the sync is announced.
fn take_sent_noting(
    updates: &mut broadcast::Receiver<RoomUpdates>,
    taken: Taken,
    newest: &mut Newest,
    told: &mut Told,
    sender: &tokio::sync::mpsc::UnboundedSender<Live>,
    note: &mut dyn FnMut(&RoomUpdates),
) {
    loop {
        match updates.try_recv() {
            Ok(mut rooms) => {
                note(&rooms);
                let mut removed = Vec::new();
                for (room_id, update) in &rooms.joined {
                    for event in &update.timeline.events {
                        let target = super::unread::peek(event)
                            .as_ref()
                            .and_then(super::unread::redaction_target);
                        if let Some(target) = target
                            && told.redacted.insert(target.clone())
                        {
                            removed.push((room_id.clone(), target));
                        }
                    }
                }
                for (room_id, update) in &mut rooms.joined {
                    let events = &mut update.timeline.events;
                    let last = events.iter().rev().find_map(TimelineEvent::event_id);
                    let previous =
                        last.and_then(|id| newest.insert(room_id.clone(), id.to_owned()));
                    let known = previous.and_then(|id| {
                        events
                            .iter()
                            .rposition(|event| event.event_id() == Some(&*id))
                    });
                    let first_live = if taken == Taken::Live {
                        let from_sync = rooms.num_live.get(room_id).map_or(0, |&count| {
                            events
                                .len()
                                .saturating_sub(usize::try_from(count).unwrap_or(usize::MAX))
                        });
                        from_sync.max(known.map_or(0, |index| index + 1))
                    } else {
                        events.len()
                    };
                    let mut index = 0;
                    events.retain(|event| {
                        let history = index < first_live;
                        index += 1;
                        let Some(id) = event.event_id().map(ToOwned::to_owned) else {
                            return false;
                        };
                        let awaited = told.awaited.remove(&id);
                        if history {
                            told.silent.insert(id);
                        }
                        !history || (awaited && taken != Taken::Briefly)
                    });
                }
                if !removed.is_empty()
                    || rooms.joined.values().any(|u| !u.timeline.events.is_empty())
                {
                    let _ = sender.send(Live { rooms, removed });
                }
            }
            Err(broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(_) => return,
        }
    }
}

#[cfg(test)]
fn take_sent(
    updates: &mut broadcast::Receiver<RoomUpdates>,
    live: bool,
    newest: &mut Newest,
    told: &mut Told,
    sender: &tokio::sync::mpsc::UnboundedSender<Live>,
) {
    let taken = if live { Taken::Live } else { Taken::Silently };
    take_sent_noting(updates, taken, newest, told, sender, &mut |_| {});
}

/// Announces what the syncs after the first bring (`live_updates`), for as
/// long as the account runs.
pub(super) async fn announce_task(
    active: Arc<Active>,
    mut live: tokio::sync::mpsc::UnboundedReceiver<Live>,
    handle: matrix_sdk::event_handler::EventHandlerHandle,
) {
    let _guard = active.client.event_handler_drop_guard(handle);
    // What comes in a room in front of the user here is told to the
    // account's other devices as each sync brings it, not behind what is
    // announced before it, which can wait seconds for a sender's devices.
    let (queued, mut queue) = tokio::sync::mpsc::unbounded_channel();
    let taking = async {
        // Ends with the syncs, and the announcements after what is queued.
        let queued = queued;
        while let Some(live) = live.recv().await {
            // The names the rules read may have changed with these rooms:
            // the sync task forgets them too, but this may come first.
            super::unread::forget_renamed(&active, &live.rooms);
            tell_in_front_as_it_comes(&active, &live.rooms);
            if queued.send(live).is_err() {
                return;
            }
        }
    };
    let announcing = async {
        while let Some(Live { rooms, removed }) = queue.recv().await {
            // Deleted: whatever was told of it goes, in this run or an
            // earlier one, before anything else of the sync is told.
            for (room_id, event_id) in removed {
                active.withdraw_deleted(&room_id, &event_id).await;
            }
            announce(&active, &rooms).await;
        }
    };
    futures_util::future::join(taking, announcing).await;
}

/// Of what a sync brought in the rooms a window here has in front of the
/// user, the messages that notify are told to the account's other devices
/// (`Active::tell_in_front`), each room apart. One whose key has not come is
/// told once it has (`announce`).
fn tell_in_front_as_it_comes(active: &Arc<Active>, rooms: &RoomUpdates) {
    for (room_id, update) in &rooms.joined {
        if update.timeline.events.is_empty() || !active.in_front_here(room_id) {
            continue;
        }
        let Some(room) = active.client.get_room(room_id) else {
            continue;
        };
        let events: Vec<TimelineEvent> = update
            .timeline
            .events
            .iter()
            .filter(|event| !is_sealed(event))
            .cloned()
            .collect();
        tracing::debug!(
            target: "dirac::elsewhere",
            %room_id,
            sealed = update.timeline.events.len() - events.len(),
            open = events.len(),
            "a sync brought messages in front of the user"
        );
        let telling = active.clone();
        // Ends with the account.
        active.tasks.spawn_tracked(async move {
            let active = telling;
            for event in &events {
                if notifies(&active, &room, event).await {
                    active.tell_in_front(&room, event);
                }
            }
        });
    }
}

pub(crate) async fn announce(active: &Arc<Active>, updates: &RoomUpdates) {
    for (room_id, update) in &updates.joined {
        if update.timeline.events.is_empty() {
            continue;
        }
        let Some(room) = active.client.get_room(room_id) else {
            continue;
        };
        for event in &update.timeline.events {
            let Ok(Some(event_type)) = event.raw().get_field::<String>("type") else {
                continue;
            };
            if event_type != ENCRYPTED {
                super::rings::observe(active, room_id, event.raw());
                announce_readable(active, &room, event).await;
                continue;
            }
            let Some(event_id) = event.event_id().map(ToOwned::to_owned) else {
                continue;
            };
            let telling = active.clone();
            let room = room.clone();
            let sealed = event.clone();
            // Ends with the account: no key comes once its sync stopped, and
            // a clear of the cache waits until nothing holds the client.
            active.tasks.spawn_tracked(async move {
                let active = telling;
                let Some(cache) = active.client.event_cache() else {
                    return;
                };
                let Ok((cache, _handles)) = cache.room(room.room_id()).await else {
                    return;
                };
                for _ in 0..KEY_WAIT_TRIES {
                    sleep(KEY_WAIT_STEP).await;
                    let Ok(Some(current)) = cache.find_event(&event_id).await else {
                        continue;
                    };
                    if is_redacted(&current) {
                        judged(&active, &current);
                        return;
                    }
                    let event = if is_sealed(&current) {
                        let Ok(event) = room
                            .decrypt_event(current.raw().cast_ref_unchecked(), None)
                            .await
                        else {
                            continue;
                        };
                        // Given back as it came, its key is still missing.
                        if is_sealed(&event) {
                            continue;
                        }
                        event
                    } else {
                        current
                    };
                    let notification = match notice(&active, &room, &event).await {
                        Some(notification) => {
                            edit_checked(&active, room.room_id(), notification).await
                        }
                        None => None,
                    };
                    let notification = match (notification, active.waits_elsewhere(room.room_id()))
                    {
                        (Some(_), Some(waiting))
                            if active.wait_elsewhere(&room, &event, &waiting).await =>
                        {
                            None
                        }
                        (notification, _) => notification,
                    };
                    // On the device's list before it goes out.
                    if let Some(notification) = &notification {
                        active
                            .pushes
                            .record_posted(
                                room.room_id().to_owned(),
                                event_id.clone(),
                                super::unread::edited(&notification.content),
                            )
                            .await;
                    }
                    // A sync can delete the message while we decrypt it or
                    // calculate the notification, or bring a read of it.
                    // Hold its view through sending.
                    let applied = active.client.hold_applied_sync().await;
                    if !applied.state.settled() {
                        continue;
                    }
                    let notification = match notification {
                        Some(_) if held_notification_was_read(&room, &event).await => None,
                        notification => notification,
                    };
                    let judged_current = cache
                        .with_current_event(&event_id, |current| {
                            let Some(current) = current else { return false };
                            let mut telling = None;
                            if !is_redacted(current) {
                                super::rings::observe(&active, room.room_id(), event.raw());
                                if let Some(notification) = notification {
                                    telling = Some(tell(&active, notification, true));
                                }
                            }
                            judged_unless_unheard(&active, &event, telling);
                            true
                        })
                        .await;
                    if matches!(judged_current, Ok(true)) {
                        return;
                    }
                }
                active.tell_sealed(&room, &sealed).await;
            });
        }
    }
}

/// Announces an event that can be read, if it notifies by the rules.
async fn announce_readable(active: &Arc<Active>, room: &Room, event: &TimelineEvent) {
    let Some(notification) = notice(active, room, event).await else {
        judged_unless_unheard(active, event, None);
        return;
    };
    // The user may be reading the room on another device: told only once its
    // read had a moment to come, apart, so that no other room waits.
    if let Some(waiting) = active.waits_elsewhere(room.room_id()) {
        let (active, room, event) = (active.clone(), room.clone(), event.clone());
        spawn(async move {
            let telling = if active.wait_elsewhere(&room, &event, &waiting).await {
                None
            } else {
                tell_unread(&active, &room, &event, notification).await
            };
            judged_unless_unheard(&active, &event, telling);
        });
        return;
    }
    let telling = tell_unread(active, room, event, notification).await;
    judged_unless_unheard(active, event, telling);
}

/// Announces, of events read from the homeserver after a join
/// (`Active::read_after_join`), oldest first, those no sync brought, as
/// [`announce`] does; a sync that brings one later finds it told. Rings are
/// the read's own.
pub(super) async fn announce_read(active: &Arc<Active>, room: &Room, events: &[TimelineEvent]) {
    for event in events {
        let Some(id) = event.event_id().map(ToOwned::to_owned) else {
            continue;
        };
        {
            let told = active.told.lock().unwrap();
            if told.judged.contains(&id) || told.settled.contains(&id) || told.was_told(&id) {
                continue;
            }
        }
        if !is_sealed(event) {
            announce_readable(active, room, event).await;
            continue;
        }
        // Its key can come a moment later, as in `announce`; the device may
        // hold no copy of the event in its cache.
        let (telling, room, raw) = (active.clone(), room.clone(), event.raw().clone());
        active.tasks.spawn_tracked(async move {
            let active = telling;
            for _ in 0..KEY_WAIT_TRIES {
                if let Ok(event) = room.decrypt_event(raw.cast_ref_unchecked(), None).await
                    && !is_sealed(&event)
                {
                    announce_readable(&active, &room, &event).await;
                    return;
                }
                sleep(KEY_WAIT_STEP).await;
            }
        });
    }
}

/// Tells a notification of an event the sync brought, unless the account
/// has read the event by now (here, elsewhere, or by writing after it), as
/// the syncs applied have it: held through sending, so that a read the next
/// sync brings comes after the notification.
async fn tell_unread(
    active: &Active,
    room: &Room,
    event: &TimelineEvent,
    notification: Notification,
) -> Option<Telling> {
    let Some(notification) = edit_checked(active, room.room_id(), notification).await else {
        return Some(Telling::Removed);
    };
    // On the device's list before it goes out: a process that ends after
    // it is told knows of it in the next run.
    let id = event.event_id().map(ToOwned::to_owned);
    if let Some(id) = &id {
        active
            .pushes
            .record_posted(
                room.room_id().to_owned(),
                id.clone(),
                super::unread::edited(&notification.content),
            )
            .await;
    }
    let _applied = active.client.hold_applied_sync().await;
    if held_notification_was_read(room, event).await {
        if let Some(id) = id {
            active.pushes.unlist_posted(id);
        }
        return None;
    }
    Some(tell_unless_deleted(active, Some(room), notification, true).await)
}

/// Whether the message an edit edits is known deleted: by a sync or fetch
/// of this run, by the room's event cache, or by the search index, which
/// keeps what this device learned was deleted across runs. With `ask`, and
/// no copy of it here, the homeserver is asked, and a deletion it tells is
/// written down. `Err` when the homeserver could not say.
pub(crate) async fn edited_deleted(
    active: &Active,
    room_id: &RoomId,
    target: &EventId,
    ask: bool,
) -> std::result::Result<bool, ()> {
    if active
        .told
        .lock()
        .unwrap()
        .redacted
        .contains(&target.to_owned())
    {
        return Ok(true);
    }
    if let Some(room) = active.client.get_room(room_id)
        && let Some((cache, _handles)) = crate::util::room_event_cache(&room).await
    {
        if super::unread::removed_here(&cache, target).await {
            return Ok(true);
        }
        if matches!(cache.find_event(target).await, Ok(Some(_))) {
            return Ok(false);
        }
    }
    // The index's record, with the deletions still waiting to go into it;
    // `None` while it cannot say (opening, or a room it must repair).
    let ids = vec![target.to_string()];
    let indexed = match active.client.get_room(room_id) {
        Some(room) => super::search::known_redacted(&active.search, &room, ids).await,
        None => active.search_known_redacted(room_id.as_str(), ids).await,
    };
    match &indexed {
        Some(gone) if gone.contains(target.as_str()) => return Ok(true),
        Some(_) if !ask => return Ok(false),
        None if !ask => return Err(()),
        _ => {}
    }
    let request = get_room_event::v3::Request::new(room_id.to_owned(), target.to_owned());
    match active
        .client
        .send(request)
        .with_request_config(RequestConfig::short_retry())
        .await
    {
        Ok(response) => {
            let deleted = serde_json::from_str::<serde_json::Value>(response.event.json().get())
                .is_ok_and(|event| super::unread::listed_redacted(&event));
            if deleted {
                active
                    .told
                    .lock()
                    .unwrap()
                    .redacted
                    .insert(target.to_owned());
                active
                    .search_deleted_seen(room_id.as_str(), [target.to_string()])
                    .await;
            }
            Ok(deleted)
        }
        // Not the account's to see, and the index knows of no deletion:
        // the edit says what it says. Unknown to the index too, nothing
        // can say.
        Err(error)
            if indexed.is_some()
                && crate::error::refused_with(error.as_client_api_error(), &[403, 404]) =>
        {
            Ok(false)
        }
        Err(_) => Err(()),
    }
}

/// A notification of the sync, checked for an edit of a message deleted
/// (`edited_deleted`, the homeserver asked): `None` for one. Where nothing
/// can say, it is told without what the edit says, which may be what a
/// deleted message said.
async fn edit_checked(
    active: &Active,
    room_id: &RoomId,
    mut notification: Notification,
) -> Option<Notification> {
    let Some(target) = super::unread::edited(&notification.content) else {
        return Some(notification);
    };
    match edited_deleted(active, room_id, &target, true).await {
        Ok(true) => None,
        Ok(false) => Some(notification),
        Err(()) => {
            notification.content = serde_json::json!({});
            notification.matched = None;
            Some(notification)
        }
    }
}

/// `tell`, unless the room's event cache holds the event, or the message
/// an edit edits, redacted: called under the syncs' applied view, so that
/// a sync applying the redaction meanwhile, or in the same response, is
/// applied whole first. A redaction any sync or fetch of this run saw is
/// checked by `tell` itself.
pub(crate) async fn tell_unless_deleted(
    active: &Active,
    room: Option<&Room>,
    notification: Notification,
    readable: bool,
) -> Telling {
    let Ok(id) = OwnedEventId::try_from(notification.event_id.as_str()) else {
        return Telling::Already;
    };
    let cache = match room {
        Some(room) => crate::util::room_event_cache(room).await,
        None => None,
    };
    let Some((cache, _handles)) = &cache else {
        return tell(active, notification, readable);
    };
    if let Some(target) = super::unread::edited(&notification.content)
        && super::unread::removed_here(cache, &target).await
    {
        return Telling::Removed;
    }
    cache
        .with_current_event(&id, |current| {
            if current.is_some_and(is_redacted) {
                Telling::Removed
            } else {
                tell(active, notification, readable)
            }
        })
        .await
        // Not checked: not told, and left to be tried again, as if nothing
        // had heard it.
        .unwrap_or(Telling::Nobody)
}

/// Whether the event is one this device could not read.
fn is_sealed(event: &TimelineEvent) -> bool {
    let kind = event.raw().get_field::<String>("type").ok().flatten();
    kind.as_deref() == Some(ENCRYPTED)
}

pub(super) fn is_redacted(event: &TimelineEvent) -> bool {
    event
        .raw()
        .get_field::<serde_json::Value>("unsigned")
        .ok()
        .flatten()
        .is_some_and(|unsigned| unsigned.get("redacted_because").is_some())
}

/// Notes that the sync judged an event, unless it was owed a notification
/// that nothing heard (`Telling::Nobody`): a push of that event must then
/// tell it itself, or fail and come again, instead of finding it settled.
/// Wakes the pushes that wait on it either way.
fn judged_unless_unheard(active: &Active, event: &TimelineEvent, telling: Option<Telling>) {
    if telling == Some(Telling::Nobody) {
        active.pushes.wake();
        return;
    }
    judged(active, event);
}

/// Notes that the sync judged an event, and wakes the pushes that wait on
/// it.
fn judged(active: &Active, event: &TimelineEvent) {
    if let Some(id) = event.event_id() {
        active.told.lock().unwrap().judged.insert(id.to_owned());
    }
    active.pushes.wake();
}

/// What to tell the user about an event the sync brought, if it notifies by
/// the rules. Where a window here has its room in front of the user, the
/// account's other devices are told as soon as it is known to notify
/// (`Active::tell_in_front`): before the sender's devices are asked for,
/// which can take seconds (`shield_known`), and they wait for no longer.
pub(super) async fn notice(
    active: &Arc<Active>,
    room: &Room,
    event: &TimelineEvent,
) -> Option<Notification> {
    let info = event.encryption_info().cloned();
    let (notification, _) =
        unshielded(active, room, event, info.as_deref(), &active.client, None).await?;
    active.tell_in_front(room, event);
    Some(shielded(active, room, info.as_deref(), notification, None, None).await)
}

/// Whether an event the sync brought notifies by the rules, as `notice`
/// finds it before it asks for anything.
async fn notifies(active: &Active, room: &Room, event: &TimelineEvent) -> bool {
    unshielded(active, room, event, None, &active.client, None)
        .await
        .is_some()
}

/// What the timeline warns about the sender of an event, if anything: by
/// the same lax policy (`timeline::shield`).
pub(super) fn shield_of(room: &Room, info: Option<&EncryptionInfo>) -> Option<Shield> {
    if !room.encryption_state().is_encrypted() {
        return None;
    }
    let Some(info) = info else {
        return Some(Shield::SentInClear);
    };
    use matrix_sdk::deserialized_responses::{ShieldState, ShieldStateCode as Code};
    let code = match info.verification_state.to_shield_state_lax() {
        ShieldState::None => return None,
        ShieldState::Red { code, .. } | ShieldState::Grey { code, .. } => code,
    };
    Some(match code {
        Code::UnknownDevice | Code::UnsignedDevice => Shield::Unsigned,
        Code::UnverifiedIdentity => Shield::Unverified,
        Code::AuthenticityNotGuaranteed | Code::VerificationViolation | Code::MismatchedSender => {
            Shield::Insecure
        }
    })
}

/// How long an event's notification waits for its sender's devices.
#[cfg(not(test))]
const DEVICES_PATIENCE: Duration = Duration::from_secs(3);
#[cfg(test)]
const DEVICES_PATIENCE: Duration = Duration::from_millis(100);

/// `shield_of`, once this device knows the sender's devices. It learns them
/// with the room's members, which a sync brings as they write: the first
/// message of someone can be told before that, and what came with its key
/// does not say that their device is signed. So they are asked for, once for
/// each key; for a push, waited for only while it keeps the time to tell
/// (`deadline`).
async fn shield_known(
    active: &Active,
    room: &Room,
    sender: &matrix_sdk::ruma::UserId,
    info: Option<&EncryptionInfo>,
    deadline: Option<matrix_sdk::ruma::time::Instant>,
) -> Option<Shield> {
    let shield = shield_of(room, info);
    let Some(session) = info.and_then(EncryptionInfo::session_id) else {
        return shield;
    };
    if shield != Some(Shield::Unsigned) {
        return shield;
    }
    let now = async || {
        let info = room.get_encryption_info(session, sender).await;
        match &info {
            Some(_) => shield_of(room, info.as_deref()),
            None => shield,
        }
    };
    let shield = now().await;
    if shield != Some(Shield::Unsigned)
        || !active
            .told
            .lock()
            .unwrap()
            .devices_asked
            .insert(session.to_owned())
    {
        return shield;
    }
    // Finished also when it takes longer, for the next message.
    let (client, user) = (active.client.clone(), sender.to_owned());
    let asked = spawn(async move { client.encryption().request_user_identity(&user).await });
    let cap = super::blocked_mentions::patience_cap(DEVICES_PATIENCE);
    let patience = deadline.map_or(cap, |deadline| {
        super::blocked_mentions::patience_before(deadline, cap)
    });
    match matrix_sdk::timeout::timeout(asked, patience).await {
        Ok(Ok(Ok(_))) => now().await,
        _ => shield,
    }
}

/// What to tell the user about an event, if it notifies by the rules, with
/// how it was encrypted given apart (what a fetched event carries beside its
/// JSON), and the account's push rules and blocked-mentions account
/// data as `rules_from` holds them (a push's small sync has them as they are
/// now): a room another app muted or a sender whose mentions were blocked
/// elsewhere holds even while the main sync is stopped.
///
/// `for_push`: `None` for the live main-client path; for a push, whether its
/// small sync brought the account's data and by when it must be done. Only
/// where blocking the sender changes what is told is the setting looked up
/// (`blocked_mentions::blocked_for_push`).
pub(super) async fn notice_by(
    active: &Active,
    room: &Room,
    event: &TimelineEvent,
    info: Option<&EncryptionInfo>,
    rules_from: &matrix_sdk::Client,
    for_push: Option<super::blocked_mentions::ForPush>,
) -> Option<Notification> {
    let deadline = for_push.as_ref().map(|push| push.deadline);
    let (notification, shield) =
        unshielded(active, room, event, info, rules_from, for_push).await?;
    Some(shielded(active, room, info, notification, shield, deadline).await)
}

/// `notice_by` but for what the timeline warns about the sender, which may
/// ask the homeserver (`shielded`): all that the event tells. For a push
/// whose lookup may decide nothing (both settings notify), that warning is
/// asked for here, first, and given back: `Some` once asked.
async fn unshielded(
    active: &Active,
    room: &Room,
    event: &TimelineEvent,
    info: Option<&EncryptionInfo>,
    rules_from: &matrix_sdk::Client,
    for_push: Option<super::blocked_mentions::ForPush>,
) -> Option<(Notification, Option<Option<Shield>>)> {
    let parsed: Event = event.raw().deserialize_as_unchecked().ok()?;
    // The creation of a room makes it unread, but tells the user nothing.
    if parsed.sender == active.user_id
        || parsed.event_type == ENCRYPTED
        || parsed.event_type == "m.room.create"
    {
        return None;
    }
    if parsed.unsigned.get("redacted_because").is_some() {
        return None;
    }
    if !eligible(active, room, &parsed.sender).await {
        return None;
    }
    if muted_on_homeserver(rules_from, room.room_id()).await {
        return None;
    }
    let rules = active.rules();
    let name = active.book.matcher.name(room).await;
    let me = Me {
        user_id: &active.user_id,
        display_name: name.as_deref(),
    };
    // An edit is checked against the message it edits first: an edit of a
    // removed message or of someone else's, or one a later edit replaced
    // already, tells nothing. Without the message, only what the edit itself
    // says (its `m.mentions`) counts.
    let previous = match super::unread::edited(&parsed.content) {
        Some(target) => match super::unread::check_new_edit(
            room,
            &target,
            &parsed.event_id,
            parsed.sender.as_str(),
            event,
            info.is_some(),
        )
        .await
        {
            super::unread::Checked::Invalid => return None,
            // Not held here: deleted as this device learned, in any run, it
            // tells nothing either.
            super::unread::Checked::Unknown => {
                if matches!(
                    edited_deleted(active, room.room_id(), &target, false).await,
                    Ok(true)
                ) {
                    return None;
                }
                None
            }
            super::unread::Checked::Valid { previous, .. } => previous,
        },
        None => None,
    };
    let traits = matching::traits(
        &parsed.event_type,
        &parsed.content,
        previous.as_ref(),
        &me,
        &rules,
    )?;
    let kind = RoomKind {
        direct: room.is_direct().await.unwrap_or(false),
        encrypted: room.encryption_state().is_encrypted(),
    };
    let sender = parsed.sender.as_str();
    // A thread's reply that names nobody is the thread's, not the room's.
    let judge = |rules: &super::unread::Rules| {
        let effect = matching::effect(rules, room.room_id(), kind, sender, &traits);
        if matching::kept_to_thread(&parsed.content, &effect) {
            matching::Effect::default()
        } else {
            effect
        }
    };
    let mut effect = judge(&rules);
    // What the timeline would warn about the sender, once asked for.
    let mut shield = None;
    if let Some(push) = &for_push {
        // What it would tell with the sender's setting the other way: only
        // if that differs is the setting looked up.
        let known = rules.is_mention_blocked(sender);
        let mut set = (**rules.blocked_mentions()).clone();
        if known {
            set.remove(sender);
        } else {
            set.insert(sender.to_owned());
        }
        let toggled = rules.with_blocked_mentions(Arc::new(set));
        let other = judge(&toggled);
        // Both notify: the warning is asked for either way, and first, before
        // a lookup takes of the push's time. With one, which keyword matched
        // is not sent, and may leave nothing to tell apart.
        if !told_alike(&effect, &other) && effect.notify && other.notify {
            shield =
                Some(shield_known(active, room, &parsed.sender, info, Some(push.deadline)).await);
        }
        let sent_alike = matches!(shield, Some(Some(_)))
            && effect.sound == other.sound
            && effect.ping == other.ping;
        if !told_alike(&effect, &other)
            && !sent_alike
            && super::blocked_mentions::blocked_for_push(
                rules_from,
                &active.user_id,
                &parsed.sender,
                known,
                push,
            )
            .await
                != known
        {
            effect = other;
        }
    }
    if !effect.notify {
        return None;
    }
    let sender_name = active.name_apart(room, &parsed.sender).await;
    let notification = Notification {
        room_id: room.room_id().to_string(),
        event_id: parsed.event_id,
        sender: parsed.sender.to_string(),
        sender_name,
        event_type: parsed.event_type,
        content: parsed.content,
        sound: effect.sound,
        highlight: effect.ping,
        matched: effect.matched,
        ts: parsed.origin_server_ts.as_u64(),
        shield: None,
        seq: None,
        room_name: room_name(room),
        text: String::new(),
    };
    Some((notification, shield))
}

/// A message the timeline would warn about says nothing of itself here, nor
/// which keyword it matched, which would say what it says. `known`: the
/// warning already asked for (`unshielded`); else it is asked for now, for a
/// push within its `deadline`.
async fn shielded(
    active: &Active,
    room: &Room,
    info: Option<&EncryptionInfo>,
    mut notification: Notification,
    known: Option<Option<Shield>>,
    deadline: Option<matrix_sdk::ruma::time::Instant>,
) -> Notification {
    let shield = match known {
        Some(shield) => shield,
        None => {
            let Ok(sender) = matrix_sdk::ruma::UserId::parse(notification.sender.as_str()) else {
                return notification;
            };
            shield_known(active, room, &sender, info, deadline).await
        }
    };
    if shield.is_some() {
        notification.content = serde_json::json!({});
        notification.matched = None;
    }
    notification.shield = shield;
    notification
}

/// Whether two effects tell the same: neither notifies, or both do alike.
fn told_alike(one: &matching::Effect, other: &matching::Effect) -> bool {
    (!one.notify && !other.notify)
        || (one.notify == other.notify
            && one.sound == other.sound
            && one.ping == other.ping
            && one.matched == other.matched)
}

/// The room's name as the SDK computed it, if it did and the room has one.
pub(super) fn room_name(room: &Room) -> Option<String> {
    match room.cached_display_name()? {
        matrix_sdk::RoomDisplayName::Empty | matrix_sdk::RoomDisplayName::EmptyWas(_) => None,
        name => Some(name.to_string()),
    }
}

/// Whether anything of `sender` in `room` may be told now: the account is
/// in the room, and does not ignore the sender.
pub(super) async fn eligible(
    active: &Active,
    room: &Room,
    sender: &matrix_sdk::ruma::UserId,
) -> bool {
    room.state() == matrix_sdk::RoomState::Joined && !active.client.is_user_ignored(sender).await
}

/// How many event IDs each list of `Told` keeps, the newest.
const TOLD_KEPT: usize = 1024;

/// A set that keeps the newest `TOLD_KEPT` of what went in.
pub(crate) struct Recent<T> {
    order: std::collections::VecDeque<T>,
    set: HashSet<T>,
}

impl<T> Default for Recent<T> {
    fn default() -> Self {
        Self {
            order: Default::default(),
            set: Default::default(),
        }
    }
}

impl<T: Clone + Eq + std::hash::Hash> Recent<T> {
    /// Puts `value` in; says whether it was new.
    pub(crate) fn insert(&mut self, value: T) -> bool {
        if !self.set.insert(value.clone()) {
            return false;
        }
        self.order.push_back(value);
        if self.order.len() > TOLD_KEPT
            && let Some(old) = self.order.pop_front()
        {
            self.set.remove(&old);
        }
        true
    }

    pub(crate) fn contains(&self, value: &T) -> bool {
        self.set.contains(value)
    }

    /// Takes `value` out; says whether it was there.
    pub(crate) fn remove(&mut self, value: &T) -> bool {
        if self.set.remove(value) {
            self.order.retain(|v| v != value);
            true
        } else {
            false
        }
    }
}

/// What the sync and the pushes told the user about, so that an event is
/// told once whichever brings it, and once more only to replace a
/// notification for an event that could not be read with what it says.
#[derive(Default)]
pub(crate) struct Told {
    /// Events a notification went out for, the newest.
    told: Recent<OwnedEventId>,
    /// Those of `told` that went out unread, as `notice_unreadable_by` has
    /// them.
    unread: Recent<OwnedEventId>,
    /// History the sync took in quietly. A push for one of these events
    /// can go straight to fetching it.
    pub(crate) silent: Recent<OwnedEventId>,
    /// Events a push named while the sync ran, which the sync is to tell
    /// about: it does even when it takes them in silently.
    pub(crate) awaited: Recent<OwnedEventId>,
    /// Events the sync judged, notifying or not: once judged, what the sync
    /// decided stands.
    pub(crate) judged: Recent<OwnedEventId>,
    /// The latest notifications that went out, to send again for a push of
    /// their event that a notifier did not acknowledge yet.
    sent: std::collections::VecDeque<Notification>,
    /// Events found read, or settled otherwise: told no more, whatever
    /// brings them again.
    pub(crate) settled: Recent<OwnedEventId>,
    /// Events whose redaction a sync or a fetch of this run saw: never told,
    /// and what was told of them is taken down.
    pub(crate) redacted: Recent<OwnedEventId>,
    /// The room keys whose senders' devices were asked for (`shield_known`).
    devices_asked: Recent<String>,
}

/// How many notifications `Told` keeps to send again.
const SENT_KEPT: usize = 64;

impl Told {
    /// Whether a notification went out for the event.
    pub(crate) fn was_told(&self, id: &OwnedEventId) -> bool {
        self.told.contains(id)
    }

    /// The notification that went out for the event, if it is still kept.
    pub(crate) fn sent(&self, id: &str) -> Option<&Notification> {
        self.sent.iter().rev().find(|n| n.event_id == id)
    }

    /// Puts `notification` in place of the one kept for its event: what
    /// its event says now, to send again.
    pub(crate) fn resend(&mut self, notification: Notification) {
        if self.sent(&notification.event_id).is_none() {
            // No longer kept (many went out since): kept again.
            self.keep(notification);
            return;
        }
        if let Some(kept) = self
            .sent
            .iter_mut()
            .find(|n| n.event_id == notification.event_id)
        {
            *kept = notification;
        }
    }

    /// The rooms and events of the notifications kept to send again: what
    /// this run told and a clear has not retired.
    pub(crate) fn shown(&self) -> Vec<(OwnedRoomId, OwnedEventId)> {
        self.sent
            .iter()
            .filter_map(|n| {
                Some((
                    OwnedRoomId::try_from(n.room_id.as_str()).ok()?,
                    OwnedEventId::try_from(n.event_id.as_str()).ok()?,
                ))
            })
            .collect()
    }

    /// Retires the notifications of the events `read`, which a clear
    /// closed.
    pub(crate) fn retire(&mut self, read: &HashSet<OwnedEventId>) {
        self.sent.retain(|n| {
            OwnedEventId::try_from(n.event_id.as_str()).is_ok_and(|id| !read.contains(&id))
        });
        // Told unread and closed: what it says, once readable, is no news.
        for id in read {
            self.unread.remove(id);
            self.settled.insert(id.clone());
        }
    }

    /// Keeps a notification that went out, to send again.
    fn keep(&mut self, notification: Notification) {
        self.sent.push_back(notification);
        if self.sent.len() > SENT_KEPT {
            self.sent.pop_front();
        }
    }
}

/// What `tell` came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Telling {
    /// It went out.
    Sent,
    /// One went out for the event already.
    Already,
    /// Nothing listens for the account's notifications: it went nowhere,
    /// and is not counted as told, so that the event is told again.
    Nobody,
    /// The event, or the message it edits, was redacted: nothing is told.
    Removed,
}

/// Sends a notification on to the UIs that listen, unless one went out for
/// its event already; `readable` says whether it says what the event says,
/// in which case it also replaces one that went out unread.
pub(crate) fn tell(active: &Active, mut notification: Notification, readable: bool) -> Telling {
    let Ok(id) = OwnedEventId::try_from(notification.event_id.as_str()) else {
        return Telling::Already;
    };
    let target = super::unread::edited(&notification.content);
    let mut told = active.told.lock().unwrap();
    if told.redacted.contains(&id) || target.as_ref().is_some_and(|t| told.redacted.contains(t)) {
        return Telling::Removed;
    }
    if told.settled.contains(&id)
        || told.told.contains(&id) && (!readable || !told.unread.contains(&id))
    {
        return Telling::Already;
    }
    // As it goes out: an edit that could not be checked was emptied since.
    notification.text = message_text(&notification);
    let notification_room = notification.room_id.clone();
    // Numbered under the lock, in the order they go out (`Book::stamp`).
    if let Ok(room_id) = RoomId::parse(&notification.room_id) {
        notification.seq = Some(active.book.stamp(&room_id));
    }
    // Under the lock, so that two tellings of one event never both go out.
    if active.notifications.send(notification.clone()).is_err() {
        return Telling::Nobody;
    }
    told.keep(notification);
    told.told.insert(id.clone());
    if readable {
        told.unread.remove(&id);
    } else {
        told.unread.insert(id.clone());
    }
    // Under the lock too: what takes down a whole room looks in the list for
    // anything of it that is unread (`Active::retire_read`).
    if let Ok(room_id) = OwnedRoomId::try_from(notification_room.as_str()) {
        active.pushes.note_posted(room_id, id, target);
    }
    drop(told);
    active.pushes.wake();
    Telling::Sent
}

/// Sends a notification told before again, as it is: an invitation a push
/// told, for a push handed over again before a notifier acknowledged it.
pub(crate) fn tell_again(active: &Active, notification: Notification) -> Telling {
    let Ok(id) = OwnedEventId::try_from(notification.event_id.as_str()) else {
        return Telling::Already;
    };
    let told = active.told.lock().unwrap();
    if told.settled.contains(&id) {
        return Telling::Already;
    }
    if active.notifications.send(notification).is_err() {
        return Telling::Nobody;
    }
    Telling::Sent
}

/// Notes that an event told unread was read and does not notify: it is
/// told no more. Says whether it had been told unread.
pub(crate) fn settle(active: &Active, id: &OwnedEventId) -> bool {
    let mut told = active.told.lock().unwrap();
    told.told.insert(id.clone());
    told.settled.insert(id.clone());
    told.sent
        .retain(|notification| notification.event_id != id.as_str());
    told.unread.remove(id)
}

/// What to tell the user about an event this device cannot read yet: that
/// its sender sent something, where a message the event says nothing more
/// of would notify by the rules, at that level. What it relates to is in the
/// clear and judged as that of one read: an edit and a reply kept to its
/// thread tell nothing before it is known whether they name the user. That
/// is not known here, so nothing pings. With the push rules as `rules_from`
/// holds them (`notice_by`).
pub(super) async fn notice_unreadable_by(
    active: &Active,
    room: &Room,
    event: &TimelineEvent,
    rules_from: &matrix_sdk::Client,
) -> Option<Notification> {
    let parsed: Event = event.raw().deserialize_as_unchecked().ok()?;
    if parsed.sender == active.user_id || parsed.event_type != ENCRYPTED {
        return None;
    }
    if muted_on_homeserver(rules_from, room.room_id()).await {
        return None;
    }
    if !eligible(active, room, &parsed.sender).await {
        return None;
    }
    let rules = active.rules();
    let me = Me {
        user_id: &active.user_id,
        display_name: None,
    };
    let mut content = serde_json::json!({ "msgtype": "m.text", "body": "" });
    if let Some(relation) = parsed.content.get("m.relates_to") {
        content["m.relates_to"] = relation.clone();
    }
    let traits = matching::traits("m.room.message", &content, None, &me, &rules)?;
    let kind = RoomKind {
        direct: room.is_direct().await.unwrap_or(false),
        encrypted: true,
    };
    let effect = matching::effect(
        &rules,
        room.room_id(),
        kind,
        parsed.sender.as_str(),
        &traits,
    );
    if !effect.notify || matching::kept_to_thread(&content, &effect) {
        return None;
    }
    let sender_name = active.name_apart(room, &parsed.sender).await;
    Some(Notification {
        room_id: room.room_id().to_string(),
        event_id: parsed.event_id,
        sender: parsed.sender.to_string(),
        sender_name,
        event_type: parsed.event_type,
        content: serde_json::json!({}),
        sound: effect.sound,
        highlight: false,
        matched: None,
        ts: parsed.origin_server_ts.as_u64(),
        shield: None,
        seq: None,
        room_name: room_name(room),
        text: String::new(),
    })
}

/// Whether the account's push rules, as `client` holds them, mute the room:
/// set by this app, or by another one.
pub(super) async fn muted_on_homeserver(client: &matrix_sdk::Client, room_id: &RoomId) -> bool {
    let muted = account_mutes(client).await;
    muted.is_some_and(|muted| muted.contains(room_id.as_str()))
}

/// The rooms the account's push rules mute, as `client` holds them; None
/// where it holds none, or none that can be read.
pub(super) async fn account_mutes(client: &matrix_sdk::Client) -> Option<BTreeSet<String>> {
    let rules = client
        .account()
        .account_data_raw(GlobalAccountDataEventType::PushRules)
        .await
        .ok()??;
    Some(mutes_in(&rules.deserialize_as().ok()?))
}

/// The rooms that the content of an `m.push_rules` mutes (`is_mute`).
fn mutes_in(rules: &serde_json::Value) -> BTreeSet<String> {
    let rules = rules["global"]["override"].as_array();
    let named = rules
        .into_iter()
        .flatten()
        .filter_map(|rule| Some((rule["rule_id"].as_str()?, rule)));
    named
        .filter(|(room_id, rule)| room_id.starts_with('!') && is_mute(rule, room_id))
        .map(|(room_id, _)| room_id.to_owned())
        .collect()
}

/// Whether an `override` push rule (as `m.push_rules` carries it) is the mute
/// of the room it is named after. The web client reads a mute the same way
/// when it takes the account's mutes in (`isMutedRule` in
/// `roomNotificationSync.ts`); the two must agree, or an unmute there leaves
/// the room muted here. A mute is
///
/// - enabled: a disabled rule silences nothing;
/// - exactly one condition, `event_match` on `room_id` with the rule's own
///   ID: a rule that also matches on something else silences only part of
///   the room, and one that matches on something else entirely is someone's
///   own rule;
/// - no action that notifies: no actions (the spec now), `dont_notify` (the
///   spec before) and no `actions` at all qualify.
fn is_mute(rule: &serde_json::Value, room_id: &str) -> bool {
    let enabled = rule["enabled"] != false;
    let silent = rule["actions"]
        .as_array()
        .is_none_or(|actions| !actions.iter().any(|a| a == "notify" || a == "coalesce"));
    let conditions = rule["conditions"].as_array().map_or(&[][..], Vec::as_slice);
    let whole_room = matches!(conditions, [condition]
        if condition["kind"] == "event_match"
            && condition["key"] == "room_id"
            && condition["pattern"] == room_id);
    rule["rule_id"] == room_id && enabled && silent && whole_room
}

impl Active {
    /// The account's `override` rule named after the room, if it has one.
    async fn room_override(&self, room_id: &RoomId) -> Result<Option<serde_json::Value>> {
        let rules = self
            .client
            .account()
            .account_data_raw(GlobalAccountDataEventType::PushRules)
            .await
            .context("reading the push rules")?
            .and_then(|raw| raw.deserialize_as::<serde_json::Value>().ok());
        Ok(rules
            .as_ref()
            .and_then(|rules| rules["global"]["override"].as_array())
            .and_then(|rules| {
                rules
                    .iter()
                    .find(|rule| rule["rule_id"] == room_id.as_str())
            })
            .cloned())
    }

    /// Mutes a room with the standard push rule, or deletes it.
    ///
    /// A rule named after the room that is not a mute (one that notifies, or
    /// matches on more than the room) is replaced by the mute: the user asked
    /// for the room to be quiet, and a rule named after a room is that room's
    /// rule by convention, as other clients write and replace it too. A
    /// disabled one is enabled again, since writing a rule leaves it as
    /// enabled or disabled as it was. Unmuting deletes only a mute, so that a
    /// rule of someone's own that a mute did not replace stays.
    pub(super) async fn mute_room(&self, params: MuteRoomParams) -> Result<()> {
        let room_id = Self::room_id(&params.room_id)?;
        let existing = self.room_override(&room_id).await?;
        let stored = existing
            .as_ref()
            .is_some_and(|rule| is_mute(rule, room_id.as_str()));
        // What this device wrote since is in the rules before a sync brings it.
        let known = self.rules().muted_there().contains(room_id.as_str());
        if params.muted {
            if stored && known {
                return Ok(());
            }
            let condition = PushCondition::EventMatch(EventMatchConditionData::new(
                "room_id".to_owned(),
                room_id.to_string(),
            ));
            let rule = NewConditionalPushRule::new(room_id.to_string(), vec![condition], vec![]);
            self.client
                .send(set_pushrule::v3::Request::new(NewPushRule::Override(rule)))
                .await
                .context("muting the room")?;
            if existing.is_some_and(|rule| rule["enabled"] == false) {
                self.client
                    .send(set_pushrule_enabled::v3::Request::new(
                        RuleKind::Override,
                        room_id.to_string(),
                        true,
                    ))
                    .await
                    .context("muting the room")?;
            }
            self.muted_by_us(&room_id, true);
            return Ok(());
        }
        if stored || known {
            self.client
                .send(delete_pushrule::v3::Request::new(
                    RuleKind::Override,
                    room_id.to_string(),
                ))
                .await
                .context("unmuting the room")?;
            self.muted_by_us(&room_id, false);
        }
        Ok(())
    }

    /// The homeserver took a mute of this device, or its end: it counts from
    /// now on, not only once a sync brings it.
    fn muted_by_us(&self, room_id: &RoomId, muted: bool) {
        self.rules_follow_mutes(|known| {
            let mut rooms = known.clone();
            match muted {
                true => rooms.insert(room_id.to_string()),
                false => rooms.remove(room_id.as_str()),
            };
            rooms
        });
    }

    /// Follows the rooms the account mutes, from before the syncs start on:
    /// a mute made in another app is one here, also where this device keeps
    /// its rooms' settings to itself. The homeserver sends no push for such a
    /// room, and nothing notifies (`muted_on_homeserver`); so it counts
    /// nothing, rings nothing and shows as muted, too.
    pub(super) fn follow_mutes(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        self.client
            .add_event_handler(move |raw: Raw<AnyGlobalAccountDataEvent>| {
                let weak = weak.clone();
                async move {
                    let event_type = raw.get_field::<String>("type").ok().flatten();
                    if event_type.as_deref() != Some("m.push_rules") {
                        return;
                    }
                    let content = raw.get_field::<serde_json::Value>("content");
                    if let Some(active) = weak.upgrade()
                        && let Ok(Some(rules)) = content
                    {
                        active.rules_follow_mutes(|_| mutes_in(&rules));
                    }
                }
            });
    }

    /// The messages this device's rules count as unread notifications,
    /// among the events held here (`notifications.local`): those that show
    /// in their room's count by this device's rules for the event and for
    /// the room, the newest `LOCAL_LISTED` of them.
    pub(super) async fn local_notifications(&self) -> Vec<ListedNotification> {
        let rules = self.rules();
        let mut found = Vec::new();
        // The receipts each room's record was counted against, for a room
        // whose count is its record (`provisional`).
        let mut records: HashMap<OwnedRoomId, Option<std::sync::Arc<_>>> = HashMap::new();
        for room in self.client.joined_rooms() {
            let room_id = room.room_id();
            if room.is_space() || rules.room(room_id.as_str()).is_some_and(|rule| rule.muted) {
                continue;
            }
            // The messages the room's count is made of, as the room list
            // shows it.
            let counting = self.book.get(&room, &rules).await;
            let kind = counting.kind;
            records.insert(room_id.to_owned(), counting.frontier.clone());
            for counted in counting.entries.iter().cloned() {
                let shows =
                    super::unread::apply(&rules, room_id.as_str(), kind, counted.counts, false);
                if shows.notifications > 0 {
                    found.push((room.clone(), counted, shows.mentions > 0));
                }
            }
        }
        found.sort_by_key(|found| std::cmp::Reverse(found.1.ts));
        found.truncate(LOCAL_LISTED);
        // Each room's messages are read in one pass, and each sender is
        // looked up once.
        let mut by_room: HashMap<OwnedRoomId, Vec<usize>> = HashMap::new();
        for (index, (room, _, _)) in found.iter().enumerate() {
            by_room
                .entry(room.room_id().to_owned())
                .or_default()
                .push(index);
        }
        let mut listed: Vec<Option<ListedNotification>> = vec![None; found.len()];
        for indices in by_room.into_values() {
            let room = &found[indices[0]].0;
            let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
                continue;
            };
            let counted: Vec<_> = indices.iter().map(|&index| &found[index].1).collect();
            let recorded = records[&room.room_id().to_owned()].as_deref();
            let mut read = self.book.rows(room, &cache, &counted, recorded).await;
            // Known redacted by the search index, from a page of the
            // homeserver's list or another fetch: never shown.
            let ids: Vec<String> = counted
                .iter()
                .flat_map(|row| std::iter::once(&row.id).chain(&row.revision))
                .map(ToString::to_string)
                .collect();
            if let Some(gone) = self
                .search_known_redacted(room.room_id().as_str(), ids)
                .await
            {
                for (read, row) in read.iter_mut().zip(&counted) {
                    if std::iter::once(&row.id)
                        .chain(&row.revision)
                        .any(|id| gone.contains(id.as_str()))
                    {
                        *read = None;
                    }
                }
            }
            let mut senders: HashMap<String, (Option<String>, Option<String>)> = HashMap::new();
            for (&index, read) in indices.iter().zip(read) {
                let Some((sender, event)) = read else {
                    continue;
                };
                if !senders.contains_key(&sender) {
                    let shown = match OwnedUserId::try_from(sender.as_str()) {
                        Ok(user) => self.shown_as(room, &user).await,
                        Err(_) => None,
                    };
                    senders.insert(sender.clone(), shown.unwrap_or_default());
                }
                let (sender_name, sender_avatar_url) = senders[&sender].clone();
                let (_, counted, highlight) = &found[index];
                listed[index] = Some(ListedNotification {
                    room_id: room.room_id().to_string(),
                    read: false,
                    ts: counted.ts,
                    highlight: *highlight,
                    event,
                    sender_name,
                    sender_avatar_url,
                    notified_event_id: None,
                });
            }
        }
        listed.into_iter().flatten().collect()
    }

    /// Which messages of the homeserver's record may still be unread, as
    /// the rooms' counts have them now (`may_be_unread`): `false` only for
    /// one that something the device holds reads or removes. One it cannot
    /// place yet stays unread, as the homeserver listed it
    /// (`Evidence::may_still_be_unread`).
    pub(super) async fn still_unread(&self, params: StillUnreadParams) -> Vec<bool> {
        let rules = self.rules();
        let mut asked = Vec::with_capacity(params.messages.len());
        let mut at = Vec::with_capacity(params.messages.len());
        for message in params.messages {
            let room = RoomId::parse(&message.room_id)
                .ok()
                .and_then(|room_id| self.client.get_room(&room_id));
            let source = OwnedEventId::try_from(message.event_id).ok();
            let root = message
                .thread_root_id
                .and_then(|root| OwnedEventId::try_from(root).ok());
            at.push(match (room, source) {
                (Some(room), Some(source)) if room.state() == matrix_sdk::RoomState::Joined => {
                    asked.push(ServerRow {
                        room,
                        event: source,
                        root,
                        sent: message.sent,
                    });
                    Some(asked.len() - 1)
                }
                _ => None,
            });
        }
        let verdicts = self.book.server_rows(&rules, &asked).await;
        at.into_iter()
            .map(|at| at.is_none_or(|at| verdicts[at].may_still_be_unread()))
            .collect()
    }

    /// A page can wait for room metadata and then for other tabs before it
    /// delivers. Check the current membership and receipts at that point,
    /// and what the alert may still say (`Deliverable`).
    pub(super) async fn can_deliver(&self, params: CanDeliverParams) -> Option<Deliverable> {
        let room_id = RoomId::parse(params.room_id).ok()?;
        let event_id = OwnedEventId::try_from(params.event_id).ok()?;
        let room = self.client.get_room(&room_id)?;
        if room.state() != RoomState::Joined {
            return None;
        }
        let event = match crate::util::room_event_cache(&room).await {
            Some((cache, _handles)) => cache.find_event(&event_id).await.ok().flatten(),
            None => None,
        };
        if event.as_ref().is_some_and(is_redacted) {
            return None;
        }
        // Nothing of someone the account ignores, also ignored since the
        // event arrived (on any device). The cache is emptied when the
        // ignore list changes: the homeserver is asked then, and it gives
        // no event of an ignored user.
        // The event fetched when the cache lacks it is kept for every check
        // below: its sender, whether it is an edit, and the receipts.
        let event = match event {
            Some(event) => event,
            // One request: a banner waits for no retries.
            None => match room
                .load_or_fetch_event(
                    &event_id,
                    Some(matrix_sdk::config::RequestConfig::default().disable_retry()),
                )
                .await
            {
                // Deleted since, as the homeserver has it now.
                Ok(event) if is_redacted(&event) => return None,
                Ok(event) => event,
                // Not given, or not known now: the cache was emptied, most
                // likely by a change of the ignore list, and nothing tells
                // what the banner may show.
                Err(_) => return None,
            },
        };
        let sender = event.sender();
        let event = Some(event);
        let mut deliverable = Deliverable::default();
        if let Some(sender) = &sender {
            if self.client.is_user_ignored(sender).await {
                return None;
            }
            // If the sender's mentions were blocked while this alert waited to
            // deliver, it goes as an ordinary message of this room would,
            // or not at all where such a message does not notify (edits and
            // the replies of a thread never notify as ordinary messages).
            let rules = self.rules();
            if rules.is_mention_blocked(sender.as_str()) {
                let named_only = event
                    .as_ref()
                    .and_then(|e| {
                        e.raw()
                            .get_field::<serde_json::Value>("content")
                            .ok()
                            .flatten()
                    })
                    .is_some_and(|c| {
                        super::unread::edited(&c).is_some() || matching::in_thread(&c)
                    });
                if named_only {
                    return None;
                }
                let kind = RoomKind {
                    direct: room.is_direct().await.unwrap_or(false),
                    encrypted: room.encryption_state().is_encrypted(),
                };
                let ordinary = matching::effect(
                    &rules,
                    room.room_id(),
                    kind,
                    sender.as_str(),
                    &matching::Traits {
                        message: true,
                        ..matching::Traits::default()
                    },
                );
                if !ordinary.notify {
                    return None;
                }
                deliverable.ordinary_sound = Some(ordinary.sound);
            }
        }
        let links = event.as_ref().map(Links::of_event);
        let unread = !self
            .book
            .banner_was_read(&room, &event_id, links.as_ref(), DELIVERY_READ_CHUNKS)
            .await
            && room.state() == RoomState::Joined;
        unread.then_some(deliverable)
    }

    /// A page of the homeserver's record of notifications.
    pub(super) async fn list_notifications(
        &self,
        params: ListNotificationsParams,
    ) -> Result<NotificationsPage> {
        // All of them: whether one pings is for this device's rules to say,
        // which see keywords in encrypted rooms and the device's own settings.
        let mut query = vec![("limit".to_owned(), params.limit.clamp(1, 100).to_string())];
        if let Some(from) = params.from {
            query.push(("from".to_owned(), from));
        }
        let response = self
            .raw_request(RawRequestParams {
                method: "GET".to_owned(),
                path: "/_matrix/client/v3/notifications".to_owned(),
                query: Some(query),
                body: None,
            })
            .await
            .map_err(|error| {
                // Some homeservers keep no such record at all.
                let missing = error.matrix.as_ref().is_some_and(|m| {
                    m.errcode == "M_UNRECOGNIZED" || (m.status == 404 && m.errcode == "M_NOT_FOUND")
                });
                if missing {
                    BackendError::new(
                        ErrorCode::Unsupported,
                        "the homeserver keeps no list of notifications",
                    )
                } else {
                    error
                }
            })?;

        let rules = self.rules();
        let mut notifications = Vec::new();
        // What the homeserver says was read is read here too, whatever this
        // device makes of the message (v1.9.3 remembered it): taken in first,
        // before anything is left out of the page.
        for item in response["notifications"].as_array().into_iter().flatten() {
            if item["read"].as_bool() != Some(true) {
                continue;
            }
            let room_id = item["room_id"]
                .as_str()
                .and_then(|id| RoomId::parse(id).ok());
            let event_id = item["event"]["event_id"]
                .as_str()
                .and_then(|id| OwnedEventId::try_from(id).ok());
            if let (Some(room_id), Some(event_id)) = (room_id, event_id)
                && self.client.get_room(&room_id).is_some()
            {
                self.book.remember_read(&room_id, &event_id);
            }
        }
        // A message the homeserver's page has redacted (marked so, or with
        // its content stripped) is redacted here too, whatever copy the
        // device holds: read, so that the rooms' counts and lists drop it.
        // So is one the search index knows redacted.
        let mut removed: HashSet<(String, String)> = HashSet::new();
        let mut by_room: HashMap<String, Vec<String>> = HashMap::new();
        for item in response["notifications"].as_array().into_iter().flatten() {
            let (Some(room_id), Some(event_id)) =
                (item["room_id"].as_str(), item["event"]["event_id"].as_str())
            else {
                continue;
            };
            by_room
                .entry(room_id.to_owned())
                .or_default()
                .push(event_id.to_owned());
            if super::unread::listed_redacted(&item["event"]) {
                removed.insert((room_id.to_owned(), event_id.to_owned()));
            }
        }
        for (room_id, event_ids) in by_room {
            if let Some(gone) = self.search_known_redacted(&room_id, event_ids).await {
                removed.extend(gone.into_iter().map(|event_id| (room_id.clone(), event_id)));
            }
        }
        for (room_id, event_id) in &removed {
            if let (Ok(room_id), Ok(event_id)) = (
                RoomId::parse(room_id),
                OwnedEventId::try_from(event_id.as_str()),
            ) && self.client.get_room(&room_id).is_some()
            {
                self.book.remember_read(&room_id, &event_id);
            }
        }
        // What each message the homeserver says is unread is, as the rooms'
        // counts and what the device holds have it, for every row at once.
        let mut asked = Vec::new();
        let mut verdict_of: HashMap<usize, usize> = HashMap::new();
        for (index, item) in response["notifications"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let room = item["room_id"]
                .as_str()
                .and_then(|id| RoomId::parse(id).ok())
                .and_then(|room_id| self.client.get_room(&room_id));
            let source = item["event"]["event_id"]
                .as_str()
                .and_then(|id| OwnedEventId::try_from(id).ok());
            if let (Some(room), Some(source)) = (room, source) {
                // The thread as the event says it; a sealed one says none.
                let relation = &item["event"]["content"]["m.relates_to"];
                let root = (relation["rel_type"] == "m.thread")
                    .then(|| relation["event_id"].as_str())
                    .flatten()
                    .and_then(|id| OwnedEventId::try_from(id).ok());
                verdict_of.insert(index, asked.len());
                asked.push(ServerRow {
                    room,
                    event: source,
                    root,
                    sent: item["event"]["origin_server_ts"].as_u64(),
                });
            }
        }
        let verdicts = self.book.server_rows(&rules, &asked).await;
        for (index, item) in response["notifications"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let Some(room_id) = item["room_id"].as_str() else {
                continue;
            };
            // A room the account has left still has its record.
            let Some(room) = RoomId::parse(room_id)
                .ok()
                .and_then(|room_id| self.client.get_room(&room_id))
            else {
                continue;
            };
            let verdict = verdict_of.get(&index).map(|&at| verdicts[at]);
            let ts = item["ts"].as_u64().unwrap_or(0);
            let event_id = item["event"]["event_id"].as_str().unwrap_or_default();
            if verdict == Some(Evidence::Removed)
                || removed.contains(&(room_id.to_owned(), event_id.to_owned()))
            {
                // Redacted: never its text, and a row read, so that the page
                // shows no copy of it this device holds either. Written down
                // for the search index first, also where the list stripped
                // it without a mark.
                self.search_deleted_seen(room_id, [event_id.to_owned()])
                    .await;
                notifications.push(removed_row(room_id, event_id, ts));
                continue;
            }
            // Nothing of a user the account ignores: the homeserver's record
            // still lists what they sent before, which no other view shows.
            // (A deletion it says of theirs was written down above.)
            if let Some(sender) = item["event"]["sender"]
                .as_str()
                .and_then(|sender| matrix_sdk::ruma::UserId::parse(sender).ok())
                && self.client.is_user_ignored(&sender).await
            {
                continue;
            }
            let mut event = item["event"].clone();
            let Ok(raw) = serde_json::value::to_raw_value(&event) else {
                continue;
            };
            let raw = Raw::<AnySyncTimelineEvent>::from_json(raw);
            let mut page = TimelineEvent::from_plaintext(raw.clone());
            if event["type"] == ENCRYPTED
                && let Ok(read) = room.decrypt_event(raw.cast_ref_unchecked(), None).await
                && let Ok(json) = serde_json::from_str(read.raw().json().get())
            {
                event = json;
                page = read;
            }
            self.search_saw(room_id, &event).await;
            let kind = RoomKind {
                direct: room.is_direct().await.unwrap_or(false),
                encrypted: room.encryption_state().is_encrypted(),
            };
            // The page can outlive a count. Keep the row eligible for
            // notifications.stillUnread to check when that count changes.
            let read = item["read"].as_bool().unwrap_or(false) || verdict == Some(Evidence::Read);
            if event["type"] == ENCRYPTED && !read {
                // Still sealed: nothing tells what it is, and v1.9.3 listed
                // it only once it could be read. A read one is kept, so that
                // the page knows it read (`mergeNotifications`).
                continue;
            }
            let counts = if event["type"] == ENCRYPTED {
                // Sealed: only the homeserver's push rules know what it is,
                // except a blocked sender can never trigger a highlight.
                let sender_blocked = event["sender"]
                    .as_str()
                    .is_some_and(|sender| rules.is_mention_blocked(sender));
                let highlight = !sender_blocked
                    && item["actions"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|action| {
                            action["set_tweak"] == "highlight" && action["value"] != false
                        });
                super::unread::Counts {
                    messages: 1,
                    notifications: 1,
                    mentions: u32::from(highlight),
                }
            } else {
                // The message as it reads now; an edit stands for the
                // message it edits, as one row. Removed here: read, with
                // nothing of it.
                let message = super::unread::edited(&event["content"])
                    .map(|target| target.to_string())
                    .unwrap_or_else(|| event_id.to_owned());
                event = match self.as_it_reads(&room, event, &page, ts).await {
                    Some(event) => event,
                    None => {
                        if let Ok(message) = OwnedEventId::try_from(message.as_str()) {
                            self.book.remember_read(room.room_id(), &message);
                        }
                        notifications.push(removed_row(room_id, &message, ts));
                        continue;
                    }
                };
                super::unread::message_counts(
                    &room,
                    &self.book.matcher,
                    &rules,
                    kind,
                    event["sender"].as_str().unwrap_or_default(),
                    event["type"].as_str().unwrap_or_default(),
                    &event["content"],
                )
                .await
            };
            // Listed as this device's rules show it, for the event and for
            // the room, as the room's own count does.
            let shows = super::unread::apply(&rules, room.room_id().as_str(), kind, counts, false);
            if shows.notifications == 0 || (params.only_highlights && shows.mentions == 0) {
                continue;
            }
            let sender = event["sender"]
                .as_str()
                .and_then(|sender| OwnedUserId::try_from(sender).ok());
            let shown = match &sender {
                Some(sender) => self.shown_as(&room, sender).await,
                None => None,
            };
            let (sender_name, sender_avatar_url) = shown.unwrap_or_default();
            // An edit is shown as the message it changed: the page asks
            // whether the edit itself is read, not the message, which can be
            // read while the edit that added a mention is not.
            let notified_event_id = (!event_id.is_empty()
                && event["event_id"].as_str() != Some(event_id))
            .then(|| event_id.to_owned());
            notifications.push(ListedNotification {
                room_id: room_id.to_owned(),
                read,
                ts,
                highlight: shows.mentions > 0,
                notified_event_id,
                event,
                sender_name,
                sender_avatar_url,
            });
        }
        Ok(NotificationsPage {
            notifications,
            next_token: response["next_token"].as_str().map(str::to_owned),
        })
    }

    /// An event of the homeserver's list as its message reads now: the
    /// message with its latest revision, under its own ID, also when the
    /// event is an edit of it. As it came when the message is not held;
    /// `None` when the device holds it redacted: its text never shows.
    async fn as_it_reads(
        &self,
        room: &Room,
        event: serde_json::Value,
        page: &TimelineEvent,
        ts: u64,
    ) -> Option<serde_json::Value> {
        let target = super::unread::edited(&event["content"]);
        let id = match &target {
            Some(target) => target.clone(),
            None => match event["event_id"]
                .as_str()
                .and_then(|id| matrix_sdk::ruma::OwnedEventId::try_from(id).ok())
            {
                Some(id) => id,
                None => return Some(event),
            },
        };
        let Some((cache, _handles)) = crate::util::room_event_cache(room).await else {
            return Some(event);
        };
        super::unread::listed_reads(&cache, id, target.is_some(), page, ts).await
    }

    pub(super) async fn notifications_stream(
        &self,
        params: NotificationsParams,
        emitter: &Emitter,
    ) -> Result<()> {
        // The feed carries nothing of the first sync of a run (see
        // `live_updates`), and what a push brings while the account does not
        // sync, which no first sync must hold up. Listened to before the
        // first value goes out, so that nothing sent meanwhile is missed.
        let mut feed = self.notifications.subscribe();
        let _acknowledges = (params.acknowledges == Some(true)).then(|| self.pushes.acknowledger());
        emitter.snap(&None::<Notification>);
        loop {
            match feed.recv().await {
                Ok(notification) => emitter.snap(&Some(notification)),
                Err(RecvError::Lagged(_)) => {}
                Err(RecvError::Closed) => return Ok(()),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use matrix_sdk::{
        deserialized_responses::TimelineEvent,
        ruma::{owned_event_id, owned_room_id, serde::Raw},
        sync::{JoinedRoomUpdate, RoomUpdates},
    };
    use serde_json::json;

    use super::{
        Newest, RoomId, Taken, Told, held_notification_was_read, is_mute, take_sent,
        take_sent_noting,
    };

    /// A banner waiting to be shown whose event left the cache is shown only
    /// for what the homeserver gives now: not for someone the account ignored
    /// since, not for a message deleted since, and not when it cannot be
    /// asked.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn no_banner_for_someone_ignored_meanwhile() {
        use std::{collections::BTreeSet, sync::Arc};

        use dirac_protocol::notifications::{
            CanDeliverParams, Deliverable, MessageLevel, UnreadRules,
        };
        use matrix_sdk::ruma::{events::GlobalAccountDataEventType, user_id};

        const ROOM: &str = "!hall:example.org";
        let event = |id: &str, sender: &str| {
            json!({
                "type": "m.room.message", "event_id": id, "room_id": ROOM,
                "sender": sender, "origin_server_ts": 1,
                "content": { "msgtype": "m.text", "body": "words" },
            })
        };
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            let path = request.path.as_str();
            if request.method == "POST" && path.contains("/join") {
                Some((200, json!({ "room_id": ROOM })))
            } else if path.ends_with("/event/$refused") || path.contains("/context/") {
                Some((404, json!({ "errcode": "M_NOT_FOUND", "error": "ignored" })))
            } else if path.ends_with("/event/$given") {
                Some((200, event("$given", "@other:example.org")))
            } else if path.ends_with("/event/$friendly") {
                Some((200, event("$friendly", "@friend:example.org")))
            } else if path.ends_with("/event/$edited") {
                let mut edit = event("$edited", "@friend:example.org");
                edit["content"] = json!({
                    "msgtype": "m.text", "body": "* words",
                    "m.new_content": { "msgtype": "m.text", "body": "words" },
                    "m.relates_to": { "rel_type": "m.replace", "event_id": "$friendly" },
                });
                Some((200, edit))
            } else if path.ends_with("/event/$threaded") {
                let mut reply = event("$threaded", "@friend:example.org");
                reply["content"]["m.relates_to"] = json!({
                    "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true,
                });
                Some((200, reply))
            } else if path.ends_with("/event/$deleted") {
                let mut deleted = event("$deleted", "@friend:example.org");
                deleted["content"] = json!({});
                deleted["unsigned"] = json!({ "redacted_because": {
                    "type": "m.room.redaction", "event_id": "$redaction",
                    "sender": "@friend:example.org", "origin_server_ts": 2,
                    "redacts": "$deleted", "content": { "redacts": "$deleted" },
                } });
                Some((200, deleted))
            } else if path.ends_with("/event/$unreachable") {
                Some((
                    502,
                    json!({ "errcode": "M_UNKNOWN", "error": "bad gateway" }),
                ))
            } else {
                None
            }
        })
        .await;
        active
            .client
            .join_room_by_id(&RoomId::parse(ROOM).unwrap())
            .await
            .unwrap();
        let mut changes = matrix_sdk_base::StateChanges::default();
        changes.account_data.insert(
            GlobalAccountDataEventType::IgnoredUserList,
            Raw::new(&json!({
                "type": "m.ignored_user_list",
                "content": { "ignored_users": { "@other:example.org": {} } },
            }))
            .unwrap()
            .cast_unchecked(),
        );
        active
            .client
            .state_store()
            .save_changes(&changes)
            .await
            .unwrap();
        assert!(
            active
                .client
                .is_user_ignored(user_id!("@other:example.org"))
                .await
        );
        let can = |event_id: &str| {
            active.can_deliver(CanDeliverParams {
                room_id: ROOM.to_owned(),
                event_id: event_id.to_owned(),
            })
        };
        assert!(
            can("$refused").await.is_none(),
            "the homeserver no longer gives it"
        );
        assert!(can("$given").await.is_none(), "its sender is ignored");
        assert!(
            can("$deleted").await.is_none(),
            "deleted since, as the homeserver says"
        );
        assert!(
            can("$unreachable").await.is_none(),
            "nothing tells what it may show"
        );
        assert_eq!(
            can("$friendly").await,
            Some(Deliverable::default()),
            "someone else's is shown as it was told"
        );
        assert_eq!(
            can("$threaded").await,
            Some(Deliverable::default()),
            "and so is a thread's reply, which was told as it names the user"
        );

        // Its sender's mentions blocked while it waited: it goes as an
        // ordinary message of the room goes now, with that sound or none,
        // and not at all where such a message does not notify.
        let block = |rules: UnreadRules| {
            let blocked = Arc::new(BTreeSet::from(["@friend:example.org".to_owned()]));
            active.unread_rules.send_replace(Arc::new(
                crate::account::unread::Rules::new_with_blocked(rules, blocked),
            ));
        };
        block(UnreadRules::default());
        assert_eq!(
            can("$friendly").await,
            None,
            "an ordinary message only shows unread"
        );
        for (level, sound) in [
            (MessageLevel::NotifyLoud, true),
            (MessageLevel::NotifySilent, false),
        ] {
            let mut rules = UnreadRules::default();
            rules.defaults.room = level;
            block(rules);
            assert_eq!(
                can("$friendly").await,
                Some(Deliverable {
                    ordinary_sound: Some(sound),
                }),
                "{level:?}"
            );
            // Fetched as the cache lacks them: neither an edit nor a
            // thread's reply notifies as an ordinary message.
            assert_eq!(can("$edited").await, None, "an edit, {level:?}");
            assert_eq!(can("$threaded").await, None, "in a thread, {level:?}");
        }
        account.shutdown().await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A thread's reply that names the user notifies by the level of what
    /// names them, as in the room: not in a muted room, nor from someone
    /// whose mentions are blocked, nor where the level says not to. One that
    /// names nobody does not, however loud the room is.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_reply_in_a_thread_notifies_where_it_names_the_user() {
        use std::{collections::BTreeSet, sync::Arc};

        use dirac_protocol::notifications::{
            MessageLevel, RoomUnreadRule, SpecialLevel, UnreadRules,
        };

        const ROOM: &str = "!hall:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            let joins = request.method == "POST" && request.path.contains("/join");
            joins.then(|| (200, json!({ "room_id": ROOM })))
        })
        .await;
        let room_id = RoomId::parse(ROOM).unwrap();
        let room = active.client.join_room_by_id(&room_id).await.unwrap();
        // In a thread, and the same in the room.
        let message = |mut content: serde_json::Value, threaded: bool| {
            content["msgtype"] = "m.text".into();
            if threaded {
                content["m.relates_to"] = json!({
                    "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true,
                    "m.in_reply_to": { "event_id": "$root" },
                });
            }
            let event = json!({
                "type": "m.room.message", "event_id": "$reply", "room_id": ROOM,
                "sender": "@friend:example.org", "origin_server_ts": 1, "content": content,
            });
            TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
        };
        let mention = json!({ "body": "look", "m.mentions": { "user_ids": ["@me:example.org"] } });
        let whole_room = json!({ "body": "look", "m.mentions": { "room": true } });
        let at_room = json!({ "body": "@room look" });
        let name = json!({ "body": "me, look" });
        let keyword = json!({ "body": "the marmalade is out" });
        let nobody = json!({ "body": "look" });
        // Whether it notifies, with a sound.
        let told = async |rules: &UnreadRules, blocked: bool, content: &serde_json::Value| {
            let blocked = blocked.then(|| "@friend:example.org".to_owned());
            active.unread_rules.send_replace(Arc::new(
                crate::account::unread::Rules::new_with_blocked(
                    rules.clone(),
                    Arc::new(BTreeSet::from_iter(blocked)),
                ),
            ));
            let mut both = Vec::new();
            for threaded in [true, false] {
                let event = message(content.clone(), threaded);
                let notice = super::notice(&active, &room, &event).await;
                both.push(notice.map(|n| (n.sound, n.highlight)));
            }
            <[_; 2]>::try_from(both).unwrap()
        };

        let mut rules = UnreadRules {
            keywords: vec!["marmalade".to_owned()],
            ..UnreadRules::default()
        };
        rules.specials.user_mention = SpecialLevel::NotifyLoud;
        rules.specials.display_name = SpecialLevel::NotifyLoud;
        rules.specials.username = SpecialLevel::NotifyLoud;
        rules.specials.room_mention = SpecialLevel::NotifySilent;
        rules.specials.at_room = SpecialLevel::NotifySilent;
        rules.specials.keyword = SpecialLevel::NotifySilent;
        for (content, sound) in [
            (&mention, true),
            (&name, true),
            (&whole_room, false),
            (&at_room, false),
            (&keyword, false),
        ] {
            let ping = Some((sound, true));
            assert_eq!(told(&rules, false, content).await, [ping; 2], "{content}");
        }
        assert_eq!(told(&rules, false, &nobody).await, [None; 2]);
        assert_eq!(told(&rules, true, &mention).await, [None; 2], "blocked");
        let mut quiet = rules.clone();
        quiet.specials.user_mention = SpecialLevel::ShowPing;
        assert_eq!(told(&quiet, false, &mention).await, [None; 2]);
        let mut muted = rules.clone();
        muted.rooms = vec![RoomUnreadRule {
            room_id: ROOM.to_owned(),
            level: None,
            special: None,
            suppress_at_room: false,
            muted: true,
        }];
        assert_eq!(told(&muted, false, &mention).await, [None; 2], "muted");

        // Where every message notifies, the thread's own still do not.
        rules.defaults.room = MessageLevel::NotifyLoud;
        let loud = Some((true, true));
        assert_eq!(told(&rules, false, &nobody).await, [None, loud]);
        assert_eq!(told(&rules, true, &mention).await, [None, loud], "blocked");
        rules.specials.user_mention = SpecialLevel::Disable;
        assert_eq!(told(&rules, false, &mention).await, [None; 2]);

        account.shutdown().await;
        drop((account, active, room));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The waits for the key of a sealed message end with the account: one
    /// that went on would hold the client for as long as it waits, and a
    /// clear of the cache would find the account busy.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn the_wait_for_a_key_ends_with_the_account() {
        use std::{collections::HashSet, time::Duration};

        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            (request.method == "POST" && request.path.contains("/join"))
                .then(|| (200, json!({ "room_id": "!vault:example.org" })))
        })
        .await;
        let room_id = owned_room_id!("!vault:example.org");
        let room = active.client.join_room_by_id(&room_id).await.unwrap();
        let sealed = |id: &str| {
            let event = json!({
                "event_id": id, "sender": "@writer:example.org", "origin_server_ts": 2,
                "type": "m.room.encrypted", "content": {
                    "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": "AwgA",
                    "session_id": "none", "sender_key": "none", "device_id": "WRITER",
                },
            });
            TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
        };
        let mut synced = JoinedRoomUpdate::default();
        synced.timeline.events.push(sealed("$synced"));
        let mut updates = RoomUpdates::default();
        updates.joined.insert(room_id.clone(), synced);

        let others: HashSet<_> = active.tasks.watched().iter().map(|t| t.id()).collect();
        super::announce(&active, &updates).await;
        super::announce_read(&active, &room, &[sealed("$read")]).await;
        let waits: Vec<_> = active
            .tasks
            .watched()
            .into_iter()
            .filter(|task| !others.contains(&task.id()))
            .collect();
        assert!(
            waits.len() >= 2,
            "the account keeps the waits: {}",
            waits.len()
        );

        active.stop_tasks();
        tokio::time::timeout(Duration::from_secs(8), async {
            while !waits.iter().all(|task| task.is_finished()) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the waits end with the account");

        account.shutdown().await;
        drop((account, active, room));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_late_key_cannot_notify_about_a_deleted_message() {
        use std::time::Duration;

        use dirac_protocol::notifications::{MessageLevel, UnreadRules};
        use matrix_sdk::ruma::{device_id, event_id, user_id};
        use matrix_sdk_base::crypto::{
            olm::{InboundGroupSession, SenderData},
            types::EventEncryptionAlgorithm,
            vodozemac::{
                Curve25519PublicKey, Curve25519SecretKey, Ed25519SecretKey,
                megolm::{GroupSession, SessionConfig},
            },
        };

        const ROOM: &str = "!vault:example.org";
        const SENDER: &str = "@writer:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            if request.method == "POST" && request.path.contains("/join") {
                Some((200, json!({ "room_id": ROOM })))
            } else if request.path.contains("/state/m.room.encryption") {
                Some((200, json!({ "algorithm": "m.megolm.v1.aes-sha2" })))
            } else {
                None
            }
        })
        .await;
        let room_id = RoomId::parse(ROOM).unwrap();
        let room_id = room_id.as_ref();
        let room = active.client.join_room_by_id(room_id).await.unwrap();
        room.request_encryption_state().await.unwrap();
        assert!(room.encryption_state().is_encrypted());

        let mut rules = UnreadRules::default();
        rules.defaults.encrypted_room = MessageLevel::NotifySilent;
        account.inner.set_unread_rules(rules).await.unwrap();
        let cache = active.client.event_cache().unwrap();
        let cache_handles = cache.room(room_id).await.unwrap();
        let mut feed = active.notifications.subscribe();
        let mut outbound = GroupSession::new(SessionConfig::version_1());
        let sender_key = Curve25519PublicKey::from(&Curve25519SecretKey::new());
        let signing_key = Ed25519SecretKey::new().public_key();
        let inbound = InboundGroupSession::new(
            sender_key,
            signing_key,
            room_id,
            &outbound.session_key(),
            SenderData::sender_verified(
                user_id!("@writer:example.org"),
                device_id!("WRITER"),
                signing_key,
            ),
            None,
            EventEncryptionAlgorithm::MegolmV1AesSha2,
            None,
            false,
        )
        .unwrap();
        let mut encrypted = |id, body| {
            let ciphertext = outbound.encrypt(
                json!({
                    "room_id": ROOM, "type": "m.room.message",
                    "content": { "msgtype": "m.text", "body": body },
                })
                .to_string()
                .as_bytes(),
            );
            json!({
                "event_id": id, "sender": SENDER, "origin_server_ts": 2,
                "type": "m.room.encrypted", "content": {
                    "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": ciphertext.to_base64(),
                    "session_id": outbound.session_id(), "sender_key": sender_key.to_base64(),
                    "device_id": "WRITER",
                },
            })
        };
        let updates = |events: Vec<serde_json::Value>| {
            let mut update = JoinedRoomUpdate::default();
            update.timeline.events = events
                .into_iter()
                .map(|event| {
                    TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
                })
                .collect();
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.to_owned(), update);
            updates
        };
        let messages = updates(vec![
            encrypted("$deleted", "delete this"),
            encrypted("$survivor", "keep this"),
        ]);
        cache.handle_room_updates(messages.clone()).await.unwrap();
        super::announce(&active, &messages).await;
        cache
            .handle_room_updates(updates(vec![json!({
                "event_id": "$redaction", "type": "m.room.redaction", "sender": SENDER,
                "origin_server_ts": 3, "redacts": "$deleted", "content": { "redacts": "$deleted" },
            })]))
            .await
            .unwrap();

        let machine = active.client.olm_machine_for_testing().await;
        matrix_sdk_base::crypto::store::CryptoStore::save_inbound_group_sessions(
            &**machine.as_ref().unwrap().store(),
            vec![inbound],
            None,
        )
        .await
        .unwrap();
        drop(machine);
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let judged = {
                    let told = active.told.lock().unwrap();
                    ["$deleted", "$survivor"]
                        .into_iter()
                        .all(|id| told.judged.contains(&id.try_into().unwrap()))
                };
                if judged {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("both notifications were judged after the key arrived");
        let told = feed.try_recv();
        if told.is_err() {
            // What decides whether it notifies, as it is now.
            let current = cache_handles.0.find_event(event_id!("$survivor")).await;
            let current = current.unwrap().unwrap();
            panic!(
                "the surviving message notifies: {told:?}; the room is {:?} and {:?}, \
                 it would notify now: {}, it was read: {}",
                room.state(),
                room.encryption_state(),
                super::notice(&active, &room, &current).await.is_some(),
                held_notification_was_read(&room, &current).await,
            );
        }
        let notice = told.unwrap();
        assert_eq!(notice.event_id, event_id!("$survivor").as_str());
        assert_eq!(notice.shield, None);
        assert_eq!(notice.content["body"], "keep this");
        assert!(
            feed.try_recv().is_err(),
            "only the surviving message notifies"
        );

        account.shutdown().await;
        drop((account, active, room, cache_handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// Where no notifier acknowledges (the desktop app, a browser): an
    /// encrypted message whose key stays away is told without its text, and
    /// again with it once the key is here; one deleted meanwhile is taken
    /// down instead. An edit and the words of someone ignored are not told
    /// of, a message of a thread only once it can be read and names the user.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_message_whose_key_comes_late_is_told_sealed_and_then_with_its_text() {
        use std::{
            collections::HashMap,
            sync::{Arc, Mutex},
            time::Duration,
        };

        use dirac_protocol::notifications::{MessageLevel, UnreadRules};
        use matrix_sdk::ruma::{device_id, events::GlobalAccountDataEventType, user_id};
        use matrix_sdk_base::crypto::{
            olm::{InboundGroupSession, SenderData},
            types::EventEncryptionAlgorithm,
            vodozemac::{
                Curve25519PublicKey, Curve25519SecretKey, Ed25519SecretKey,
                megolm::{GroupSession, SessionConfig},
            },
        };

        const ROOM: &str = "!vault:example.org";
        // What the homeserver gives for `/event/`.
        let held: Arc<Mutex<HashMap<String, serde_json::Value>>> = Arc::default();
        let given = held.clone();
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(move |request| {
            if request.method == "POST" && request.path.contains("/join") {
                return Some((200, json!({ "room_id": ROOM })));
            }
            if request.path.contains("/state/m.room.encryption") {
                return Some((200, json!({ "algorithm": "m.megolm.v1.aes-sha2" })));
            }
            let id = request
                .path
                .split("/event/")
                .nth(1)?
                .replace("%24", "$")
                .replace("%21", "!");
            let event = given.lock().unwrap().get(&id).cloned()?;
            Some((200, event))
        })
        .await;
        let room_id = RoomId::parse(ROOM).unwrap();
        let room = active.client.join_room_by_id(&room_id).await.unwrap();
        room.request_encryption_state().await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.encrypted_room = MessageLevel::NotifySilent;
        account.inner.set_unread_rules(rules).await.unwrap();
        let mut changes = matrix_sdk_base::StateChanges::default();
        changes.account_data.insert(
            GlobalAccountDataEventType::IgnoredUserList,
            Raw::new(&json!({
                "type": "m.ignored_user_list",
                "content": { "ignored_users": { "@ignored:example.org": {} } },
            }))
            .unwrap()
            .cast_unchecked(),
        );
        let store = active.client.state_store();
        store.save_changes(&changes).await.unwrap();

        let sender_key = Curve25519PublicKey::from(&Curve25519SecretKey::new());
        let signing_key = Ed25519SecretKey::new().public_key();
        let inbound = |outbound: &GroupSession| {
            InboundGroupSession::new(
                sender_key,
                signing_key,
                &room_id,
                &outbound.session_key(),
                SenderData::sender_verified(
                    user_id!("@writer:example.org"),
                    device_id!("WRITER"),
                    signing_key,
                ),
                None,
                EventEncryptionAlgorithm::MegolmV1AesSha2,
                None,
                false,
            )
            .unwrap()
        };
        let mut outbound = GroupSession::new(SessionConfig::version_1());
        let key = inbound(&outbound);
        let mut encrypted = |id: &str, sender: &str, body: &str, relation: serde_json::Value| {
            let mut inner = json!({ "msgtype": "m.text", "body": body });
            let mut content = json!({
                "algorithm": "m.megolm.v1.aes-sha2",
                "session_id": outbound.session_id(), "sender_key": sender_key.to_base64(),
                "device_id": "WRITER",
            });
            if body.contains("@me:example.org") {
                inner["m.mentions"] = json!({ "user_ids": ["@me:example.org"] });
            }
            if !relation.is_null() {
                inner["m.relates_to"] = relation.clone();
                content["m.relates_to"] = relation;
            }
            let plain = json!({ "room_id": ROOM, "type": "m.room.message", "content": inner });
            let ciphertext = outbound.encrypt(plain.to_string().as_bytes());
            content["ciphertext"] = ciphertext.to_base64().into();
            let event = json!({
                "event_id": id, "sender": sender, "origin_server_ts": 2, "room_id": ROOM,
                "type": "m.room.encrypted", "content": content,
            });
            held.lock().unwrap().insert(id.to_owned(), event.clone());
            event
        };
        const WRITER: &str = "@writer:example.org";
        let none = serde_json::Value::Null;
        let events = [
            encrypted("$kept", WRITER, "meet at the gate", none.clone()),
            encrypted("$gone", WRITER, "never mind", none.clone()),
            encrypted("$ignored", "@ignored:example.org", "listen to me", none),
            encrypted(
                "$edit",
                WRITER,
                "* meet at the pier",
                json!({ "rel_type": "m.replace", "event_id": "$before" }),
            ),
            encrypted(
                "$thread",
                WRITER,
                "in the thread",
                json!({ "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true }),
            ),
            encrypted(
                "$named",
                WRITER,
                "in the thread, @me:example.org",
                json!({ "rel_type": "m.thread", "event_id": "$root", "is_falling_back": true }),
            ),
        ];
        let mut update = JoinedRoomUpdate::default();
        update.timeline.events = events
            .iter()
            .map(|event| {
                TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
            })
            .collect();
        let mut updates = RoomUpdates::default();
        updates.joined.insert(room_id.clone(), update);
        let cache = active.client.event_cache().unwrap();
        let cache_handles = cache.room(&room_id).await.unwrap();
        cache.handle_room_updates(updates.clone()).await.unwrap();
        let mut feed = active.notifications.subscribe();
        let mut clears = active.pushes.read_elsewhere_for_tests();
        super::announce(&active, &updates).await;

        let mut sealed = Vec::new();
        for _ in 0..2 {
            let told = tokio::time::timeout(Duration::from_secs(30), feed.recv())
                .await
                .expect("a message without its key was not told")
                .unwrap();
            assert_eq!(told.event_type, "m.room.encrypted");
            assert_eq!(told.text, "Encrypted message");
            assert_eq!(told.content, json!({}), "nothing of the ciphertext");
            sealed.push(told.event_id);
        }
        sealed.sort();
        assert_eq!(sealed, ["$gone", "$kept"]);
        let quiet = tokio::time::timeout(Duration::from_millis(200), feed.recv()).await;
        assert!(quiet.is_err(), "told: {quiet:?}");

        // Deleted before its key came.
        held.lock().unwrap().insert(
            "$gone".to_owned(),
            json!({
                "event_id": "$gone", "sender": WRITER, "origin_server_ts": 2, "room_id": ROOM,
                "type": "m.room.encrypted", "content": {},
                "unsigned": { "redacted_because": {
                    "event_id": "$redaction", "type": "m.room.redaction", "sender": WRITER,
                    "origin_server_ts": 3, "redacts": "$gone", "content": { "redacts": "$gone" },
                } },
            }),
        );
        // The key itself goes in as this test made it; the import of another
        // one of the room is what the account hears of.
        let other = inbound(&GroupSession::new(SessionConfig::version_1()));
        let other = other.export().await;
        let machine = active.client.olm_machine_for_testing().await;
        let store = machine.as_ref().unwrap().store();
        matrix_sdk_base::crypto::store::CryptoStore::save_inbound_group_sessions(
            &**store,
            vec![key],
            None,
        )
        .await
        .unwrap();
        store
            .import_exported_room_keys(vec![other], |_, _| {})
            .await
            .unwrap();
        drop(machine);

        let mut read = Vec::new();
        for _ in 0..2 {
            let told = tokio::time::timeout(Duration::from_secs(30), feed.recv())
                .await
                .expect("the message was not told once its key came")
                .unwrap();
            read.push((told.event_id, told.text, told.highlight));
        }
        read.sort();
        let told = |id: &str, text: &str, ping| (id.to_owned(), text.to_owned(), ping);
        assert_eq!(
            read,
            [
                told("$kept", "meet at the gate", false),
                told("$named", "in the thread, @me:example.org", true),
            ]
        );
        let clear = tokio::time::timeout(Duration::from_secs(30), clears.recv())
            .await
            .expect("the deleted message's notification was not taken down")
            .unwrap();
        assert_eq!(clear.event_id.as_deref(), Some("$gone"));
        let quiet = tokio::time::timeout(Duration::from_millis(200), feed.recv()).await;
        assert!(quiet.is_err(), "told: {quiet:?}");

        account.shutdown().await;
        drop((account, active, room, cache_handles));
        std::fs::remove_dir_all(dir).unwrap();
    }

    /// The first message of someone whose devices this device does not know:
    /// its key came with the sender's own copy of the device, which bears no
    /// signature of their identity. The notification asks for the devices and
    /// says what the message says. Where the device is not signed, it says
    /// nothing of it, and the homeserver is asked once.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_first_message_is_told_once_its_senders_devices_are_known() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };

        use dirac_protocol::{
            notifications::{MessageLevel, UnreadRules},
            timeline::Shield,
        };
        use matrix_sdk::ruma::{device_id, user_id};
        use matrix_sdk_base::crypto::{
            OlmMachine,
            olm::{InboundGroupSession, SenderData},
            types::EventEncryptionAlgorithm,
            vodozemac::megolm::{GroupSession, SessionConfig},
        };

        const ROOM: &str = "!vault:example.org";
        const SENDER: &str = "@writer:example.org";
        for signed in [true, false] {
            let writer =
                OlmMachine::new(user_id!("@writer:example.org"), device_id!("WRITER")).await;
            let device = writer
                .get_device(writer.user_id(), writer.device_id(), None)
                .await
                .unwrap()
                .unwrap()
                .as_device_keys()
                .clone();
            let identity = writer.bootstrap_cross_signing(false).await.unwrap();
            let mut listed = serde_json::to_value(&device).unwrap();
            let signatures = serde_json::to_value(&identity.upload_signatures_req.signed_keys)
                .unwrap()[SENDER]["WRITER"]["signatures"][SENDER]
                .clone();
            for (key, signature) in signatures.as_object().unwrap() {
                if signed {
                    listed["signatures"][SENDER][key] = signature.clone();
                }
            }
            let answer = json!({
                "device_keys": { SENDER: { "WRITER": listed } },
                "master_keys": { SENDER: identity.upload_signing_keys_req.master_key },
                "self_signing_keys": { SENDER: identity.upload_signing_keys_req.self_signing_key },
            });
            let asked = Arc::new(AtomicUsize::new(0));
            let counted = asked.clone();
            let (account, active, dir, _) =
                crate::account::auth::tests::signed_in(move |request| {
                    if request.method == "POST" && request.path.contains("/join") {
                        Some((200, json!({ "room_id": ROOM })))
                    } else if request.path.contains("/state/m.room.encryption") {
                        Some((200, json!({ "algorithm": "m.megolm.v1.aes-sha2" })))
                    } else if request.path.contains("/keys/query")
                        && request.body.to_string().contains(SENDER)
                    {
                        counted.fetch_add(1, Ordering::SeqCst);
                        Some((200, answer.clone()))
                    } else {
                        None
                    }
                })
                .await;
            let room_id = RoomId::parse(ROOM).unwrap();
            let room_id = room_id.as_ref();
            let room = active.client.join_room_by_id(room_id).await.unwrap();
            room.request_encryption_state().await.unwrap();
            let mut rules = UnreadRules::default();
            rules.defaults.encrypted_room = MessageLevel::NotifySilent;
            account.inner.set_unread_rules(rules).await.unwrap();

            let mut outbound = GroupSession::new(SessionConfig::version_1());
            let inbound = InboundGroupSession::new(
                device.curve25519_key().unwrap(),
                device.ed25519_key().unwrap(),
                room_id,
                &outbound.session_key(),
                SenderData::device_info(device.clone()),
                None,
                EventEncryptionAlgorithm::MegolmV1AesSha2,
                None,
                false,
            )
            .unwrap();
            let machine = active.client.olm_machine_for_testing().await;
            matrix_sdk_base::crypto::store::CryptoStore::save_inbound_group_sessions(
                &**machine.as_ref().unwrap().store(),
                vec![inbound],
                None,
            )
            .await
            .unwrap();
            drop(machine);

            for (id, body) in [("$first", "meet at the gate"), ("$second", "at noon")] {
                let ciphertext = outbound.encrypt(
                    json!({
                        "room_id": ROOM, "type": "m.room.message",
                        "content": { "msgtype": "m.text", "body": body },
                    })
                    .to_string()
                    .as_bytes(),
                );
                let event = json!({
                    "event_id": id, "sender": SENDER, "origin_server_ts": 2,
                    "type": "m.room.encrypted", "content": {
                        "algorithm": "m.megolm.v1.aes-sha2", "ciphertext": ciphertext.to_base64(),
                        "session_id": outbound.session_id(), "device_id": "WRITER",
                        "sender_key": device.curve25519_key().unwrap().to_base64(),
                    },
                });
                let event = room
                    .decrypt_event(&Raw::new(&event).unwrap().cast_unchecked(), None)
                    .await
                    .unwrap();
                // The room's preview warns as the timeline does, by what is
                // known of the sender's devices at the time.
                let warned = async || crate::account::rooms::shield_now(&room, &event).await;
                if id == "$first" {
                    assert_eq!(warned().await, Some(Shield::Unsigned));
                }
                // Told once the homeserver answered, however long that
                // takes here: the test is not about the patience.
                let notice = crate::account::blocked_mentions::TEST_PATIENCE
                    .scope(
                        std::time::Duration::from_secs(30),
                        super::notice(&active, &room, &event),
                    )
                    .await
                    .unwrap();
                assert_eq!(warned().await, (!signed).then_some(Shield::Unsigned));
                if signed {
                    assert_eq!(notice.shield, None);
                    assert_eq!(notice.content["body"], body);
                } else {
                    assert_eq!(notice.shield, Some(Shield::Unsigned));
                    assert_eq!(notice.content, json!({}));
                }
                assert_eq!(asked.load(Ordering::SeqCst), 1, "signed: {signed}");
            }
            account.shutdown().await;
            drop((account, active, room));
            std::fs::remove_dir_all(dir).unwrap();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_notification_nothing_heard_leaves_its_event_to_the_push() {
        use dirac_protocol::notifications::{MessageLevel, UnreadRules};

        const ROOM: &str = "!unheard:example.org";
        let (account, active, dir, _) = crate::account::auth::tests::signed_in(|request| {
            (request.method == "POST" && request.path.contains("/join"))
                .then(|| (200, json!({ "room_id": ROOM })))
        })
        .await;
        let room_id = owned_room_id!("!unheard:example.org");
        active.client.join_room_by_id(&room_id).await.unwrap();
        let mut rules = UnreadRules::default();
        rules.defaults.room = MessageLevel::NotifyLoud;
        account.inner.set_unread_rules(rules).await.unwrap();
        let message = |id: &str| {
            let mut joined = JoinedRoomUpdate::default();
            joined.timeline.events.push(TimelineEvent::from_plaintext(
                Raw::from_json_string(
                    json!({
                        "event_id": id, "type": "m.room.message", "sender": "@writer:example.org",
                        "origin_server_ts": 2, "content": { "msgtype": "m.text", "body": id },
                    })
                    .to_string(),
                )
                .unwrap(),
            ));
            let mut updates = RoomUpdates::default();
            updates.joined.insert(room_id.clone(), joined);
            updates
        };
        let judged = |id| active.told.lock().unwrap().judged.contains(&id);

        // No notifier listens (an Android notifier between subscriptions):
        // the sync's judgment must not settle the event for its push.
        super::announce(&active, &message("$unheard")).await;
        assert!(
            !judged(owned_event_id!("$unheard")),
            "a push of an event nobody was told about would be retired as Nothing"
        );
        assert!(
            !active
                .told
                .lock()
                .unwrap()
                .was_told(&owned_event_id!("$unheard"))
        );

        // Heard: judged as before.
        let mut feed = active.notifications.subscribe();
        super::announce(&active, &message("$heard")).await;
        assert_eq!(feed.try_recv().unwrap().event_id, "$heard");
        assert!(judged(owned_event_id!("$heard")));

        account.shutdown().await;
        drop((account, active));
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn rooms(body: &str) -> RoomUpdates {
        timeline(&[body])
    }

    /// A sync that brings the room these messages, oldest first.
    fn timeline(bodies: &[&str]) -> RoomUpdates {
        let mut update = JoinedRoomUpdate::default();
        update.timeline.events = bodies
            .iter()
            .map(|body| {
                let event = json!({
                    "type": "m.room.message", "event_id": format!("${body}:example.org"),
                    "sender": "@writer:example.org", "origin_server_ts": 1,
                    "content": { "msgtype": "m.text", "body": body },
                });
                TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
            })
            .collect();
        let mut rooms = RoomUpdates::default();
        rooms
            .joined
            .insert(owned_room_id!("!room:example.org"), update);
        rooms
    }

    const NOW: u64 = 1_700_000_000_000;

    fn message(id: &str, timestamp: Option<u64>) -> TimelineEvent {
        let mut event = json!({
            "type": "m.room.message", "event_id": id, "sender": "@writer:example.org",
            "content": { "msgtype": "m.text", "body": id },
        });
        if let Some(timestamp) = timestamp {
            event["origin_server_ts"] = json!(timestamp);
        }
        TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
    }

    fn first_timeline_ids(count: Option<u64>, events: Vec<TimelineEvent>) -> Vec<String> {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let mut joined = JoinedRoomUpdate::default();
        joined.timeline.events = events;
        let room_id = owned_room_id!("!new:example.org");
        let mut batch = RoomUpdates::default();
        if let Some(count) = count {
            batch.num_live.insert(room_id.clone(), count);
        }
        batch.joined.insert(room_id, joined);
        updates.send(batch).unwrap();
        take_sent(
            &mut receiver,
            true,
            &mut Newest::new(),
            &mut Told::default(),
            &sender,
        );
        live.try_recv()
            .ok()
            .into_iter()
            .flat_map(|live| live.rooms.joined.into_values())
            .flat_map(|update| update.timeline.events)
            .map(|event| event.event_id().unwrap().to_string())
            .collect()
    }

    #[test]
    fn only_the_live_suffix_of_a_first_timeline_is_announced_at_any_clock_offset() {
        for timestamp in [Some(NOW - 300_000), None, Some(NOW + 300_000)] {
            assert_eq!(
                first_timeline_ids(
                    Some(1),
                    vec![
                        message("$old:example.org", Some(NOW + 300_000)),
                        message("$new:example.org", timestamp),
                    ]
                ),
                ["$new:example.org"],
                "timestamp {timestamp:?}"
            );
        }
    }

    #[test]
    fn a_first_timeline_with_only_history_is_quiet_even_with_future_timestamps() {
        assert!(
            first_timeline_ids(
                Some(0),
                vec![message("$old:example.org", Some(NOW + 300_000))]
            )
            .is_empty()
        );
    }

    #[test]
    fn a_missing_live_count_keeps_possible_news_in_a_first_timeline() {
        assert_eq!(
            first_timeline_ids(None, vec![message("$new:example.org", None)]),
            ["$new:example.org"]
        );
    }

    #[test]
    fn an_awaited_push_to_a_first_seen_room_is_handed_on_by_a_live_sync() {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let mut newest = Newest::new();
        let mut told = Told::default();
        let push = owned_event_id!("$pushed:example.org");
        told.awaited.insert(push.clone());
        let mut batch = timeline(&["old", "pushed"]);
        let room_id = batch.joined.keys().next().unwrap().clone();
        batch.num_live.insert(room_id, 0);
        updates.send(batch).unwrap();
        take_sent(&mut receiver, true, &mut newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        let events = &handed.rooms.joined.values().next().unwrap().timeline.events;
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event_id(), Some(&*push));
        assert!(!told.awaited.contains(&push));
    }

    #[test]
    fn only_the_syncs_after_the_first_are_handed_on() {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let newest = &mut Newest::new();
        let mut told = Told::default();
        // The first sync's rooms, then its handlers, while the room list has
        // not synced: nothing is handed on, however late the rest comes.
        updates.send(rooms("while away")).unwrap();
        updates.send(RoomUpdates::default()).unwrap();
        take_sent(&mut receiver, false, newest, &mut told, &sender);
        // The second sync's handlers see the room list synced.
        updates.send(rooms("news")).unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        let event = &handed.rooms.joined.values().next().unwrap().timeline.events[0];
        assert_eq!(event.event_id().unwrap().as_str(), "$news:example.org");
        assert!(live.try_recv().is_err());
        // Rooms without timeline events have nothing to announce.
        updates.send(RoomUpdates::default()).unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        assert!(live.try_recv().is_err());
    }

    #[test]
    fn the_redactions_of_every_sync_are_noted_before_anything_is_told() {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let newest = &mut Newest::new();
        let mut told = Told::default();
        let redaction = |id: &str, target: &str| {
            let event = json!({
                "type": "m.room.redaction", "event_id": id, "redacts": target,
                "sender": "@writer:example.org", "origin_server_ts": 2,
                "content": { "redacts": target },
            });
            TimelineEvent::from_plaintext(Raw::from_json_string(event.to_string()).unwrap())
        };
        // The first sync of a run brings a deletion of something an earlier
        // run told: handed on to be taken down, though nothing is news.
        let mut first = timeline(&["while away"]);
        first
            .joined
            .values_mut()
            .next()
            .unwrap()
            .timeline
            .events
            .push(redaction("$gone-1:example.org", "$told-before:example.org"));
        updates.send(first).unwrap();
        take_sent(&mut receiver, false, newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        assert_eq!(
            handed.removed,
            [(
                owned_room_id!("!room:example.org"),
                owned_event_id!("$told-before:example.org")
            )]
        );
        assert!(
            handed
                .rooms
                .joined
                .values()
                .all(|u| u.timeline.events.is_empty())
        );
        // A live sync brings a message and its deletion together: the message
        // is noted removed before it is announced, and the deletion once.
        let mut both = timeline(&["regret"]);
        both.joined
            .values_mut()
            .next()
            .unwrap()
            .timeline
            .events
            .push(redaction("$gone-2:example.org", "$regret:example.org"));
        updates.send(both).unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        assert_eq!(handed.removed.len(), 1);
        assert!(
            told.redacted
                .contains(&owned_event_id!("$regret:example.org"))
        );
        // Brought again, the deletion is no news: nothing is taken down again.
        let mut again = RoomUpdates::default();
        let mut update = JoinedRoomUpdate::default();
        update
            .timeline
            .events
            .push(redaction("$gone-2:example.org", "$regret:example.org"));
        again
            .joined
            .insert(owned_room_id!("!other:example.org"), update);
        updates.send(again).unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        assert!(live.try_recv().is_ok_and(|live| live.removed.is_empty()));
    }

    #[test]
    fn events_a_sync_brings_again_are_no_news() {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let newest = &mut Newest::new();
        let mut told = Told::default();
        // The first sync brings the newest message only.
        updates.send(timeline(&["last night"])).unwrap();
        take_sent(&mut receiver, false, newest, &mut told, &sender);
        // The room is opened, and the homeserver sends its latest messages
        // over: only the one after what the first sync brought is news.
        updates
            .send(timeline(&["evening", "last night", "morning"]))
            .unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        let ids: Vec<_> = handed
            .rooms
            .joined
            .values()
            .next()
            .unwrap()
            .timeline
            .events
            .iter()
            .map(|event| event.event_id().unwrap().to_string())
            .collect();
        assert_eq!(ids, ["$morning:example.org"]);
        // Brought over again with nothing after it, nothing is handed on.
        updates
            .send(timeline(&["evening", "last night", "morning"]))
            .unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        assert!(live.try_recv().is_err());
        // A sync that skipped past what came before is news throughout.
        updates.send(timeline(&["noon", "afternoon"])).unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        assert_eq!(
            handed
                .rooms
                .joined
                .values()
                .next()
                .unwrap()
                .timeline
                .events
                .len(),
            2
        );
    }

    /// A sync in the background tells nothing, not even what a push named:
    /// the push told it, or decided not to. A deletion it brings still
    /// takes down what was told.
    #[test]
    fn a_sync_in_the_background_hands_on_deletions_only() {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let newest = &mut Newest::new();
        let mut told = Told::default();
        told.awaited.insert(owned_event_id!("$pushed:example.org"));
        updates.send(timeline(&["other", "pushed"])).unwrap();
        let mut briefly = |receiver: &mut _, told: &mut _| {
            take_sent_noting(receiver, Taken::Briefly, newest, told, &sender, &mut |_| {});
        };
        briefly(&mut receiver, &mut told);
        assert!(live.try_recv().is_err());
        // A push that comes for one of them later fetches it at once.
        for id in ["$other:example.org", "$pushed:example.org"] {
            assert!(told.silent.contains(&id.try_into().unwrap()));
        }
        assert!(
            !told
                .awaited
                .contains(&owned_event_id!("$pushed:example.org"))
        );

        let mut deleting = timeline(&["deletion"]);
        for update in deleting.joined.values_mut() {
            let event = json!({
                "type": "m.room.redaction", "event_id": "$deletion:example.org",
                "sender": "@writer:example.org", "origin_server_ts": 2,
                "redacts": "$pushed:example.org",
                "content": { "redacts": "$pushed:example.org" },
            });
            update.timeline.events = vec![TimelineEvent::from_plaintext(
                Raw::from_json_string(event.to_string()).unwrap(),
            )];
        }
        updates.send(deleting).unwrap();
        briefly(&mut receiver, &mut told);
        let handed = live.try_recv().unwrap();
        assert!(
            handed
                .rooms
                .joined
                .values()
                .all(|update| update.timeline.events.is_empty())
        );
        assert_eq!(handed.removed.len(), 1);
        assert_eq!(handed.removed[0].1.as_str(), "$pushed:example.org");
    }

    #[test]
    fn an_event_a_push_named_is_handed_on_from_a_silent_sync() {
        let (updates, mut receiver) = tokio::sync::broadcast::channel(8);
        let (sender, mut live) = tokio::sync::mpsc::unbounded_channel();
        let newest = &mut Newest::new();
        let mut told = Told::default();
        // A push named this event while the sync was starting.
        told.awaited.insert(owned_event_id!("$pushed:example.org"));
        // The first sync of the run brings it with another: it is handed on
        // alone, the other is noted as taken in silently.
        updates.send(timeline(&["before", "pushed"])).unwrap();
        take_sent(&mut receiver, false, newest, &mut told, &sender);
        let handed = live.try_recv().unwrap();
        let events = &handed.rooms.joined.values().next().unwrap().timeline.events;
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].event_id().unwrap().as_str(),
            "$pushed:example.org"
        );
        assert!(
            told.silent
                .contains(&owned_event_id!("$before:example.org"))
        );
        assert!(
            !told
                .awaited
                .contains(&owned_event_id!("$pushed:example.org"))
        );
        // A later sync tells what it brings itself, and nothing is awaited
        // of it any more.
        told.awaited.insert(owned_event_id!("$later:example.org"));
        updates.send(timeline(&["later"])).unwrap();
        take_sent(&mut receiver, true, newest, &mut told, &sender);
        assert!(live.try_recv().is_ok());
        assert!(
            !told
                .awaited
                .contains(&owned_event_id!("$later:example.org"))
        );
        // A silent sync without an awaited event hands nothing on.
        updates.send(timeline(&["quiet"])).unwrap();
        take_sent(&mut receiver, false, newest, &mut told, &sender);
        assert!(live.try_recv().is_err());
    }

    #[test]
    fn only_the_standard_mute_of_the_room_is_a_mute() {
        let room = "!m:test";
        let condition = json!({ "kind": "event_match", "key": "room_id", "pattern": room });
        let rule = |fields: serde_json::Value| {
            let mut rule = json!({
                "rule_id": room,
                "default": false,
                "enabled": true,
                "actions": [],
                "conditions": [condition],
            });
            for (key, value) in fields.as_object().unwrap() {
                if value.is_null() {
                    rule.as_object_mut().unwrap().remove(key);
                } else {
                    rule[key] = value.clone();
                }
            }
            rule
        };
        // The same table as the web client's `isMutedRule` test.
        assert!(is_mute(&rule(json!({})), room));
        assert!(is_mute(&rule(json!({ "actions": ["dont_notify"] })), room));
        assert!(is_mute(&rule(json!({ "actions": null })), room));
        assert!(is_mute(
            &rule(json!({ "actions": [{ "set_tweak": "sound", "value": "x" }] })),
            room
        ));
        assert!(!is_mute(&rule(json!({ "actions": ["notify"] })), room));
        assert!(!is_mute(
            &rule(json!({ "actions": ["dont_notify", "notify"] })),
            room
        ));
        assert!(!is_mute(&rule(json!({ "enabled": false })), room));
        assert!(!is_mute(
            &rule(json!({ "conditions": [
                condition,
                { "kind": "event_match", "key": "sender", "pattern": "@a:test" },
            ] })),
            room
        ));
        assert!(!is_mute(
            &rule(json!({ "conditions": [
                { "kind": "event_match", "key": "content.msgtype", "pattern": "m.notice" },
            ] })),
            room
        ));
        assert!(!is_mute(&rule(json!({ "rule_id": "!other:test" })), room));
    }
}
