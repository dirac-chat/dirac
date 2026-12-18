//! Pause points for tests: a test holds a stream at one, makes something
//! happen in the window that follows it, then lets the stream go on. Built
//! only with the `test-hooks` feature, which only the crate's tests enable.

use std::collections::HashMap;
use std::sync::Mutex;

use matrix_sdk::ruma::{OwnedRoomId, RoomId};
use tokio::sync::oneshot;

/// A held pause point: `reached` says the stream is there; the stream goes
/// on once `go_on` is sent or dropped.
pub struct Held {
    pub reached: oneshot::Receiver<()>,
    pub go_on: oneshot::Sender<()>,
}

type Waiting = (oneshot::Sender<()>, oneshot::Receiver<()>);

/// The pause points, by name and room.
type Points = HashMap<(Point, OwnedRoomId), Waiting>;

static POINTS: Mutex<Option<Points>> = Mutex::new(None);

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Point {
    VersionsRead,
    EditLeftToWait,
    UnreadRecord,
    AfterUnreadCount(u32, u32),
}

fn hold(point: Point, room_id: &RoomId) -> Held {
    let (reached_tx, reached) = oneshot::channel();
    let (go_on, go_on_rx) = oneshot::channel();
    POINTS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert((point, room_id.to_owned()), (reached_tx, go_on_rx));
    Held { reached, go_on }
}

async fn reached(point: Point, room_id: &RoomId) {
    let waiting = POINTS
        .lock()
        .unwrap()
        .as_mut()
        .and_then(|held| held.remove(&(point, room_id.to_owned())));
    if let Some((reached, go_on)) = waiting {
        let _ = reached.send(());
        let _ = go_on.await;
    }
}

/// Holds the next timeline stream of `room_id` right after it first read the
/// earlier versions of its edited messages.
pub fn hold_after_versions_read(room_id: &RoomId) -> Held {
    hold(Point::VersionsRead, room_id)
}

pub(crate) async fn versions_read(room_id: &RoomId) {
    reached(Point::VersionsRead, room_id).await
}

/// Holds the next edit in `room_id` of a message whose request is on its
/// way, right after the send queue left that message alone: from there the
/// edit waits for the message's event ID.
pub fn hold_edit_left_to_wait(room_id: &RoomId) -> Held {
    hold(Point::EditLeftToWait, room_id)
}

pub(crate) async fn edit_left_to_wait(room_id: &RoomId) {
    reached(Point::EditLeftToWait, room_id).await
}

/// Holds the writer of the rooms' unread records right before it writes the
/// next record of `room_id` (or removes it): a test ends the backend there,
/// as a device that dies between the SDK's stores and the record.
pub fn hold_unread_record(room_id: &RoomId) -> Held {
    hold(Point::UnreadRecord, room_id)
}

pub(crate) async fn unread_record(room_id: &RoomId) {
    reached(Point::UnreadRecord, room_id).await;
}

/// Holds the writer after it has saved a record with these messages and mentions.
pub fn hold_after_unread_count(room_id: &RoomId, messages: u32, mentions: u32) -> Held {
    hold(Point::AfterUnreadCount(messages, mentions), room_id)
}

pub(crate) fn waiting_for_unread_count(room_id: &RoomId) -> bool {
    POINTS.lock().unwrap().as_ref().is_some_and(|points| {
        points.keys().any(|(point, room)| {
            matches!(point, Point::AfterUnreadCount(..)) && room.as_str() == room_id.as_str()
        })
    })
}

pub(crate) async fn unread_record_written(room_id: &RoomId, messages: u32, mentions: u32) {
    reached(Point::AfterUnreadCount(messages, mentions), room_id).await;
}

/// The key backups restored in full, by account and version, as each
/// restore is recorded: what the automatic restore does after the first
/// shows nowhere else.
static RESTORED: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// Whether a restore of the key backup `version` of `user_id` was recorded
/// as done.
pub fn backup_restored(user_id: &str, version: &str) -> bool {
    RESTORED
        .lock()
        .unwrap()
        .iter()
        .any(|(user, restored)| user == user_id && restored == version)
}

pub(crate) fn note_backup_restored(user_id: &str, version: &str) {
    RESTORED
        .lock()
        .unwrap()
        .push((user_id.to_owned(), version.to_owned()));
}
