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

static VERSIONS_READ: Mutex<Option<HashMap<OwnedRoomId, Waiting>>> = Mutex::new(None);

/// Holds the next timeline stream of `room_id` right after it first read the
/// earlier versions of its edited messages.
pub fn hold_after_versions_read(room_id: &RoomId) -> Held {
    let (reached_tx, reached) = oneshot::channel();
    let (go_on, go_on_rx) = oneshot::channel();
    VERSIONS_READ
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(room_id.to_owned(), (reached_tx, go_on_rx));
    Held { reached, go_on }
}

pub(crate) async fn versions_read(room_id: &RoomId) {
    let waiting = VERSIONS_READ
        .lock()
        .unwrap()
        .as_mut()
        .and_then(|held| held.remove(room_id));
    if let Some((reached, go_on)) = waiting {
        let _ = reached.send(());
        let _ = go_on.await;
    }
}
