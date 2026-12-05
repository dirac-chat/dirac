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
type Points = HashMap<(&'static str, OwnedRoomId), Waiting>;

static POINTS: Mutex<Option<Points>> = Mutex::new(None);

const VERSIONS_READ: &str = "versions read";
const EDIT_LEFT_TO_WAIT: &str = "edit left to wait";
const UNREAD_RECORD: &str = "unread record";

fn hold(point: &'static str, room_id: &RoomId) -> Held {
    let (reached_tx, reached) = oneshot::channel();
    let (go_on, go_on_rx) = oneshot::channel();
    POINTS
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert((point, room_id.to_owned()), (reached_tx, go_on_rx));
    Held { reached, go_on }
}

async fn reached(point: &'static str, room_id: &RoomId) {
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
    hold(VERSIONS_READ, room_id)
}

pub(crate) async fn versions_read(room_id: &RoomId) {
    reached(VERSIONS_READ, room_id).await
}

/// Holds the next edit in `room_id` of a message whose request is on its
/// way, right after the send queue left that message alone: from there the
/// edit waits for the message's event ID.
pub fn hold_edit_left_to_wait(room_id: &RoomId) -> Held {
    hold(EDIT_LEFT_TO_WAIT, room_id)
}

pub(crate) async fn edit_left_to_wait(room_id: &RoomId) {
    reached(EDIT_LEFT_TO_WAIT, room_id).await
}

/// Holds the writer of the rooms' unread records right before it writes the
/// next record of `room_id` (or removes it): a test ends the backend there,
/// as a device that dies between the SDK's stores and the record.
pub fn hold_unread_record(room_id: &RoomId) -> Held {
    hold(UNREAD_RECORD, room_id)
}

pub(crate) async fn unread_record(room_id: &RoomId) {
    reached(UNREAD_RECORD, room_id).await
}

/// The start of a transaction ID that lets a raw send through `raw.request`
/// in the crate's live tests, which send events as they are, beside the
/// device's own timeline, to set up what they check. Everything else of
/// `raw.request` refuses a message send (see `account::raw`): only a build
/// with this feature, which only the crate's tests enable, knows the prefix.
pub const RAW_SEND_PREFIX: &str = "test-raw-";

/// Whether a raw send to `path` (`.../send/{type}/{txn}`) is a live test's.
pub(crate) fn raw_send_allowed(path: &str) -> bool {
    path.trim_end_matches('/')
        .rsplit('/')
        .next()
        .is_some_and(|txn| txn.starts_with(RAW_SEND_PREFIX))
}
